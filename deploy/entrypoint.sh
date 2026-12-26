#!/bin/sh
set -e
# The schema is applied on start (idempotent). The first super administrator
# is created when ADMIN_EMAIL and ADMIN_PASSWORD are set; no effect if one already exists.
if [ -n "$ADMIN_EMAIL" ] && [ -n "$ADMIN_PASSWORD" ]; then
  node apps/api/dist/seed.js
fi
# Heap of the panel: a sixteenth of the server's memory, half of its automatic ceiling (agent/capacity_services.go), at
# least the 384 MB of the image. A value the owner put in navirack.env stays.
if [ "$NODE_OPTIONS" = --max-old-space-size=384 ]; then
  heap=$(awk '/^MemTotal:/ { print int($2 / 16384) }' /proc/meminfo 2>/dev/null) || heap=0
  if [ "${heap:-0}" -gt 384 ]; then export NODE_OPTIONS="--max-old-space-size=$heap"; fi
fi
exec node apps/api/dist/server.js
