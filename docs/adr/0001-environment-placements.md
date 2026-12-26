# 0001. Where an environment runs is a list of placements

- Status: accepted, schema 43 (December 2026)
- Context: delivery plan 2.0, high-availability groundwork

## Context

`environments.server_id` holds the single server an environment runs on. The high-availability module
(replicas in another region, standby servers) needs several servers per environment, and must arrive later
without a regression for the sites that keep one server.

## Decision

- `environment_placements (environment_id, server_id, role)` with role `primary`, `replica` or `standby`,
  and at most one `primary` per environment (partial unique index).
- Today every environment has exactly one placement, the primary.
- Writes go through `setPrimaryPlacement()` (`apps/api/src/lib/placement.ts`); reads through
  `primaryServerId()` or the `PRIMARY_SERVER_JOIN` fragment, which fall back on `environments.server_id`.
- A trigger mirrors any write of `environments.server_id` into the primary placement, so an older version
  (after a rollback) or a manual fix cannot leave the two apart.
- Servers gain optional `region`, `zone`, `provider` and `labels`, shown only when filled.

## Migration in two steps

1. Schema 43 adds the table, back-fills one primary per environment at every start, and keeps writing the
   legacy column. The agent router already reads placements.
2. Once every reader uses the placement functions, one release later, `environments.server_id` and the
   trigger are dropped.

## Consequences

- No behaviour change for one-server sites: the engine's golden files (`agent/testdata/golden`) stay identical.
- Rollback: the previous version ignores the new table and keeps using `environments.server_id`, which stays
  correct thanks to the double write.
- Tests: `apps/api/src/ha-groundwork.test.ts`; schema and trigger also checked on PostgreSQL 16.
