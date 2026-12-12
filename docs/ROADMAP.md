# Status and roadmap

Eloquence is not ready for public launch yet. This is what stands between here and there.

## Verify against real services
Tests use local stand-ins for the AI provider, Paystack and object storage. Before launch, try each of these
for real: AI provider, Brave search, Paystack sandbox, embeddings, ClamAV, S3/R2, Resend, the Docker image
and managed PostgreSQL.

## Still to build
- Collections, saved expressions, content and SEO tools
- Search reranking, source reliability signals, review of the research plan before it runs
- Refunds, proration, invoices and tax
- Operator suspend and refund actions, listing and revoking invitations
- Changing password or email while signed in
- Ledger and audit entries in data export, deletion of data held by providers
- Tracing, error reporting, alert rules, AI evaluation datasets, load tests

## Known limits
- The worker and billing database roles bypass row-level security, so every handler query must filter by workspace.
- Semantic search has no ANN index. Add HNSW before large document sets.
- After changing the embedding model, old files must be uploaded again.
- OCR page counts are estimates.
- The billing period is a fixed 31 days from a verified charge.
- The research citation check matches words. It does not prove a claim.

## Before launch
Independent security review and penetration test, accessibility audit, a rehearsed database restore,
legal review of the privacy notice (including ODPC registration and cross-border transfers),
provider data processing agreements and pricing decisions.
