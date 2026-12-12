-- Operator console. Cross-tenant reads happen only inside these functions, which check platform_admins themselves.
-- None returns document text, prompts, reports or source content.
CREATE FUNCTION is_platform_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT EXISTS (SELECT 1 FROM platform_admins WHERE user_id = app_user()) $$;

CREATE FUNCTION admin_guard() RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS
$$ BEGIN IF NOT is_platform_admin() THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF; END $$;

CREATE FUNCTION admin_summary() RETURNS TABLE (users int, workspaces int, jobs_open int, jobs_dead int, oldest_queued_seconds int, webhooks_failed int, tokens_this_month float8)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM admin_guard();
  RETURN QUERY SELECT
    (SELECT count(*) FROM users)::int, (SELECT count(*) FROM workspaces)::int,
    (SELECT count(*) FROM background_jobs WHERE status IN ('queued','running'))::int,
    (SELECT count(*) FROM background_jobs WHERE status = 'dead')::int,
    (SELECT coalesce(extract(epoch FROM now() - min(run_after)), 0) FROM background_jobs WHERE status = 'queued' AND run_after <= now())::int,
    (SELECT count(*) FROM webhook_inbox WHERE status = 'failed')::int,
    (SELECT coalesce(sum(tokens), 0) FROM usage_ledger WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc')::float8;
END $$;

CREATE FUNCTION admin_jobs(p_status text) RETURNS TABLE (id uuid, kind text, workspace_id uuid, status text, attempts int, last_error text, created_at timestamptz, finished_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM admin_guard();
  RETURN QUERY SELECT j.id, j.kind, j.workspace_id, j.status, j.attempts, j.last_error, j.created_at, j.finished_at
    FROM background_jobs j WHERE j.status = p_status ORDER BY j.created_at DESC LIMIT 100;
END $$;

CREATE FUNCTION admin_workspaces() RETURNS TABLE (id uuid, name text, plan_id text, members int, tokens_this_month float8, subscription_status text, period_end timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM admin_guard();
  RETURN QUERY SELECT w.id, w.name, w.plan_id,
      (SELECT count(*) FROM workspace_memberships m WHERE m.workspace_id = w.id)::int,
      (SELECT coalesce(sum(l.tokens), 0) FROM usage_ledger l WHERE l.workspace_id = w.id AND l.created_at >= date_trunc('month', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc')::float8,
      s.status, s.current_period_end
    FROM workspaces w LEFT JOIN subscriptions s ON s.workspace_id = w.id ORDER BY w.created_at DESC LIMIT 200;
END $$;

CREATE FUNCTION admin_webhooks() RETURNS TABLE (id bigint, provider text, event_type text, status text, error text, received_at timestamptz, processed_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM admin_guard();
  RETURN QUERY SELECT w.id, w.provider, w.event_type, w.status, w.error, w.received_at, w.processed_at FROM webhook_inbox w ORDER BY w.id DESC LIMIT 100;
END $$;

CREATE FUNCTION admin_audit() RETURNS TABLE (id bigint, workspace_id uuid, actor_id uuid, action text, target text, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM admin_guard();
  RETURN QUERY SELECT a.id, a.workspace_id, a.actor_id, a.action, a.target, a.created_at FROM audit_logs a ORDER BY a.id DESC LIMIT 200;
END $$;

CREATE FUNCTION admin_replay_job(p_job uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n int;
BEGIN
  PERFORM admin_guard();
  UPDATE background_jobs SET status = 'queued', attempts = 0, run_after = now(), last_error = NULL, finished_at = NULL, locked_by = NULL, cancel_requested = false
   WHERE id = p_job AND status = 'dead';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 1 THEN INSERT INTO audit_logs (actor_id, action, target) VALUES (app_user(), 'admin.job_replayed', p_job::text); END IF;
  RETURN n = 1;
END $$;

REVOKE ALL ON FUNCTION is_platform_admin, admin_guard, admin_summary, admin_jobs, admin_workspaces, admin_webhooks, admin_audit, admin_replay_job FROM PUBLIC;
GRANT EXECUTE ON FUNCTION is_platform_admin, admin_guard, admin_summary, admin_jobs, admin_workspaces, admin_webhooks, admin_audit, admin_replay_job TO eloquence_app;
