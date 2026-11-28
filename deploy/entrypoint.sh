#!/bin/sh
set -e
# Le schéma est appliqué au démarrage (idempotent). Le premier super-administrateur
# est créé si ADMIN_EMAIL et ADMIN_PASSWORD sont fournis ; sans effet s'il existe déjà.
if [ -n "$ADMIN_EMAIL" ] && [ -n "$ADMIN_PASSWORD" ]; then
  node apps/api/dist/seed.js
fi
exec node apps/api/dist/server.js
