# Navirack services catalogue

Each folder is one ready-to-install application: `services/<id>/service.yaml`. The panel shows them under
**Services**; a user installs one in a few clicks, gives it a domain if it has a web interface, and connects it
to a site over the private network.

The same format is produced when a user imports a Docker image or a compose file (Coolify templates included), so
anything in this catalogue can also be written by hand in the panel.

## Format (v1)

```yaml
navirack: 1
id: postgresql              # = folder name, a-z 0-9 -
name: PostgreSQL
category: database          # database search monitoring analytics automation email cms productivity docs
                            # devtools security ai crm storage other
description: One sentence shown on the card.
website: https://www.postgresql.org
license: PostgreSQL
resale: true                # false when the licence forbids selling it as a managed service

variables:                  # generated once and kept (encrypted), or asked at installation
- key: PASSWORD
  generate: password        # password | hex:N (N hexadecimal characters, not bytes) | laravel-key | uuid
- key: ADMIN_EMAIL
  label: Administrator e-mail
  required: true
- key: ADMIN_PASSWORD
  generate: password
  show: true                # shown to the owner after installation

containers:                 # 1 to 8, started in this order
- name: db
  image: postgres:17.12-alpine     # always a precise version, never latest
  env:
    POSTGRES_PASSWORD: '{{PASSWORD}}'
  command: []               # optional
  volumes:                  # named volumes only, never a host folder
  - name: data
    path: /var/lib/postgresql/data
  memory_mb: 256
  cpu: 0.5

web:                        # optional: the container the proxy serves on the service's domain
  container: app
  port: 3000
  domain: optional          # or required

provides:                   # optional: what a connected site receives
  container: db
  port: 5432
  variables:
    DATABASE_URL: postgres://app:{{PASSWORD}}@{{host}}:5432/app

notes: One line shown on the service page.

# The application sheet (all optional, never installed)
details: A paragraph on what it does and for whom.
tags: [crm, invoices]       # search words
requirements: { disk_mb: 4096 }
ask: [ADMIN_EMAIL]          # at most 3 variables asked by the quick install (never a generated one)
theme: adminer              # adminer | phpmyadmin: imports {{panel}}/api/catalog-theme/<tool>.css
```

Screenshots: `services/<id>/screenshots/1.webp` to `4.webp` (or `.png`), shown on the sheet.

Placeholders: `{{KEY}}` (a variable), `{{domain}}`, `{{url}}` (`https://domain`, empty without domain), `{{panel}}` (the
panel's public address) and, in
`provides` only, `{{host}}` (the name the site reaches the service by). Without `provides`, a connected site gets
`<ID>_HOST`, `<ID>_PORT` and `<ID>_URL`. When the site already has one of the variables (the platform's `DB_*` of
a PHP site, another service), they are prefixed with the service's id, then its name.

## What the engine enforces

Whatever the manifest says, a service runs in its own network, with no published port, no host folder, no
privileged mode, no Docker socket, all capabilities dropped (only those root images need to switch user are kept),
`no-new-privileges`, and memory and CPU limits. Secrets go through private environment files, never the command
line. A manifest that asks for more is refused.

## Adding a service

1. Copy a close example, keep the folder name equal to `id`.
2. Pin the image to an existing version (check it on its registry).
3. Run `npx vitest run src/services-catalog.test.ts` in `apps/api`: every manifest is parsed and checked.

At image build, `node scripts/packs-to-json.mjs services service` converts the YAML to JSON.
