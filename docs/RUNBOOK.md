# Runbook (draft; nothing here has been rehearsed)

## Processes
Web: `npm start`, health `GET /api/health`. Worker: `npm run worker`. Worker has no HTTP port; watch logs for
`job_failed`, `claim_failed`, `maintenance_failed`.

## Backups and restore
Production needs managed PostgreSQL with point-in-time recovery (target RPO 15 min, RTO 4 h are goals, not measurements).
Weekly drill: `DATABASE_ADMIN_URL=... SCRATCH_ADMIN_URL=... ./scripts/backup.sh`. Record the date and elapsed time.
Uploaded files live outside the database (`STORAGE_DIR` or your bucket): back them up separately and enable bucket versioning.
Never restore into production without a second person confirming the target.

## Dead jobs
`GET /api/v1/admin/jobs?status=dead` (platform admin). Read `last_error`. Fix the cause, then
`POST /api/v1/admin/jobs/:id/replay`. Do not replay billing jobs blindly: they are idempotent, but check
`/admin/webhooks` for the matching inbox row first.

## Billing mismatch
`/admin/workspaces` shows plan and subscription status side by side. If they disagree, run the `billing.reconcile`
job (it runs hourly). If the provider disagrees with us, the provider's dashboard wins; correct `subscriptions`
as the database owner, then reconcile.

## Provider outage
AI: generation returns `provider_unavailable`; nothing is charged for empty output. Search: research fails with a clear
message. Scanner down: uploads stay `quarantined` and retry with backoff; they are never processed unscanned.

## Suspected cross-tenant exposure
1. Revoke sessions: `DELETE FROM sessions;` (forces everyone to sign in again).
2. Preserve `audit_logs` and request logs. 3. Identify affected workspaces from `audit_logs`.
4. Notify per the Kenya Data Protection Act timelines after legal advice. 5. Write a postmortem.

## Secrets rotation
`APP_SECRET` rotation invalidates TOTP enrolments (documented). DB role passwords: `ALTER ROLE ... PASSWORD`, update env, restart.

## Metrics and alerts (suggested; none are configured for you)
Scrape `GET /api/metrics` with `Authorization: Bearer $METRICS_TOKEN`. Alert on: `eloquence_jobs{status="dead"} > 0`;
`eloquence_oldest_queued_job_seconds > 300` (worker down or stuck); `eloquence_outbox_pending` rising (event consumer failing);
5xx share of `eloquence_http_requests_total`; `/api/health` failing.

## Events (outbox)
Events (`file.uploaded`, `file.ready`, `file.failed`, `research.started`, `research.finished`) are delivered at least once to
`OUTBOX_WEBHOOK_URL`, signed with `x-eloquence-signature` (HMAC-SHA256 of the body). Consumers must dedupe on `id`. If the
consumer is down, events stay pending and retry every minute.

## Object storage
`STORAGE_DRIVER=s3`: keep the bucket private, enable versioning and lifecycle rules, restrict the key to that bucket.
Deleting a file removes the object right after the database commit; a failed delete is logged as `blob_delete_failed`: sweep for orphans.

## Scanned PDFs
`OCR_PROVIDER=model` bills tokens to the workspace. Watch cost per OCR page; lower `OCR_MAX_PAGES` if it surprises you.
