# 0003. Contracts that already hold on several servers

- Status: Accepted (schema 44)
- Date: 2026-12-19
- Related: [0001](0001-environment-placements.md), [0002](0002-stable-database-address.md)

## Context

The high-availability module (paid, later) will run an environment on several servers: a primary, replicas that take
traffic, standbys that take over. Five things in the code assumed exactly one server, and each would have forced a
change to every caller later:

1. The domain check compared a domain with one address.
2. The folder kept across deploys was picked out of the pack contract inline, in the deploy.
3. Nothing recorded where a scheduled task ran, so "once, on the primary" could not be checked.
4. Packs did not say how a site behaves on several servers (sessions, shared folders, tasks to run once).
5. Nothing stopped a second placement from being written on a one-server install.

## Decision

Each assumption gets one place in the code that the module will extend, with the one-server answer unchanged:

| Concern | Single place | One server today |
| --- | --- | --- |
| Entry addresses | `entryTargets()` in `routes/certs.ts`: primary then replicas, standbys excluded. `checkDomain()` accepts a list: pointed at any of them is `ok`, other addresses are listed as `stray`. | One address, the same as `serverTarget()` |
| Declared storage | `declaredStorage()` / `volumePathOf()` in `lib/storage.ts`, read by the deploy and by `GET /api/environments/:id/storage` | One `local` volume, the same path as before |
| Scheduled tasks | `cron_runs.server_id`, filled with the primary; the agent router already sends `exec` to the primary, and the claim in `runDueJobs` plus `cron_runs_one_running` prevent double runs | The panel's server |
| Pack contract | Optional `contract.ha` in `pack.yaml`: `sessions` (none, local, shared, app), `shared_paths` (each one a persistent path), `run_once` (commands for one server per deploy). Checked by `validatePack()`; the health probe must be a path with expected codes. | Read, never acted on |
| Switch | `navirack_meta.ha_enabled`, `GET/PUT /api/settings/ha` (super-admin to change). `addSecondaryPlacement()` refuses while it is off; it cannot be turned off while replicas or standbys exist. `GET /api/environments/:id/placements` lists placements for staff. | Off |

The serverTarget reader also moved from `environments.server_id` to the primary placement (step 2 of 0001 for that
reader).

## Consequences

- Golden tests compare each new function with the formula it replaced, for every pack and mode
  (`ha-groundwork.test.ts`), so a one-server site cannot drift.
- The module only adds placements and acts on the contract; none of the callers above changes.
- Cost: one nullable column and one meta key. Undo: drop `cron_runs.server_id`, delete the key; the code paths fall
  back to the single-server answers they already give.
