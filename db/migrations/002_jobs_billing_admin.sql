-- Background jobs, outbox, webhook inbox, billing state, platform admins.
-- Roles: eloquence_app (web), eloquence_worker (job runner), eloquence_billing (plan changes only).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'eloquence_worker') THEN CREATE ROLE eloquence_worker NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'eloquence_billing') THEN CREATE ROLE eloquence_billing NOLOGIN; END IF;
END $$;

CREATE TABLE background_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  workspace_id uuid REFERENCES workspaces ON DELETE CASCADE,
  actor_id uuid REFERENCES users ON DELETE SET NULL,
  payload_version int NOT NULL DEFAULT 1,
  payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled','dead')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 5,
  run_after timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  locked_until timestamptz,
  cancel_requested boolean NOT NULL DEFAULT false,
  last_error text,
  idempotency_key text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX background_jobs_claim_idx ON background_jobs (run_after) WHERE status IN ('queued','running');

CREATE TABLE outbox_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid,
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
CREATE INDEX outbox_unpublished_idx ON outbox_events (id) WHERE published_at IS NULL;

CREATE TABLE webhook_inbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider text NOT NULL,
  event_id text NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received','processed','failed','ignored')),
  error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (provider, event_id)
);

CREATE TABLE subscriptions (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces ON DELETE CASCADE,
  provider text NOT NULL,
  provider_customer text,
  provider_subscription text,
  plan_id text NOT NULL REFERENCES plans,
  status text NOT NULL CHECK (status IN ('trial','active','past_due','grace_period','cancelled','expired','refunded')),
  current_period_end timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Append-only record of provider payments, one row per provider event reference.
CREATE TABLE payment_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid REFERENCES workspaces ON DELETE SET NULL,
  provider text NOT NULL,
  reference text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('charge','failed','refund')),
  amount_minor bigint NOT NULL,
  currency text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, reference, kind)
);

-- Checkout intents let a webhook be tied to a workspace without trusting client data.
CREATE TABLE checkout_intents (
  reference text PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  user_id uuid REFERENCES users ON DELETE SET NULL,
  plan_id text NOT NULL REFERENCES plans,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE platform_admins (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE background_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY jobs_read ON background_jobs FOR SELECT USING (workspace_id = app_workspace() AND is_member(workspace_id));
CREATE POLICY jobs_insert ON background_jobs FOR INSERT WITH CHECK (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin','editor']));
CREATE POLICY jobs_cancel ON background_jobs FOR UPDATE USING (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin','editor']));
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY sub_read ON subscriptions FOR SELECT USING (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner','admin']));
ALTER TABLE checkout_intents ENABLE ROW LEVEL SECURITY;
CREATE POLICY ci_insert ON checkout_intents FOR INSERT WITH CHECK (workspace_id = app_workspace() AND has_role(workspace_id, ARRAY['owner']));

-- BYPASSRLS needs a superuser owner; on managed PostgreSQL ask the provider how to create such a role, or grant the worker
-- explicit policies instead. The worker is a separate login role that bypasses RLS on purpose; it must scope every query itself
-- from the verified workspace_id/actor_id stored on the job. Create it with LOGIN and a password per environment.
GRANT USAGE ON SCHEMA public TO eloquence_worker, eloquence_billing;
GRANT SELECT, INSERT, UPDATE ON background_jobs TO eloquence_worker;
GRANT SELECT, INSERT, UPDATE ON outbox_events TO eloquence_worker;
GRANT SELECT, INSERT ON usage_ledger, audit_logs TO eloquence_worker;
GRANT SELECT, INSERT, UPDATE ON ai_runs TO eloquence_worker;
ALTER ROLE eloquence_worker BYPASSRLS;

GRANT SELECT, INSERT, UPDATE ON webhook_inbox TO eloquence_billing;
GRANT SELECT, INSERT, UPDATE ON subscriptions, payment_events, checkout_intents TO eloquence_billing;
GRANT SELECT ON plans, workspaces TO eloquence_billing;
GRANT UPDATE (plan_id) ON workspaces TO eloquence_billing;
GRANT INSERT ON audit_logs TO eloquence_billing;
GRANT SELECT ON outbox_events TO eloquence_billing;
ALTER ROLE eloquence_billing BYPASSRLS;

-- The web process records verified webhook events only through this function; it cannot read or edit the inbox.
CREATE FUNCTION record_webhook(p_provider text, p_event_id text, p_type text, p_payload jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE inbox_id bigint;
BEGIN
  INSERT INTO webhook_inbox (provider, event_id, event_type, payload) VALUES (p_provider, p_event_id, p_type, p_payload)
    ON CONFLICT (provider, event_id) DO NOTHING RETURNING id INTO inbox_id;
  IF inbox_id IS NULL THEN RETURN false; END IF;   -- duplicate delivery
  INSERT INTO background_jobs (kind, payload, idempotency_key, max_attempts)
    VALUES ('billing.webhook', jsonb_build_object('inboxId', inbox_id), 'webhook:' || p_provider || ':' || p_event_id, 8);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION record_webhook FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_webhook TO eloquence_app;
GRANT SELECT ON platform_admins, subscriptions TO eloquence_app;
GRANT SELECT, INSERT ON background_jobs TO eloquence_app;
GRANT UPDATE (cancel_requested) ON background_jobs TO eloquence_app;   -- the web role can only ask for cancellation
GRANT SELECT, INSERT ON checkout_intents, outbox_events TO eloquence_app;
