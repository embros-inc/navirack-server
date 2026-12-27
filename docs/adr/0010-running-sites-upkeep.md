# 0010. Running sites: metrics, builds per server, Docker cleanup, health monitor

- Status: Accepted (schema 54)
- Date: 2026-12-19

## Context

Plan 2.0, lane 2B (running and securing the sites), first lot. What existed: CPU, memory and disk per site over
24 hours; host samples with fixed alert thresholds (CPU 90 %, memory 92 %, disk 85 %) and no "back to normal" message;
heavy jobs (backups, scans) limited to N at a time, but builds unlimited and stopped after a fixed 30 minutes; old site
images pruned per environment, nothing else cleaned on the Docker disk.

## Decision

- **Per-site metrics** come from `docker stats` on every running container of the environment (site, workers, its
  databases), summed, with the detail per container kept on the last sample. Network traffic is docker's counter
  (MiB since the container started): screens show the difference between two samples; a counter that drops means a
  recreated container, whose whole counter is the traffic since then (`TRAFFIC_SQL`). Hourly averages, peaks and
  summed traffic (`usage_samples_hourly`, 35 days) feed the 7-day and 30-day views; samples stay 7 days.
- **Builds per server**: `servers.build_concurrency` (default 2, 1–16) deployments run at once on a server, claimed
  under one advisory lock per server so several panel processes never exceed it; the others wait in order.
  `servers.build_timeout_min` (default 30, 5–240) stops a build that runs too long (the previous version stays online).
- **Docker cleanup** is an operation (`docker-cleanup`, a heavy job) queued every hour for each server that allows it.
  The agent checks the fill rate of Docker's root directory itself and only cleans above `cleanup_disk_pct` (default
  80 %): dangling images, build cache older than `cleanup_build_cache_hours` (default 72), stopped tool containers
  labelled `managed-by=navirack-agent`. It never runs `-a`, `system prune` or `volume prune`: tagged images (current and
  rollback) and volumes are never touched. "Clean now" runs whatever the disk. (Builders and Coolify: see 0029.)
- **Orphan volumes** are only listed: a Navirack volume whose environment label names no environment or service the
  panel knows, mounted by no container (running or stopped). The platform owner removes one at a time, typing its
  name; the agent checks the Navirack label and the mounts again before `docker volume rm`.
- **Health monitor**: thresholds in `navirack_meta.health-thresholds` (CPU and its window, load per processor, memory,
  disk, disk forecast in days, recovery message). The disk forecast is a least-squares line through the last 7 days of
  hourly disk figures (at least 24 points). An alert is sent at most every 6 hours while it lasts; open problems are kept
  in `navirack_meta.health-open`, and a "back to normal" e-mail goes once when one ends.

## Consequences

- Remote servers' host health (CPU, memory, disk history) still comes only from the panel's host; the per-server
  agents report their state on demand. A history per remote server belongs to the HA work.
- Bounds are checked by the API (zod, strict), not by CHECK constraints, so the idempotent migration stays additive.
- Tests: `site-operations.test.ts` (API) and `agent/upkeep_test.go` (agent).
