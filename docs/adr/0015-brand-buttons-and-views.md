# 0015. Help links, custom buttons and the simple or full view

- Status: Accepted (schema 58)
- Date: 2026-12-19
- Plan 2.0, lane 2C, lot 2

## Context

The core panel had no way for a host to point its customers to its own tools (documentation, ticket desk, statistics),
which Plesk does with « custom buttons ». The white label (name, logo, colour, host names, per reseller) belongs to the
hosting providers module (navirack-pro) and stays there. Every person also saw the same level of detail: a customer
who only runs a WordPress site met variables, scheduled tasks, SFTP accounts and a terminal at once.

## Decision

- **Help links and custom buttons in the core** (`lib/panel-links.ts`, navirack_meta `panel-links`, superadmin only,
  audited): up to 8 help links (account menu) and 20 buttons, each placed in the side menu, on a site page or on an
  environment page, for everyone, customers only or the team only. Addresses are http(s) only, without credentials,
  and may carry `{site}`, `{site_id}`, `{environment}`, `{environment_id}`, `{domain}`, `{client}` (slug),
  `{client_id}`, filled in the browser with `encodeURIComponent`. A button never runs script in the panel.
- `GET /api/panel-links` returns what one person sees. The hosting providers module may install a resolver
  (`setPanelLinksResolver`): a reseller's own links then **replace** the platform's for its customers, who know only
  its brand. The paid modules keep more than the core: white label and per-reseller links.
- **Simple or full view** (`users.view_mode`, NULL = role default: simple for a customer, full for the team;
  `users.ui_mode` already holds the light/dark appearance). `PUT /api/me/preferences {ui_mode}`; `GET /api/me` returns
  `uiMode` and `uiModeChosen`. The simple view folds away the environment's variables, scheduled tasks, SFTP accounts and
  terminal, and a customer's Integrations; for the team, the version catalogue, Software and Modules. Nothing is
  forbidden: the pages stay reachable by address, the view only removes entries, and a line on the environment page
  offers to show everything.
- In a support session the switch is local to the session: the customer's choice is never changed (403 on the API).

## Consequences

- A view is a presentation choice, not a right: the rights stay those of the role and the sub-account (ADR 0014).
- Existing customers start in the simple view; one click (account menu or profile) brings the full one back.
