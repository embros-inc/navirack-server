# 0006. Ready-made images and Dockerfiles written in the panel

- Status: Accepted (schema 47)
- Date: 2026-12-19

## Context

A site could be built from a pack or from the repository's own Dockerfile. Phase 2A of the 2.0 plan also asks for two
sources that need no code of the user's: a published image (an application distributed only as an image) and a
Dockerfile written in the panel (with or without a repository as build context).

## Decision

- **Two build modes** on `environments.build_mode`: `image` (column `source_image`) and `inline` (column
  `inline_dockerfile`). Both go through the same build path as a project Dockerfile, so nothing new runs on the
  server: an image becomes a one-line Dockerfile `FROM <image>`, an inline Dockerfile is written in place of the
  repository's. The container still runs without privileges, behind the HTTPS proxy, with its declared storage
  (`/app/storage`, see ADR 0003).
- **Image references** (`lib/image-ref.ts`) follow the registry grammar: `registry/name:tag` or `@sha256:` digest,
  nothing else (no spaces, no options). `isFloatingImage` flags `latest` and untagged references so the interface can
  advise pinning a version.
- **Inline Dockerfile**: at most 64 KB, it must start with `FROM` (only comments and `ARG` before). With a repository,
  the repository is the build context; without, the context is empty.
- **The pack is a label**: an image ignores the pack's modes (it never has a repository); an inline Dockerfile uses a
  pack that offers both modes (`static`).
- Each value can only be changed while its mode is active (a mismatch is a 422); cloning an environment now copies its
  whole build (mode, Dockerfile path, port, image, inline Dockerfile), which also fixes clones of project-Dockerfile
  sites that came back as pack builds.
- Both modes need the Navirack engine, like the project Dockerfile.

## Consequences

- An image update is a settings change followed by a deploy: the previous image stays available for rollback.
- Private registries (credentials for `docker pull`) are a separate lot; until then only public images work.
