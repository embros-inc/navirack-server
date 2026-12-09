#!/bin/sh
set -e
# The schema is applied on start (idempotent). The first super administrator
# is created when ADMIN_EMAIL and ADMIN_PASSWORD are set; no effect if one already exists.
if [ -n "$ADMIN_EMAIL" ] && [ -n "$ADMIN_PASSWORD" ]; then
  node apps/api/dist/seed.js
fi
exec node apps/api/dist/server.js
