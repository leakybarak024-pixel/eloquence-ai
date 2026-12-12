# DRAFT: privacy notice, terms and data inventory

**Not legal advice and not ready to publish.** A Kenyan data-protection lawyer must review this before launch
(ODPC registration, lawful bases, cross-border transfer of prompts to offshore AI/search providers, DPIA, DPAs).
Replace every `[...]`.

## Data inventory (what the code actually stores)
| Data | Where | Purpose | Retention today |
| --- | --- | --- | --- |
| Name, email, password hash, 2FA secret (encrypted), recovery-code hashes | `users` | Account | Until account deletion |
| Sessions (token hash, user agent) | `sessions` | Sign-in | Until expiry/revocation |
| Documents, versions, templates | `documents*`, `templates` | The service | Until deleted; versions kept |
| Uploaded files and extracted text | storage, `document_files`, `file_chunks` | Q&A | Until deleted by user |
| Research questions, fetched page excerpts, reports | `research_*` | Research | **No expiry set**: decide one |
| AI run metadata (no prompt/output text) | `ai_runs`, `usage_ledger` | Billing, limits | **No expiry set** |
| Audit records | `audit_logs` | Security | **No expiry set** |
| Payment references and amounts (no card data) | `payment_events`, `subscriptions` | Billing | Legal retention `[...]` |
| Webhook payloads from the payment provider | `webhook_inbox` | Billing | **Contains customer email/codes; set expiry** |
| Request logs (path, status, time) | stdout | Operations | Per host |

Processors to document: `[AI provider]`, `[search provider]`, `[payment provider]`, `[email provider]`, `[host/DB]`.
Prompts, uploaded-file excerpts and fetched web text are sent to the AI provider; question text is sent to the search provider.

## Privacy notice (outline)
Who we are `[entity, address, contact]`; what we collect (table above); why and on what basis `[lawful bases]`;
who receives it (processors, countries `[...]`); how long we keep it `[schedule]`; your rights (access, correction,
deletion, export, objection; how to ask `[email]`); security measures; complaints to the ODPC; changes.

## Terms (outline)
Acceptable use; AI output may be wrong, is not legal/medical/financial advice, and must be reviewed; you own your
content and grant us the rights needed to run the service; no training on your content `[confirm with provider terms]`;
plans, limits, billing, cancellation and refunds `[...]`; availability with no guarantee; liability `[lawyer]`; governing law `[Kenya?]`.
