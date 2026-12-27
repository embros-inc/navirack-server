# 0029. What takes the room on a server, and what can go safely

- Status: Accepted (no schema change)
- Date: 2026-12-27

## Context

The panel said how full a disk was, never by what. The Docker cleanup (0010) ran "builder prune", which only empties the
cache of Docker's default builder: the sites are built by `navirack-builder`, whose cache lives in a volume of its own and
was never cleaned. It also emptied caches and untagged images that belong to Coolify when both share a server.

## Decision

- **On request only.** The platform owner starts the measure (operation `disk-analysis`, a heavy job); the result is kept in
  `navirack_meta` (`disk-usage:<server>`) until the next one. The page itself only reads how full the disks are.
- **Three parts** (agent/diskusage.go): `quick` (images, build cache, containers, logs, packages), `volumes`, `files`. Each
  folder is walked once, by one `du` at a time, at the lowest CPU and I/O priority. Docker is asked through its API for the
  images and cache alone: "docker system df" would have it walk every volume at full speed. Network shares are not walked.
- **Everything adds up.** Each byte is counted in one group; what no part explains is shown as "Not detailed".
- **Whose it is** comes from labels and names. What belongs to Coolify or to unknown software is shown, never offered.
- **Safe to delete** means made again by itself: cache of the sites' builder, untagged images carrying Navirack's label, tool containers
  stopped for over an hour, downloaded packages (`apt-get clean`). The agent finds them again when it deletes; nothing is
  deleted from the list on the screen. Volumes stay a separate, typed confirmation (0010).
- **The rest is advice.** Volumes left without a site, backups kept here, the largest site and the mailboxes are named with
  their size and a link to the page where the owner decides; this page deletes none of them.
- **The automatic cleanup uses the same steps** (`cleanSteps`): it now includes the cache of the sites' builder, and leaves
  Docker's default cache alone when Coolify is on the server.
- **Images are removed one by one**, never by "docker image prune": on Docker 29 that command, even with nothing to remove,
  makes every image being loaded or pulled at that moment fail (5 deployments out of 5; none with "image rm").
- **Coolify is there** when a container of its own exists or its folder `/data/coolify` does (remove that folder
  once Coolify is gone, or its share stays untouched). Docker's default build cache
  may be anyone's: the page only shows it. The automatic cleanup empties it, past the age limit, where there is no Coolify.
- **Mounts**: links and folders mounted twice are resolved first, so that Docker on a data disk is not taken for unknown
  files. A network share that does not answer within 5 seconds makes the disk it is on "not measured".
- An agent's answer is checked before it is kept.
- Names of the sites of private customers are not shown.

## Consequences

- Docker 23 or later is needed for the Docker part; without it, the rest is still measured and the page says so.
- The page is under Server > Disk; "Builds and disk" is now "Builds".
- Tests: `agent/diskusage_test.go`, `site-operations.test.ts`.
