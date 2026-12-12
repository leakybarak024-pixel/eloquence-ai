-- Identity tables are read before a user is known, so they are not row-level secured.
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  name text NOT NULL,
  password_hash text NOT NULL,
  email_verified_at timestamptz,
  totp_secret_enc text,
  totp_enabled_at timestamptz,
  totp_last_step bigint,
  recovery_code_hashes text[] NOT NULL DEFAULT '{}',
  preferences jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  user_agent text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE auth_tokens (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('verify_email','reset_password')),
  expires_at timestamptz NOT NULL
);

CREATE TABLE rate_limits (
  key text NOT NULL,
  window_start timestamptz NOT NULL,
  hits int NOT NULL DEFAULT 1,
  PRIMARY KEY (key, window_start)
);

CREATE TABLE plans (
  id text PRIMARY KEY,
  name text NOT NULL,
  monthly_tokens bigint NOT NULL CHECK (monthly_tokens >= 0),
  max_members int NOT NULL CHECK (max_members >= 1)
);
INSERT INTO plans VALUES ('free','Free',200000,3), ('pro','Pro',3000000,5), ('team','Team',10000000,50);

CREATE TABLE workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  plan_id text NOT NULL DEFAULT 'free' REFERENCES plans,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspace_memberships (
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner','admin','editor','viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','editor','viewer')),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  UNIQUE (workspace_id, email)
);

CREATE TABLE documents (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  created_by uuid REFERENCES users ON DELETE SET NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  content text NOT NULL DEFAULT '' CHECK (length(content) <= 500000),
  revision int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (workspace_id, id)
);
CREATE INDEX documents_recent_idx ON documents (workspace_id, updated_at DESC);

