-- Embeddings (pgvector), outbox access for the web role, queue statistics for metrics.
ALTER TABLE file_chunks ADD CONSTRAINT file_chunks_ws_id_key UNIQUE (workspace_id, id);

DO $$ BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS vector;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'pgvector is not available (%); semantic search stays off, keyword search still works', SQLERRM;
  END;
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    -- Dimensions vary by embedding model, so they are stored per row and queries filter on model + dims.
    -- No ANN index yet: scans are bounded by workspace_id. Add HNSW per fixed model once volumes justify it.
    CREATE TABLE chunk_embeddings (
      chunk_id bigint PRIMARY KEY,
      workspace_id uuid NOT NULL,
      model text NOT NULL,
      dims int NOT NULL CHECK (dims > 0),
      embedding vector NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (workspace_id, chunk_id) REFERENCES file_chunks (workspace_id, id) ON DELETE CASCADE
    );
    CREATE INDEX chunk_embeddings_ws_idx ON chunk_embeddings (workspace_id, model, dims);
    ALTER TABLE chunk_embeddings ENABLE ROW LEVEL SECURITY;
    CREATE POLICY emb_read ON chunk_embeddings FOR SELECT USING (workspace_id = app_workspace() AND is_member(workspace_id));
    GRANT SELECT ON chunk_embeddings TO eloquence_app;
    GRANT SELECT, INSERT, DELETE ON chunk_embeddings TO eloquence_worker;
  END IF;
END $$;

-- The web role may append events in the same transaction as its business change; it cannot read or alter them.
GRANT INSERT ON outbox_events TO eloquence_app;
GRANT SELECT, INSERT, UPDATE ON outbox_events TO eloquence_worker;

-- Counts only; no customer content. SECURITY DEFINER so the web role can export queue health without reading RLS tables.
CREATE FUNCTION queue_stats() RETURNS TABLE (queued bigint, running bigint, dead bigint, oldest_queued_seconds double precision, outbox_pending bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT count(*) FILTER (WHERE status = 'queued'), count(*) FILTER (WHERE status = 'running'), count(*) FILTER (WHERE status = 'dead'),
         coalesce(extract(epoch FROM now() - min(run_after) FILTER (WHERE status = 'queued')), 0)::float8,
         (SELECT count(*) FROM outbox_events WHERE published_at IS NULL)
    FROM background_jobs
$$;
REVOKE ALL ON FUNCTION queue_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION queue_stats() TO eloquence_app;
