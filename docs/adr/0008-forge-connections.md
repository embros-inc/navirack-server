# 0008. Forge connections (GitHub, GitLab, Gitea/Forgejo, Bitbucket)

- Status: Accepted (schema 49)
- Date: 2026-12-19

## Context

With ADR 0005 a private repository works, but the user copies a public key into the forge and sets up the push webhook
by hand. Phase 2A asks for forge integrations for clients and the host's team (decision of 19/12: both can connect
their forges, scope shown).

## Decision

- **A connection is a personal access token** (`forge_connections`), not an OAuth or GitHub App registration: it works
  the same on hosted and self-hosted forges, needs no public callback address, and every self-hosted Navirack can use
  it at once. A GitHub App can come later on Navirack Cloud. The token is checked on the forge when connected, stored
  encrypted, never returned.
- **Ownership** as Git accesses: a client's connections (owner manages) or the team's (`client_id` NULL, staff only).
  A client never sees nor uses the team's connections.
- **What Navirack does with it**: lists the account's repositories; for the one picked in New site, generates a deploy
  key, checks the Git server's host keys (pinned for GitHub, GitLab, Bitbucket), adds the public key to the repository
  as read-only, and stores the private key as a Git access of the site's client. Once the site exists, it adds the
  push webhook signed with the environment's secret. A webhook refusal is reported and the site stays.
- **Network**: calls go only to the connection's HTTPS address, after a check that the host is public (no private,
  loopback or link-local address), with redirects refused and a 20 s timeout (`services/forges.ts`).
- **Push receiver** now also reads Bitbucket pushes (`X-Event-Key: repo:push`, `X-Hub-Signature: sha256=…`).
- Removing a connection keeps the sites deploying with their own deploy key; only the link to the account goes.

## Consequences

- A token has the rights its owner gave it: the interface asks only for reading repositories and managing their keys
  and webhooks.
- Bitbucket needs the account user name with an app password (Basic authentication).
