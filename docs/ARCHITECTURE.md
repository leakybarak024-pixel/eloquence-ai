# Decisions

**Layout.** One modular monolith. `src/modules/*` own their rules; `src/server` is HTTP and database plumbing;
`src/shared` runs on both server and browser.

**Choices I made to keep the stack small.** Each can be revisited without changing the data model or API.

| Instead of | I use | Trade-off |
| --- | --- | --- |
| Next.js | `node:http` API plus a React single-page app | No server rendering or marketing site yet |
| Drizzle | Plain SQL migrations and parameterised queries | Fewer types on query results |
| Tiptap | Markdown editor with toolbar and preview | Not WYSIWYG; this is the biggest UX gap |
| Managed identity | Built-in scrypt, sessions, TOTP | You own auth security; get it reviewed |
| Redis | Rate limits in PostgreSQL | Fine at launch scale |
| Vector DB / queue vendor | pgvector in the same PostgreSQL; `background_jobs` table with `SKIP LOCKED` | One fewer system to run; revisit at scale |
| S3 SDK | Small SigV4 client (`storage.ts`) | No dependency; checked against AWS test vector |
| Tailwind/shadcn | One hand-written stylesheet | Fewer ready components |

**Tenant isolation.** Every tenant request runs in a transaction with `app.user_id` and `app.workspace_id` set
locally. Row-level security checks membership and role again. The app role owns no tables. Identity tables
(users, sessions, tokens) have no RLS because they are read before the user is known.

**AI cost control.** An upper-bound token estimate is reserved under a per-workspace lock before the provider call,
then corrected by a second ledger entry. Prompts and outputs are not stored.

**Meaning check.** Deterministic flags for changed figures, dates, names, negation, hedges, commitments and quotes.
It is an aid for review, not proof that meaning is preserved, and works best on English.
