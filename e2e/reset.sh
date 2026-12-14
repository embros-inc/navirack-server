pkill -f "tsx src/server.ts"; pkill -f "apps/api/dist/server.js"; sleep 1
cd "$(dirname "$0")/../apps/api" && rm -rf .data
DATABASE_URL=pglite:./.data/navirack ADMIN_EMAIL=admin@navirack.local ADMIN_PASSWORD=admin-password-123 npx tsx src/seed.ts >/dev/null
(NAVIRACK_EDITION=cloud NAVIRACK_DNS_DEMO=1 DNS_TARGET=203.0.113.10 DATABASE_URL=pglite:./.data/navirack PORT=3001 nohup npx tsx src/server.ts > /tmp/api.log 2>&1 &)
for i in $(seq 1 30); do curl -sf localhost:3001/healthz >/dev/null && break; sleep 0.5; done
