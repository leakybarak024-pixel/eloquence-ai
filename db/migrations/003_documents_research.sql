-- Uploaded files, extracted chunks (full-text searchable) and research runs. All tenant-owned: workspace_id + composite FKs + RLS.
CREATE TABLE document_files (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  uploaded_by uuid REFERENCES users ON DELETE SET NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  kind text NOT NULL CHECK (kind IN ('pdf','docx','txt','md')),
  size_bytes bigint NOT NULL,
  sha256 text NOT NULL,
  storage_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'quarantined' CHECK (status IN ('quarantined','processing','ready','failed','infected')),
  status_detail text NOT NULL DEFAULT '',
  page_count int,
  parser_version text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id)
);
CREATE INDEX document_files_ws_idx ON document_files (workspace_id, created_at DESC);

CREATE TABLE file_chunks (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL,
  file_id uuid NOT NULL,
  idx int NOT NULL,
  page int,
  text text NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
  FOREIGN KEY (workspace_id, file_id) REFERENCES document_files (workspace_id, id) ON DELETE CASCADE,
  UNIQUE (file_id, idx)
);
CREATE INDEX file_chunks_tsv_idx ON file_chunks USING gin (tsv);

CREATE TABLE research_jobs (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  created_by uuid REFERENCES users ON DELETE SET NULL,
  question text NOT NULL CHECK (length(question) BETWEEN 5 AND 2000),
  scope jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled','expired')),
  stage text NOT NULL DEFAULT '',
  plan jsonb,
  report text,
  limitations jsonb NOT NULL DEFAULT '[]',
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (workspace_id, id)
);
CREATE INDEX research_jobs_ws_idx ON research_jobs (workspace_id, created_at DESC);

CREATE TABLE research_sources (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  workspace_id uuid NOT NULL,
  job_id uuid NOT NULL,
  n int NOT NULL,
  url text NOT NULL,
  canonical_url text NOT NULL,
  title text NOT NULL DEFAULT '',
  publisher text NOT NULL DEFAULT '',
  published_at timestamptz,
  retrieved_at timestamptz,
  status text NOT NULL CHECK (status IN ('retrieved','failed','blocked')),
  status_detail text NOT NULL DEFAULT '',
  provider_ref text,
  FOREIGN KEY (workspace_id, job_id) REFERENCES research_jobs (workspace_id, id) ON DELETE CASCADE,
  UNIQUE (job_id, canonical_url),
  UNIQUE (workspace_id, id)
);

CREATE TABLE source_passages (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  workspace_id uuid NOT NULL,
  source_id uuid NOT NULL,
  ref text NOT NULL,              -- the P-number shown to the model and in the report
  job_id uuid NOT NULL,
  idx int NOT NULL,
  text text NOT NULL,
  start_offset int NOT NULL,
  end_offset int NOT NULL,
  FOREIGN KEY (workspace_id, source_id) REFERENCES research_sources (workspace_id, id) ON DELETE CASCADE,
  UNIQUE (job_id, ref)
);

CREATE TABLE research_claims (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  workspace_id uuid NOT NULL,
  job_id uuid NOT NULL,
  text text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('supported','insufficient')),
  reason text NOT NULL DEFAULT '',
  passage_refs text[] NOT NULL DEFAULT '{}',
  FOREIGN KEY (workspace_id, job_id) REFERENCES research_jobs (workspace_id, id) ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['document_files','file_chunks','research_jobs','research_sources','source_passages','research_claims'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY t_read ON %I FOR SELECT USING (workspace_id = app_workspace() AND is_member(workspace_id))', t);
    EXECUTE format('CREATE POLICY t_insert ON %I FOR INSERT WITH CHECK (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY[''owner'',''admin'',''editor'']))', t);
    EXECUTE format('CREATE POLICY t_update ON %I FOR UPDATE USING (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY[''owner'',''admin'',''editor'']))', t);
    EXECUTE format('CREATE POLICY t_delete ON %I FOR DELETE USING (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY[''owner'',''admin'',''editor'']))', t);
  END LOOP;
END $$;

-- Web role: starts work and reads results. Only the worker writes extraction and research output.
GRANT SELECT, INSERT, DELETE ON document_files TO eloquence_app;
GRANT SELECT ON file_chunks, research_sources, source_passages, research_claims TO eloquence_app;
GRANT SELECT, INSERT ON research_jobs TO eloquence_app;

GRANT SELECT, UPDATE ON document_files TO eloquence_worker;
GRANT SELECT, INSERT, DELETE ON file_chunks TO eloquence_worker;
GRANT SELECT, UPDATE ON research_jobs TO eloquence_worker;
GRANT SELECT, INSERT, DELETE ON research_sources, research_claims TO eloquence_worker;
GRANT SELECT, INSERT ON source_passages TO eloquence_worker;
GRANT SELECT ON plans, workspaces TO eloquence_worker;
