# Eloquence AI

Eloquence is my workspace for writing, research and working with documents. You can draft and edit text,
ask questions about your own files and get answers that point to the page, and run web research that
keeps its sources attached.

It is a single TypeScript codebase with two processes, a web server and a background worker, on PostgreSQL.

## Features

- **Accounts and teams:** email verification, two-factor sign-in, workspaces, roles and invitations.
- **Writing Studio:** Markdown editor with autosave and version history. AI edits can be accepted or
  rejected one change at a time, and changes to figures, dates, names or negation are flagged.
- **Sharing:** share a document with a person by email as view-only or can-edit, or create a link to send
  through WhatsApp, email or any app. People see documents shared with them under "Shared with me".
- **Compose:** drafting, templates, vocabulary and creative tools.
- **Knowledge:** upload PDF, DOCX, TXT or Markdown and ask questions. Keyword and semantic search.
- **Research:** plans queries, reads pages (respecting robots.txt), and writes a cited report.
- **Billing:** Paystack subscriptions, signed webhooks and usage limits.
- **Operations:** job queue with retries, operator console, audit log and Prometheus metrics.

## Getting started in VS Code

You need [Node.js](https://nodejs.org) 22.9 or newer, [Docker Desktop](https://www.docker.com/products/docker-desktop/) and Git.

1. Open this folder in VS Code (**File > Open Folder**) and open a terminal.
2. Install and configure:

   ```bash
   npm ci
   cp .env.example .env        # PowerShell: copy .env.example .env
   ```

3. In `.env`, set `APP_SECRET` (32+ random characters), `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`
   (the app will not start without them), and `AI_API_KEY` for the AI tools. For local uploads, either set
   `CLAMD_HOST=localhost` or `ALLOW_UNSCANNED_UPLOADS=true`.
4. Start the database and create the tables:

   ```bash
   docker compose up -d
   npm run db:migrate
   ```

5. Run **Terminal > Run Task > run app (web + worker)**, or use two terminals with `npm run dev` and `npm run worker`.
6. Open http://localhost:3000 and sign up. In development the verification link is printed in the terminal.

Reading PDFs needs `pdftotext` (part of Poppler) on your PATH. The Docker image already includes it.

To make your account an operator:

```bash
docker compose exec db psql -U postgres eloquence -c "INSERT INTO platform_admins (user_id) SELECT id FROM users WHERE lower(email)='you@example.com'"
```

## Tests

```bash
npm run typecheck
npm test
```

Without a test database, the database and browser tests are skipped. To run everything:

```bash
docker compose exec db createdb -U postgres eloquence_test
npx playwright install chromium
```

Then set these in your terminal (PowerShell shown; use `export NAME=value` on macOS or Linux):

```powershell
$env:TEST_DATABASE_ADMIN_URL="postgres://postgres:postgres@localhost:5432/eloquence_test"
$env:TEST_DATABASE_URL="postgres://eloquence_app:change-me@localhost:5432/eloquence_test"
$env:DATABASE_WORKER_URL="postgres://eloquence_worker:change-me-too@localhost:5432/eloquence_test"
$env:DATABASE_BILLING_URL="postgres://eloquence_billing:change-me-three@localhost:5432/eloquence_test"
npm test
```

Set all four, so the tests never touch your development database. Database roles are shared across the
whole server, so keep the passwords the same as in your `.env`.

## Services

| For | Settings |
| --- | --- |
| Writing, Q&A, research | `AI_PROVIDER`, `AI_API_KEY`, `AI_MODEL` |
| Web search | `SEARCH_PROVIDER=brave`, `SEARCH_API_KEY` |
| Semantic search | `EMBEDDING_API_KEY`, `EMBEDDING_MODEL` |
| Scanned PDFs | `OCR_PROVIDER=model` |
| Payments | `PAYSTACK_SECRET_KEY`, plan codes and prices |
| Email | `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM`; or `EMAIL_PROVIDER=smtp`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` |
| File storage | `STORAGE_DRIVER=s3` and the `S3_*` values |

Features without a key are switched off. See `.env.example` for every setting.

## Deploying

1. Use managed PostgreSQL with backups and the `vector` extension. Run `npm run db:migrate` once per release with the owner URL.
2. Build the `Dockerfile` and run the same image twice: `npm start` for web and `npm run worker` for the worker.
   Keep `DATABASE_ADMIN_URL` out of both. With local storage they need a shared volume at `/app/storage`.
3. Set `NODE_ENV=production`, serve over HTTPS, and set `TRUST_PROXY=true` behind a proxy.
4. Health check: `GET /api/health`. Paystack webhook: `/api/v1/webhooks/paystack`.

## More

- [Architecture decisions](docs/ARCHITECTURE.md)
- [Security controls](docs/SECURITY.md)
- [Runbook](docs/RUNBOOK.md)
- [Project status and roadmap](docs/ROADMAP.md)
