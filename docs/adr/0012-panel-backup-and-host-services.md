# 0012. Nightly panel backup, restoring sites after a lost server, system services and server validation

- Status: Accepted (schema 56)
- Date: 2026-12-19
- Plan 2.0, lane 2B, lot 3

## Context

The panel could already be backed up with every site (platform backup, by hand or `navirack backup --all`), to any
destination including S3, and rebuilt on a new server with `navirack restore-platform --kit` (recovery kit = repository
and its password). Nothing backed the panel up on its own schedule, so a lost server could lose days of accounts,
customers and settings. After the panel was put back, the sites were restored from the latest platform backup only,
even when newer backups of each site lived on an S3 destination. The server page showed no system service, and the
validation of a server (`navirack validate`) was only a command on the server.

## Decision

- **Nightly panel backup** (`services/panel-backup.ts`, `navirack_meta` key `panel-backup-schedule`): on by default at
  02:00 UTC, to the chosen destination (default one otherwise), rows kept 30 days (the latest successful one always).
  `platform_backups.scope` = `panel` (database and secrets only) or `all`; `scheduled` marks the nightly ones.
  `GET/PUT /api/platform-backups/schedule` (team reads, owner changes, audited); `POST /api/platform-backups` takes a
  `scope`.
- **Restoring the sites** (`restore-platform-sites`, run by `navirack restore-platform`): each site comes from its newest
  successful backup stored on a destination other than the server disk, or else from the latest complete platform
  backup. A panel-only set is never the set restored; restoring it from the panel is refused (no site in it).
- **System services** (`agent/hostservices.go`): a fixed list of systemd units (Docker, containerd, SSH, the agent, cron,
  nftables, Fail2Ban, CrowdSec, freshclam, time sync, unattended upgrades, and web or database servers installed on the
  host, which would compete with the proxy). Start, stop, restart, enable, disable; Docker, containerd, SSH and the agent
  can be restarted but never stopped or disabled from the panel. `GET /api/servers/:id/services`,
  `POST /api/servers/:id/services/:unit/:action` (owner, audited).
- **Validation** (`validateHost`): Docker and Compose, nft, restic, disk, memory, swap, clock synchronisation, ports 80
  and 443, essential services running. `GET /api/servers/:id/validation`. `navirack validate` stays the full report
  (proxy, DNS, mail) written on the server.
- The security advisor adds "backup of the panel": failed without one in 48 hours, warning when it stays on the server.

## Consequences

- A new install backs its panel up every night to the server disk until an S3 destination is chosen: the Backups page
  and the advisor say so.
- The nightly dumps accumulate in the restic repository; restic stores each piece of data once, so the cost is small.
  Forgetting old panel snapshots in the repository is a follow-up.
- Tests: `server-upkeep.test.ts` (schedule, panel-only run, retention, advisor, restore choice, services and their guards,
  validation), `agent/hostservices_test.go`. The rebuild on a new machine is covered by scenario 11 of
  `e2e/install/test-install.sh` (real PostgreSQL and restic).