CREATE TABLE document_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  document_id uuid NOT NULL,
  title text NOT NULL,
  content text NOT NULL,
  reason text NOT NULL,
  created_by uuid REFERENCES users ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, document_id) REFERENCES documents (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX document_versions_idx ON document_versions (document_id, created_at DESC);

CREATE TABLE templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  body text NOT NULL CHECK (length(body) <= 20000),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Run metadata only: prompts and outputs are never stored here.
CREATE TABLE ai_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  user_id uuid REFERENCES users ON DELETE SET NULL,
  action text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  prompt_version text NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','cancelled')),
  input_tokens int,
  output_tokens int,
  latency_ms int,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Append-only. Positive = consumption, negative = release of an over-reservation.
CREATE TABLE usage_ledger (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  user_id uuid REFERENCES users ON DELETE SET NULL,
  tokens bigint NOT NULL,
  reason text NOT NULL CHECK (reason IN ('reserve','settle','adjustment')),
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX usage_ledger_period_idx ON usage_ledger (workspace_id, created_at);

-- No foreign keys, so audit records survive deletion of the things they describe.
CREATE TABLE audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid,
  actor_id uuid,
  action text NOT NULL,
  target text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Tenant context ------------------------------------------------------------
CREATE FUNCTION app_user() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;
CREATE FUNCTION app_workspace() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.workspace_id', true), '')::uuid $$;

CREATE FUNCTION has_role(ws uuid, roles text[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT EXISTS (SELECT 1 FROM workspace_memberships WHERE workspace_id = ws AND user_id = app_user() AND role = ANY(roles)) $$;
CREATE FUNCTION is_member(ws uuid) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT has_role(ws, ARRAY['owner','admin','editor','viewer']) $$;

CREATE FUNCTION create_workspace(ws_name text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE ws uuid;
BEGIN
  IF app_user() IS NULL THEN RAISE EXCEPTION 'no user context'; END IF;
  INSERT INTO workspaces (name) VALUES (ws_name) RETURNING id INTO ws;
  INSERT INTO workspace_memberships VALUES (ws, app_user(), 'owner');
  RETURN ws;
END $$;

-- The invitation only works for the verified address it was sent to.
CREATE FUNCTION accept_invitation(hash text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE inv invitations; seats int; used int;
BEGIN
  SELECT i.* INTO inv FROM invitations i JOIN users u ON lower(u.email) = lower(i.email)
   WHERE i.token_hash = hash AND u.id = app_user() AND u.email_verified_at IS NOT NULL
     AND i.accepted_at IS NULL AND i.expires_at > now() FOR UPDATE OF i;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM workspaces WHERE id = inv.workspace_id FOR UPDATE;
  SELECT p.max_members INTO seats FROM workspaces w JOIN plans p ON p.id = w.plan_id WHERE w.id = inv.workspace_id;
  SELECT count(*) INTO used FROM workspace_memberships WHERE workspace_id = inv.workspace_id;
  IF used >= seats THEN RAISE EXCEPTION 'seat_limit'; END IF;
  INSERT INTO workspace_memberships VALUES (inv.workspace_id, app_user(), inv.role) ON CONFLICT DO NOTHING;
  UPDATE invitations SET accepted_at = now() WHERE id = inv.id;
  RETURN inv.workspace_id;
END $$;

-- Refuses (returns false) while the user solely owns a workspace other people use.
CREATE FUNCTION delete_account() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE me uuid := app_user();
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'no user context'; END IF;
  PERFORM 1 FROM workspaces w JOIN workspace_memberships m ON m.workspace_id = w.id WHERE m.user_id = me FOR UPDATE OF w;
  IF EXISTS (
    SELECT 1 FROM workspace_memberships m WHERE m.user_id = me AND m.role = 'owner'
      AND NOT EXISTS (SELECT 1 FROM workspace_memberships o WHERE o.workspace_id = m.workspace_id AND o.role = 'owner' AND o.user_id <> me)
      AND EXISTS (SELECT 1 FROM workspace_memberships x WHERE x.workspace_id = m.workspace_id AND x.user_id <> me)
  ) THEN RETURN false; END IF;
  DELETE FROM workspaces w WHERE EXISTS (SELECT 1 FROM workspace_memberships WHERE workspace_id = w.id AND user_id = me)
    AND NOT EXISTS (SELECT 1 FROM workspace_memberships WHERE workspace_id = w.id AND user_id <> me);
  INSERT INTO audit_logs (actor_id, action) VALUES (me, 'account.deleted');
  DELETE FROM users WHERE id = me;
  RETURN true;
END $$;

-- Row-level security: default deny ------------------------------------------
ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY;
CREATE POLICY ws_read ON workspaces FOR SELECT USING (is_member(id));
CREATE POLICY ws_update ON workspaces FOR UPDATE USING (id = app_workspace() AND has_role(id, ARRAY['owner','admin']));

ALTER TABLE workspace_memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY m_read ON workspace_memberships FOR SELECT USING (user_id = app_user() OR (workspace_id = app_workspace() AND is_member(workspace_id)));
CREATE POLICY m_update ON workspace_memberships FOR UPDATE USING (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner']));
CREATE POLICY m_delete ON workspace_memberships FOR DELETE USING (workspace_id = app_workspace() AND (has_role(workspace_id, ARRAY['owner']) OR user_id = app_user()));

ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
CREATE POLICY inv_all ON invitations USING (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin']))
  WITH CHECK (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin']));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['documents','document_versions','templates','ai_runs','usage_ledger'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY t_read ON %I FOR SELECT USING (workspace_id = app_workspace() AND is_member(workspace_id))', t);
    EXECUTE format('CREATE POLICY t_insert ON %I FOR INSERT WITH CHECK (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY[''owner'',''admin'',''editor'']))', t);
    EXECUTE format('CREATE POLICY t_update ON %I FOR UPDATE USING (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY[''owner'',''admin'',''editor'']))', t);
    EXECUTE format('CREATE POLICY t_delete ON %I FOR DELETE USING (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY[''owner'',''admin'',''editor'']))', t);
  END LOOP;
END $$;

ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON audit_logs FOR SELECT USING (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin']));
CREATE POLICY audit_insert ON audit_logs FOR INSERT WITH CHECK (actor_id IS NOT DISTINCT FROM app_user());

-- Least privilege for the application role ----------------------------------
GRANT USAGE ON SCHEMA public TO eloquence_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON users, sessions, auth_tokens, rate_limits, documents, templates, invitations TO eloquence_app;
GRANT SELECT ON plans, workspaces TO eloquence_app;
GRANT UPDATE (name) ON workspaces TO eloquence_app;   -- plan_id is billing-only
GRANT SELECT, DELETE ON workspace_memberships TO eloquence_app;
GRANT UPDATE (role) ON workspace_memberships TO eloquence_app;
GRANT SELECT, INSERT ON document_versions, usage_ledger, audit_logs TO eloquence_app;
GRANT SELECT, INSERT, UPDATE ON ai_runs TO eloquence_app;
