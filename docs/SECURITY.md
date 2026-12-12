# Security controls

This is not an ASVS mapping or a penetration test.

What each control is backed by, so a reviewer knows where to look. "Tested" means an automated test covers it (database tests need PostgreSQL).

| Control | Mechanism | Evidence |
| --- | --- | --- |
| Tenant isolation | `workspace_id` + composite FKs + RLS + role checks | Tested: `integration.test.ts`, `platform-db.test.ts`, `extras.test.ts` (vector search refuses another tenant) |
| Webhook forgery/replay | HMAC-SHA512 over raw bytes, body-hash event id, `UNIQUE (provider, event_id)` | Tested |
| Payment truth | Worker re-verifies with the provider; plan derived from subscription state; only `eloquence_billing` sets `plan_id` | Entitlement logic tested; provider call not exercised |
| SSRF | Scheme/port/credential rules, every resolved address checked, connection pinned, redirects re-validated, robots.txt checked on each hop | Tested for address rules and local-server refusal; DNS-pinning and redirects not run on a real network |
| Uploads | Signature must match extension, random storage key, quarantine, ClamAV fails closed, ZIP-bomb limits, PDF in a subprocess with timeout | Sniffing, quarantine, zip limits tested; ClamAV and pdftotext not exercised against real malware |
| Object storage | Random keys, private bucket, optional SSE, SigV4 | Signature matches AWS's published example; round trip against a stand-in server |
| Prompt injection | Retrieved text and web pages passed as delimited untrusted data; answers need valid citations or are withheld | Citation validator tested; **no evaluation suite** |
| Outbox | Signed (HMAC-SHA256) at-least-once delivery | Tested |
| Metrics | Off unless `METRICS_TOKEN` set; constant-time compare; counts only, no content | Tested |
| Admin | `platform_admins`, SQL functions re-check admin, no content returned, every call audited | Tested |
| Dependencies | Pinned versions, lockfile, `npm audit` in CI | Re-check with `npm audit` before each release |
| Least privilege | Separate web, worker, billing roles with column-level grants | Verify with `\dp` on your real database |

Known weak points: the worker and billing roles bypass RLS (every query must carry the job's workspace id; review any new handler for this);
the research citation check is lexical; no rate limit on the webhook endpoint beyond the signature; no CSP report endpoint; scrypt auth is home-grown and unreviewed.
