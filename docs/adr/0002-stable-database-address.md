# 0002. Sites reach their database through a stable address

- Status: accepted, step 1 (December 2026)
- Context: delivery plan 2.0, high-availability groundwork

## Context

Sites get `DB_HOST=mariadb`, the alias of the shared MariaDB on the edge network. With high availability the
primary database can move to another server; the site must not have to change its configuration then.

## Decision

- Every agent connects the shared MariaDB to each environment's private network under the alias
  `db.svc.internal` (`attachDatabaseAlias` at each deployment), and disconnects it before removing that network.
  A new connection is added; a running site never loses its database.
- The panel reads and writes `DB_HOST` through `lib/database-address.ts` only (`newDatabaseHost`, `databaseHostOf`).
- Later, `db.svc.internal` can point to a proxy that follows the primary; the site keeps the same `DB_HOST`.

## Steps

1. This release: agents set the alias; sites keep `mariadb`, because a remote agent not yet updated does not
   set it (an N-1 agent must keep working).
2. When every agent reports a version that sets the alias, `newDatabaseHost()` returns `db.svc.internal` and
   existing sites move at their next deployment (`DB_HOST` is a locked system variable, read again by the app).

## Consequences

- Nothing changes for running sites in step 1; the engine's golden files are unchanged.
- Rollback: an older agent ignores the alias; the extra network connection is harmless.
- Tests: `agent/dbalias_test.go`, `apps/api/src/lib/database-address.test.ts`.
