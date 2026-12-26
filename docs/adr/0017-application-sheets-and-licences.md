# 0017. Application sheets, licences and the wave 1 catalogue

- Status: Accepted (no schema change)
- Date: 2026-12-20
- Plan 2.0, lane 2C, lot 4

## Context

The services catalogue had 28 applications shown as small cards: a sentence, the memory, the licence name. A
non-developer could not tell what an application does or what it needs before installing it, every variable was asked
at once, and nothing stopped a hosting provider's customers from installing an application whose licence forbids
selling it as a hosted service (n8n and NocoDB under the Sustainable Use License). Adminer and phpMyAdmin opened from
the panel already followed the installed theme, but not when installed from the catalogue on their own domain.

## Decision

- **Sheet fields in the manifest** (optional, never part of what is installed, `templateOf()` strips them):
  `details` (a paragraph), `tags` (search words), `requirements.disk_mb`, `ask` (at most 3 variables asked by the quick
  install, never a generated one; the others fold under « Advanced settings ») and `theme` (adminer | phpmyadmin).
  Screenshots are files `services/<id>/screenshots/1-4.webp|png`, served by
  `GET /api/service-catalog/:id/screenshots/:file` (name checked against that pattern and the list read at load).
- **Catalogue policy** (navirack_meta `catalog-policy`, superadmin, audited `settings.catalog_policy`, Settings >
  Applications): applications hidden from customers (the team still sees and installs them), and, for `resale: false`,
  the superadmin's confirmation that the platform's own licence allows offering it (kept with who and when). Until then
  a customer sees the sheet with « On request to the hosting team » and `POST /api/services` answers 403; a hidden
  application answers 404 to a customer. The rule applies to every customer, a reseller's customers included.
- **Wave 1 reaches 50 applications**: Plausible, Activepieces, Adminer, phpMyAdmin, pgAdmin, Chatwoot, Twenty,
  InvoiceShelf, Mautic, LimeSurvey, Docmost, Cal.com, GLPI, authentik, Stirling PDF, Wiki.js, Mattermost, Odoo,
  IT Tools, ntfy, changedetection.io, SearXNG join the 28. Versions are pinned to tags read from their registries on
  2026-12-19. Licences under BSL, SSPL, Elastic or FSL stay out (Typebot, Directus, Outline…).
- **Database tools in the theme**: the new built-in placeholder `{{panel}}` (the panel's public address) lets the
  Adminer and phpMyAdmin containers import `GET /api/catalog-theme/<tool>.css`, the installation's default theme
  dressed for the tool (the same stylesheet as the panel-launched tools). It carries colours and fonts only, so it is
  public and cached.
- Every manifest is installed for real on Docker with the agent's restrictions (no capability but those a root image
  needs, no-new-privileges, memory and CPU limits, private network) and must answer HTTP on its web port.

## Consequences

- Adding an application stays one folder; the sheet fields are optional, so third-party manifests keep working.
- Screenshots come later, captured from the installed applications.
- A platform with an n8n embed licence ticks one box; without it, n8n stays an internal tool of the team.

## Installation test (2026-12-20)

All 50 manifests were installed on a real Docker with the agent's restrictions (no capability but the agent's, no new
privileges, memory and process limits, restart policy) and probed on their web port:

- 46 answer. Fixes found on the way: listen on IPv4 where the application allows it (Ghost, n8n, pgAdmin, SearXNG,
  Paperless, authentik, Adminer), memory (Metabase, NocoDB, Activepieces), pgvector for Activepieces, the public URL
  for authentik, no ClickHouse init for Plausible, and in the agent NET_BIND_SERVICE for every container: an image
  running as a plain user with a file capability on its server (GLPI's apache2) could not start without it.
- 3 could not be checked in the test machine, which has no IPv6 at all: Activepieces, BookStack and InvoiceShelf
  listen on `::` with no setting to change it. A host booted with IPv6 disabled would hit the same limit.

## Staging server (2026-12-20)

On the staging server (latest dev-env), through the panel itself:

- Activepieces, BookStack and InvoiceShelf start and stay up.
- Activepieces refused to start: `hex:N` makes N characters, not N bytes, and its key must be 32 hex characters
  (`hex:16` gave 16). Same for Cal.com's encryption key. Both now use `hex:32`; the test script used bytes, which hid
  it, and now follows the panel. The ten apps with a generated hex secret were installed again.
- Formbricks is replaced by LimeSurvey (forms and surveys, GPL-2.0). Formbricks runs `pnpm` through corepack at every
  start, so it downloads its package manager from the npm registry before it can migrate: it stayed stuck there on
  the staging server and fails on a host without that access.
