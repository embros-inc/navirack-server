# 0018. Customer isolation matrix over every route

- Status: Accepted (no schema change)
- Date: 2026-12-20
- Plan 2.0, lane 2C, exit gate

## Context

Isolation between customers was tested route by route, in the test file of each feature. A route added without its
own isolation test could leak data or act on another customer's objects and nothing would notice. The 2C exit gate asks
for a matrix role × resource × action that covers every route.

## Decision

- `buildApp` records every route as it is registered (`onRoute` hook) and returns the list. Extensions loaded at
  start are in it too.
- `isolation-matrix.test.ts` walks that list with three actors against the objects of customer A (sites, environments,
  deployments, backups, cron, mail domain and mailbox, access accounts, services, notification channels, Git and
  registry credentials, API token, jobs):
  - nobody signed in: every route answers 401 or 403, except an explicit list of public routes, each with its reason;
  - the owner of customer B: no route that names one of A's objects returns 2xx, and no GET answer contains a
    distinctive value of A (name, site names, e-mail, mail domain, notification address, Git host);
  - a read-only collaborator of A on one site: nothing on A's other site, and no change on its own site except a
    short list (a manual backup and a security scan, the « safe » level 1 actions, throttled).
- A first check proves each actor is really signed in with the expected rights, so a failed login cannot make the
  matrix pass by itself.
- Parameters are filled from the path segment before them (`/environments/:id` gets A's environment). Kinds without
  a real object of A get an id that does not exist, which still proves the route refuses.

## Consequences

- A new route is in the matrix the day it is added; making it public means adding it to the list with a reason.
- First run found one oracle: `/api/notifications/:id/*` looked the channel up before checking the session, so an
  anonymous call learned which ids exist (404 against 401). Fixed: the session is checked first.
- Limits: change routes are called with an empty body, so a route that validates before it authorizes answers 422
  and is counted as refused; the per-feature tests keep covering the full bodies.
