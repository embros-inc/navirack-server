# 0009. Deploy commands, magic variables and the provisional address

- Status: Accepted (schema 50)
- Date: 2026-12-19

## Context

Phase 2A lot 4 asks for commands around a deployment (migrations before traffic moves), variables describing the
deployment, and an address that works as soon as a site is created, before its domain is ready.

## Decision

- **Release command** (`environments.release_command`): run once by the agent in a throw-away container of the new
  image, with the site's variables, storage and networks, without privilege, routing label or network alias, before the
  new container starts. A non-zero exit stops the deployment; the live version keeps serving. Its output goes to the
  deployment log.
- **Post-deploy command** (`post_deploy_command`): run with `docker exec` in the new container once traffic moved.
  A failure is reported in the log, never rolls back.
- Both are one shell command (4000 characters, no carriage return or NUL), checked by the API and again by the agent,
  kept with the environment (copied by clones) but not in the agent's `spec.json`.
- **Magic variables**: `NAVIRACK_URL`, `NAVIRACK_DOMAIN`, `NAVIRACK_ENVIRONMENT`, `NAVIRACK_SITE`, `NAVIRACK_COMMIT` are
  added to every deployment unless the user set a variable of the same name.
- **Provisional address**: a superadmin can set a wildcard domain (`navirack_meta.preview_domain`, Settings > Sites).
  New environments then get `<slug>.<domain>` instead of `<slug>.preview.localhost`, which the proxy serves with a
  certificate as soon as the wildcard DNS record points to the servers.
- Found while doing this: environment views returned the push webhook secret to anyone allowed to view the
  environment. It is now stripped; deployers still read it from `GET /api/environments/:id/webhook`.
