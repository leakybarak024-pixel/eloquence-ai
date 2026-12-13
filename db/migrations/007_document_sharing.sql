-- Document sharing: give one person view-only or edit access to one document, inside or outside the workspace.
-- A share is keyed by the invitee's email address and only takes effect for an account with that VERIFIED address,
-- so a share can be created before the person has signed up.

CREATE TABLE document_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  document_id uuid NOT NULL,
  email text NOT NULL CHECK (email = lower(email) AND length(email) <= 254),
  role text NOT NULL CHECK (role IN ('viewer','editor')),
  created_by uuid REFERENCES users ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, document_id) REFERENCES documents (workspace_id, id) ON DELETE CASCADE,
  UNIQUE (document_id, email)
);
CREATE INDEX document_shares_email_idx ON document_shares (email);

-- One shareable link per document (for WhatsApp, chat, email clients). Only a hash of the token is stored.
-- Opening the link while signed in turns it into a normal share for that person's own email address.
CREATE TABLE document_links (
  document_id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('viewer','editor')),
  token_hash text NOT NULL UNIQUE,
  created_by uuid REFERENCES users ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (workspace_id, document_id) REFERENCES documents (workspace_id, id) ON DELETE CASCADE
);

-- Verified email of the current user, or NULL.
CREATE FUNCTION my_email() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT lower(email) FROM users WHERE id = app_user() AND email_verified_at IS NOT NULL $$;

-- The current user's share role on a document ('viewer', 'editor') or NULL.
CREATE FUNCTION shared_role(doc uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT role FROM document_shares WHERE document_id = doc AND email = my_email() $$;

-- Redeems a link token for the current user. Never lowers an existing role. Returns the document id, or NULL.
CREATE FUNCTION accept_document_link(hash text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE l document_links; me text := my_email();
BEGIN
  IF me IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO l FROM document_links WHERE token_hash = hash AND expires_at > now();
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO document_shares (workspace_id, document_id, email, role, created_by)
  VALUES (l.workspace_id, l.document_id, me, l.role, l.created_by)
  ON CONFLICT (document_id, email) DO UPDATE
    SET role = CASE WHEN document_shares.role = 'editor' OR EXCLUDED.role = 'editor' THEN 'editor' ELSE 'viewer' END;
  RETURN l.document_id;
END $$;

REVOKE ALL ON FUNCTION my_email(), shared_role(uuid), accept_document_link(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_email(), shared_role(uuid), accept_document_link(text) TO eloquence_app;

-- Row-level security ----------------------------------------------------------
ALTER TABLE document_shares ENABLE ROW LEVEL SECURITY;
-- Workspace members manage shares from inside the workspace; a shared person sees only their own rows.
CREATE POLICY ds_read ON document_shares FOR SELECT USING (
  (workspace_id = app_workspace() AND is_member(workspace_id)) OR (app_workspace() IS NULL AND email = my_email()));
CREATE POLICY ds_insert ON document_shares FOR INSERT
  WITH CHECK (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin','editor']));
CREATE POLICY ds_update ON document_shares FOR UPDATE
  USING (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin','editor']))
  WITH CHECK (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin','editor']));
-- A shared person may also drop their own share ("remove from my list").
CREATE POLICY ds_delete ON document_shares FOR DELETE USING (
  (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin','editor'])) OR (app_workspace() IS NULL AND email = my_email()));

ALTER TABLE document_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY dl_all ON document_links
  USING (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin','editor']))
  WITH CHECK (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin','editor']));

-- Shared access to the document itself applies only when no workspace context is set (the /shared routes),
-- so existing workspace screens and queries behave exactly as before.
CREATE POLICY doc_shared_read ON documents FOR SELECT USING (app_workspace() IS NULL AND shared_role(id) IS NOT NULL);
CREATE POLICY doc_shared_update ON documents FOR UPDATE
  USING (app_workspace() IS NULL AND shared_role(id) = 'editor')
  WITH CHECK (app_workspace() IS NULL AND shared_role(id) = 'editor');
CREATE POLICY ver_shared_read ON document_versions FOR SELECT USING (app_workspace() IS NULL AND shared_role(document_id) IS NOT NULL);
CREATE POLICY ver_shared_insert ON document_versions FOR INSERT
  WITH CHECK (app_workspace() IS NULL AND shared_role(document_id) = 'editor' AND created_by IS NOT DISTINCT FROM app_user());

-- A shared editor may change the text, never move a document to another workspace or reassign its owner.
REVOKE UPDATE ON documents FROM eloquence_app;
GRANT UPDATE (title, content, revision, updated_at) ON documents TO eloquence_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON document_shares, document_links TO eloquence_app;
