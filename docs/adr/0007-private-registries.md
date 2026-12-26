# 0007. Private container registries

- Status: Accepted (schema 48)
- Date: 2026-12-19

## Context

ADR 0006 added ready-made images and Dockerfiles written in the panel, but only public images could be pulled. Phase
2A of the 2.0 plan asks for private registries (GitHub Container Registry, GitLab, Docker Hub, a company registry).

## Decision

- **Accesses** (`registry_credentials`): registry host, user name, password or token (encrypted with the panel key,
  never returned by the API nor written to the audit log). Owned by a client (only the owner manages them) or by the
  team (`client_id` NULL, staff only), like Git accesses (ADR 0005). A client can never attach a team access, so a
  client's Dockerfile cannot pull the host's private images.
- **Hosts** are normalised (`lib/image-ref.ts`): no scheme, no path; Docker Hub aliases become `docker.io`. With a
  ready-made image, the access must be for the image's registry (read as Docker does: a first component with a dot,
  a port or `localhost`, otherwise Docker Hub).
- **One access per environment** (`environments.registry_credential_id`), only for image, inline and project
  Dockerfile builds; pack builds pull only Navirack's public base images.
- **Agent** (`agent/registry.go`): the credentials go to a private temporary `DOCKER_CONFIG` (folder 0700, file 0600)
  used by that build command alone, then removed. The user's buildx builders and contexts are linked into it so a
  dedicated builder keeps working. Nothing reaches the build context, the image or the log.
- Accesses in use cannot be removed; cloned environments keep their access. Needs the Navirack engine.

## Consequences

- A Dockerfile with FROM lines on several private registries can use only one access for now; a list per environment
  can come later without changing the agent (it already accepts several).
