# Threat model

Navirack is a self-hosted control panel for web hosting (comparable to Plesk, cPanel or Coolify). A hosting team
installs it on its own Linux servers, then runs its customers' sites there: several customers who do not know each other
share the same machines. The panel holds every customer's secrets, and an agent running as root carries out its orders.

Two failures matter more than anything else: one customer reaching another customer's data, and anyone reaching the
host.

## Parts

| Path | What it is | Runs as |
| --- | --- | --- |
| `apps/api` | Panel: REST API, event streams, worker, scheduler, gateway hooks, MCP server (Fastify, TypeScript) | `node`, in a container |
| `apps/web` | Interface (React), served by the API | browser |
| `agent` | Host agent (Go, standard library only): builds and runs sites, files, databases, backups, firewall, root terminal, terminals of sites (in an unprivileged container of the site's image) | **root, on the host** |
| `apps/api/src/mail-gateway.ts` | SMTP relay of the sites, asks the panel for every decision | container on the sites' network |
| `packs`, `services` | Site runtimes and application catalogue: data that becomes Dockerfiles and containers | read by the panel |
| `deploy` | Install, update and uninstall scripts, `navirack` command | root, by the operator |
| `modules` | Contract and example of external modules | separate services |

The panel calls the agent over a unix socket with a token. Agents of secondary servers poll the panel over HTTPS
instead and only run calls signed with the panel's Ed25519 key (`agent/join.go`, `apps/api/src/routes/servers.ts`).

## Who can already do what

Always name the role an attack needs. These rights are intended:

- **Platform owner** (`superadmin`): root on every server (root terminal, updates, modules, firewall). Nothing above it.
- **Technician** (`technician`): manages the resources of every customer except *private* ones. No root terminal, no
  modules, no licence, no team management, no platform settings reserved for the owner.
- **Customer owner** (`client` / `owner`): everything on their own sites, within their plan. Deploying their own code,
  Dockerfile or image means **running arbitrary code in their own build and their own container**: that alone is not a bug.
- **Collaborator** (`client` / `collaborator`): only the permissions listed for each site in `site_permissions`, plus
  mail when `mail_access` is set.
- **Personal API token**: at most its owner's rights, read-only when created so, and never account management.
- **AI access** (MCP): the intersection of its owner's rights with its level, permissions, sites, environments,
  addresses and daily budget (`apps/api/src/lib/ai-policy.ts`). A route that is not classified is refused. Sensitive actions
  wait for a human approval bound to the exact request (`routes/ai-approvals.ts`).
- **SFTP/SSH account**: one environment, optionally one folder or read-only.
- **Support session** ("sign in as"): the customer's rights, with a recorded reason; read-only sessions change nothing.

## Boundaries that must hold

1. Nobody signed in to any access beyond the public routes listed in `apps/api/src/isolation-matrix.test.ts`.
2. Customer to another customer: data, files, databases, secrets, backups, mail, logs, networks, build results, and
   even the existence of a resource (the answer is 404).
3. Collaborator to a permission or a site they were not given.
4. Site, build, catalogue service, database or tool container to the host, the agent's socket, the Docker socket, the
   panel's network and database, or another customer's containers and volumes.
5. Customer to staff, and technician to platform owner or to the host.
6. Token or AI access to more than it was granted, including through prompt injection: third-party text (logs, commit
   messages, plugin names) must never turn into an approved action.
7. Technician to the resources of a private customer (`hiddenFromStaff`, `notPrivateSql`).
8. A compromised secondary server to the panel or to the other servers.
9. Navirack to what it does not manage: it often runs next to Coolify or other containers and must never read, change or
   stop a container, volume, network or firewall table it did not create (`orchestrator-guard.ts`, `agent/engine.go`).

## Where untrusted input enters

- **Routes with an object id** (`apps/api/src/routes/`). Access goes through `envFor` and `assertSitePermission`
  (`app-context.ts`). Look for routes that load a row by id without them, check the parent but not the child, or accept a
  second id in the body.
- **What a customer sends to be built**: Git address and branch, repository content, project or inline Dockerfile, image
  reference, compose file, build and deploy commands, pack settings, environment variables. See `agent/engine.go`,
  `apps/api/src/lib/{image-ref,compose-import,project-analysis,git-source}.ts`, `packs.ts`. Builds share the server's Docker
  builder. Injection into a generated Dockerfile, label, env file or argument list matters.
- **Files handled by a root process**: file manager, archive imports, backup restore, copies between environments,
  quarantine. The customer controls the volume while the agent works in it, so symbolic links, races, `..`, hard links,
  device files and archive entries are all attacker-controlled (`agent/fs.go`, `nofollow.go`, `importer.go`,
  `snapfiles.go`, `backup.go`).
- **Domains and web rules** become Traefik configuration (`agent/routes.go`, `lib/webrules.ts`, `lib/domain-claims.ts`).
  Taking the panel's host name or another customer's domain is serious.
- **Databases**: imports and dumps, names and users on the shared MariaDB, the proxied Adminer and phpMyAdmin
  (`routes/db-tools.ts`, `agent/db.go`, `agent/dbtools.go`).
- **Addresses the servers connect to**: webhooks, notification channels, uptime checks, Git, forges, IMAP and archive
  imports. Guards: `lib/egress.ts` in the panel, `agent/ssrf.go` and `agent/gitguard.go` on the host. Usual bypasses: DNS
  rebinding, redirects, IPv6 forms, cloud metadata.
- **Hooks**: Git pushes signed per environment (`routes/automation.ts`); SFTP, SSH and mail gateways authenticated by a
  shared secret (`routes/access.ts`, `routes/mail.ts`).
- **Sign-in**: password, e-mail code, magic link, passkey, TOTP, one-time password links, OAuth server for AI clients
  (`services/auth.ts`, `services/passkeys.ts`, `routes/auth.ts`, `routes/oauth.ts`). Attempt limits and bans depend on the
  client address, so forging it matters (`lib/client-ip.ts`, `services/ip-bans.ts`).
- **Mail**: sender identity and quotas of the relay, HTML messages, mailbox imports and exports.
- **Text shown to someone else**: site names, commit messages, logs, WordPress plugin names, abuse reports, HTML mail,
  theme files. Stored XSS that runs in a staff session is the interesting case.
- **Output of the agent and of tools**: Docker, restic, WP-CLI and Git print text a customer can influence.
- **Install and update scripts** (`deploy/`): run as root; downloads, file permissions, secrets on a command line.

## What an attacker wants

Root on a host; the agent token and socket; `APP_KEY` (encrypts stored secrets and derives the key that signs orders to
the agents); `HOOK_SECRET`; the panel's PostgreSQL; the MariaDB root password; backup repositories and their keys; customers'
environment variables, database passwords, Git, registry, DNS and S3 credentials; sessions, tokens and second factors;
TLS private keys; mailbox contents.

## Severity

Rate with the least privileged role that really works, and the state of a default installation.

- **Critical**: code execution on a host, or access to the panel's secrets or another customer's data, without signing in
  or from any customer account, collaborator, site or container. Forged or replayed orders to an agent.
- **High**: customer to staff, technician to platform owner or host; an AI access or token that performs an action it was
  refused; taking another customer's domain; stored XSS in a staff session; bypass of the second factor or of the attempt
  limits that makes guessing practical; server-side requests that reach an internal service or cloud metadata.
- **Medium**: a collaborator exceeding their permissions inside their own customer; a technician reading a private customer;
  server-side requests that only reveal whether a port answers; one customer making the panel or other customers' sites
  unavailable; an action missing from the audit log that hides an abuse.
- **Low**: existence of an object revealed without its content; denial of service limited to the attacker's own site;
  missing hardening without a demonstrated effect.

One step down when the attack needs an unusual setting that the interface warns about. A denial of service that needs
massive traffic is not a finding.

## Out of scope

- What the platform owner does with their own rights, and anyone who already has root on the host or the Docker group.
- A customer attacking their own site or container, or the vulnerabilities of the application they chose to host.
- Vulnerabilities inside third-party images of `services/`, unless our definition exposes them (port, secret, network,
  privilege).
- A dependency's CVE without a path from our code to the vulnerable function.
- Development-only parts: `ORCHESTRATOR=fake`, simulated agent, demonstration terminal, PGlite, `*.test.ts`, `e2e/`,
  passwords and keys written in tests.
- The Hosters module and Navirack Cloud, which live in other repositories. What *loads* or *talks to* them here is in scope
  (`apps/api/src/extensions/`, `services/cloud-link.ts`, `services/cloud-report.ts`).
- Missing headers or cookie flags without a working attack.

## How to exercise it

The image built from `.oss-scanner/Dockerfile` works offline. It has Node, Go, restic, git and the built project in
`/src`; `navirack-agent` is in `/usr/local/bin`. It has no Docker daemon: tests that need one skip themselves.

```bash
npm test                                                   # all panel tests, about 3 minutes
npx -w apps/api vitest run src/isolation-matrix.test.ts    # one file
cd agent && go test ./...                                  # agent, about 2 minutes
cd agent && go test -run TestName -count=1 .
```

- **Panel**: `buildApp` (`apps/api/src/server.ts`) starts the whole application in memory with an embedded PostgreSQL, a
  simulated engine and a simulated agent; `app.inject` sends requests. `intrusion-2-0.test.ts` is the shortest example with
  an owner, two customers and an anonymous caller: start a proof from it.
- **Agent**: `newTestAgent` (`agent/agent_test.go`) gives an agent whose Docker commands are recorded instead of run, with
  real files, git and restic. Showing the command that would be run is an acceptable proof.
- `docs/adr/` explains decisions; 0011 (network), 0014 (support sessions) and 0018 (isolation matrix) concern security.
  `docs/reference.md` (French) describes every option.
