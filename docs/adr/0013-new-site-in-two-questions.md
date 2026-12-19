# 0013. New site in two questions: repository analysis and migration at creation

- Status: Accepted (no schema change)
- Date: 2026-12-19

## Context

Phase 2A lot 4b: the New site form asks first where the site starts from (my code, a ready-made app, a migration), then
how it is built, and only for one's own code. Two things were missing behind it: knowing what a repository needs before
the site exists, and bringing an existing site in one step instead of « create, then open Import, then confirm ».

## Decision

- **Repository analysis** (`POST /api/repo-analysis`): the panel reads the repository's file list and a few manifest
  files (`MANIFEST_FILES`, size-capped) through the forge API, then runs the same `analyzeProject` as the AI agents. It
  never clones and never runs anything.
  - A public repository of GitHub, GitLab.com, Bitbucket or Codeberg is read anonymously; any other host, or a private
    repository, goes through one of the customer's forge connections (ADR 0008), with the same ownership rules.
  - Requests go through `publicForgeFetch` (egress check, no redirect, 20 s); branch names are checked (`isGitRef`).
  - Bitbucket gives file content only as raw text: there the analysis works from file names alone.
  - The repository may carry `navirack-software.yaml`: its `requires` is checked with `checkContract` against what the
    server offers to this customer (ADR 0004). The answer only informs; site creation still checks everything.
  - Customers need the `git` feature, like Git mode itself.
- **Migration at creation** (`import_source` on `POST /api/sites`): for a PHP or static site in files mode, the archive
  link (or path) is validated before anything is written, then the import is queued right after the first deploy (one
  operation at a time per environment). The import code is shared with the Import tab (`checkImportSource`,
  `queueImport`): same archive rules, same refusal of private addresses for customers, link stored encrypted.
- A migrated PHP site starts with the WordPress set of extensions (most cPanel sites need it); it can be changed in
  « Customise » before creation, or later in Settings.
- « Ready-made app » shows WordPress and links to the services catalogue, where Docker Compose files are imported.

## Consequences

- No schema change, no agent change.
- Anonymous reads are rate-limited by the forges (GitHub: 60 per hour per address): the error tells the user to connect
  their forge account.
- Pro and Cloud: Pro's provisioning API creates sites through the same `createSite`, so `import_source` is available to
  it; the Cloud console has no site creation form yet.
