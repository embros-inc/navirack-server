# 0016. Quick search (Ctrl+K)

- Status: Accepted (no schema change)
- Date: 2026-12-19
- Plan 2.0, lane 2C, lot 3

## Context

The palette opened by Ctrl+K only knew a hard-coded list of pages and the sites the browser had already loaded. It could
not find a domain, a service, a mailbox, a DNS zone, a server or a person, offered pages the person could not open
(and missed the ones added by modules or custom buttons), and had no actions. Coolify, Vercel and Plesk all make this
search the fastest way around the panel.

## Decision

- **Names come from the server**: `GET /api/search?q=` (2 to 80 characters, `LIKE` wildcards taken literally, at most 6
  hits per kind). Kinds: site, environment, domain (each domain of an environment), service, mail domain, mailbox,
  DNS zone and, for the team only, server, customer and person. **Each kind applies the visibility rule of its own list
  page**: the team never sees a private customer; an owner sees its account; a collaborator only the sites given to it
  (and their domains); mail only for the owner and members with mail access; DNS for the owner. The search is never a
  way to learn a name that the page would hide (`search.test.ts`).
- **Pages come from the person's own menu** (`buildNav`), so modules, custom buttons and the simple view are followed
  without a second list. The pages of an area (settings, security…) come from `areas.tsx`, shared by its menu and the
  palette.
- **Actions**: new site (`/sites?new=1`), install a service (`/services`, and `/services?app=<id>` opens the installer
  of one application), invite a member, add a server, new customer, simple/full view, light/dark appearance. On an
  environment page, its tabs come first (« This environment › Files »…).
- Ranking: label starting with the query, then a word of it, then anything else; sections stay grouped and the section
  with the best match comes first. While the next answer loads, the previous hits stay only where they still match.
- Nothing typed in the palette is stored (no recent searches in the browser), as for every form of the panel.

## Consequences

- One query per kind and per keystroke (debounced 140 ms, cached 30 s): cheap on the indexes that already exist; no
  full-text index is needed at the panel's sizes. Accent-insensitive matching stays on the browser side (pages,
  actions); names are matched case-insensitively by the database.
- The Cloud console and the Pro module get the same palette through the core; the Cloud console has its own search
  over its tables.
