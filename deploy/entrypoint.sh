#!/bin/sh
set -e
# The schema is applied on start (idempotent). The first super administrator
# is created when ADMIN_EMAIL and ADMIN_PASSWORD are set; no effect if one already exists.
if [ -n "$ADMIN_EMAIL" ] && [ -n "$ADMIN_PASSWORD" ]; then
  node apps/api/dist/seed.js
fi
# Heap of the panel: a sixteenth of the server's memory, never more than half of the container's own ceiling (the kernel
# would kill the panel before Node frees anything), at least the 384 MB of the image. A ceiling raised by the agent counts
# at the next start. A value the owner put in navirack.env stays.
if [ "$NODE_OPTIONS" = --max-old-space-size=384 ]; then
  heap=$(awk '/^MemTotal:/ { print int($2 / 16384) }' /proc/meminfo 2>/dev/null) || heap=0
  limit=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null) || limit=
  half=$(printf '%s\n' "$limit" | awk '/^[0-9]+$/ { printf "%.0f", $1 / 2097152 }')
  if [ -n "$half" ] && [ "$half" -lt "${heap:-0}" ]; then heap=$half; fi
  if [ "${heap:-0}" -gt 384 ]; then export NODE_OPTIONS="--max-old-space-size=$heap"; fi
fi
exec node apps/api/dist/server.js
