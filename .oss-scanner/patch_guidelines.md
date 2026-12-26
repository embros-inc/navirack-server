# How we would like patches made

## Scope
- As small as the flaw allows: no refactoring, no renaming, no new dependency. The agent uses Go's standard library only.
- Fix it in the shared check when there is one (`envFor`, `assertSitePermission`, `lib/egress.ts`, the agent's path helpers)
  rather than in the reported route only, and look for the other callers.
- A value that crosses from the panel to the agent is checked on both sides.
- Refusing is the default: an unknown case is an error, never a silent pass.

## Compatibility
- Installed servers update in place. A database change goes at the end of `apps/api/src/db/schema.sql`, only adds, can run
  again without harm (`IF NOT EXISTS`), and raises `SCHEMA_VERSION`.
- A site that works must keep working after the update, without a redeployment.

## Style
- Everything in the code is in English: names, comments, messages. A message shown to users goes through `t()` and gets its
  French translation in `apps/api/src/lib/i18n-fr.ts`.
- Comments say why, briefly. Go code is formatted with `gofmt`.

## Tests
- A regression test that fails without the fix, in the nearest existing `*.test.ts` or `*_test.go` file.
- `npm run typecheck`, `npm test`, and in `agent`: `go vet ./...` and `go test ./...`.

## Branch and commit message
- Against `dev-env`. One sentence in the imperative that says what changes for the user, without prefix.
- Do not describe how to exploit the flaw in the commit message.
