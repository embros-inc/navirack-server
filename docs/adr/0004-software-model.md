# 0004. Software model: scopes and typed contracts

- Status: Accepted, step 1 (schema 45)
- Date: 2026-12-19
- Related: [0003](0003-ha-ready-contracts.md); mock-ups « Logiciels » (Infrastructure menu)

## Context

The product principle (19/12): a server starts almost empty and each person installs what they need, either for the
whole server or for one application only (PHP 8.4 for every site, PHP 8.2 for one old ERP). Every piece of software
says what it provides and what it requires, with typed values, so mistakes are refused before anything is installed,
without restricting what can be installed.

Until now the panel knew three unrelated things: catalogue runtimes (packs, built into each site's image), services
(service manifests) and nothing for software outside the catalogue.

## Decision

1. **Typed values** (`lib/typed.ts`): `string`, `int`, `bool`, `size`, `duration`, `semver`, `semver_range`, `url`,
   `port`, `host_port`, `enum`. Each parser refuses a wrong value with what it expected. Version ranges read like
   package managers do (`>=8.2`, `^8.2`, `~8.4`, `8.4.x`, `>=18 <22`, `^20 || ^24`).
2. **Definitions** (`lib/software.ts`): the `navirack-software.yaml` format, version 1. Name, version, family,
   source (`catalog`, `docker`, `apt`, `binary` with a mandatory SHA-256, `git` with a Dockerfile path inside the
   repository), scope (`server`, `client`, `app`), `provides` (typed), `requires` (software ranges, extensions, memory,
   disk, architecture), typed settings written `type(value)`, health check (mandatory for a service), limits, outbound
   network (`none` by default). Unknown keys are refused, never ignored. YAML is parsed without aliases, 64 KiB at most.
3. **Scopes**: for a name, an application gets its own version, else its client's, else the server's
   (`resolveOffer`), the narrowest that fits the range. `checkContract` reports each requirement as ok, warn or fail
   and never throws: it feeds the "Contract check" box of the New site and Install screens.
4. **Inventory** (`services/software-inventory.ts`): one list made of catalogue runtimes in use (grouped by server,
   pack and branch, with the applications using them), services, and declared software (`software_installations`).
   Catalogue runtimes are not copied into the table: the packs stay the source of truth.
5. **API**: `GET /api/software`, `POST /api/software/validate`, `POST /api/software` (team only),
   `DELETE /api/software/:id` (team only), `POST /api/software/check`. Each row only lists the applications the
   caller may view; private clients stay hidden from the team (counted, not named).
6. **Page** Infrastructure > Software (staff), with families, scopes, users and the "Add outside the catalogue"
   dialog that checks a definition before declaring it.

## Not yet (later steps)

- Declaring installs nothing (`status = declared`). The installer goes through the agent (lane A), with the
  versions-runtime rule: a version an application uses is never removed.
- Clients declaring software for their own applications, within their plan (needs a plan feature, off by default).
- Wiring `checkContract` into the New site flow and the pack settings (PHP extensions become `requires`).

## Consequences

- One vocabulary for packs, services and custom software; the module pages and the AI tools can read the same
  contract.
- Cost: one table. Undo: drop `software_installations`, the routes and the page; nothing else depends on them yet.
