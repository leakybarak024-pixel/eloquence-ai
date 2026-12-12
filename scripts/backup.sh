#!/usr/bin/env bash
# Logical backup of the database plus a restore drill into a scratch database.
# Usage: DATABASE_ADMIN_URL=... SCRATCH_ADMIN_URL=postgres://.../scratch ./scripts/backup.sh [outfile]
# A backup you have not restored is not a backup: this script restores and checks row counts every time.
set -euo pipefail
: "${DATABASE_ADMIN_URL:?}" "${SCRATCH_ADMIN_URL:?}"
out="${1:-eloquence-$(date -u +%Y%m%dT%H%M%SZ).dump}"
pg_dump --format=custom --no-owner "$DATABASE_ADMIN_URL" > "$out"
psql "$SCRATCH_ADMIN_URL" -v ON_ERROR_STOP=1 -c "DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;"
pg_restore --no-owner --dbname "$SCRATCH_ADMIN_URL" "$out"
for t in users workspaces documents usage_ledger audit_logs; do
  a=$(psql "$DATABASE_ADMIN_URL" -Atc "SELECT count(*) FROM $t"); b=$(psql "$SCRATCH_ADMIN_URL" -Atc "SELECT count(*) FROM $t")
  [ "$a" = "$b" ] || { echo "MISMATCH in $t: source=$a restored=$b" >&2; exit 1; }
done
echo "backup $out restored and verified at $(date -u +%FT%TZ)"
