# Architecture decision records

One file per structural decision: the context, the decision, what it costs and how it is undone.
Numbered in order; a decision that is replaced keeps its file and points to the new one.

| # | Decision | Status |
| --- | --- | --- |
| [0001](0001-environment-placements.md) | Where an environment runs is a list of placements | Accepted (schema 43) |
| [0002](0002-stable-database-address.md) | Sites reach their database through a stable address | Accepted, step 1 |
| [0003](0003-ha-ready-contracts.md) | Contracts that already hold on several servers | Accepted (schema 44) |
| [0004](0004-software-model.md) | Software model: scopes and typed contracts | Accepted, step 1 (schema 45) |
| [0005](0005-private-git-access.md) | Private Git repositories: deploy keys and access tokens | Accepted (schema 46) |
| [0006](0006-image-and-inline-builds.md) | Ready-made images and Dockerfiles written in the panel | Accepted (schema 47) |
| [0007](0007-private-registries.md) | Private container registries | Accepted (schema 48) |
| [0008](0008-forge-connections.md) | Forge connections (GitHub, GitLab, Gitea/Forgejo, Bitbucket) | Accepted (schema 49) |
| [0009](0009-deploy-commands-and-provisional-address.md) | Deploy commands, magic variables and the provisional address | Accepted (schema 50) |
| [0010](0010-running-sites-upkeep.md) | Running sites: metrics, builds per server, Docker cleanup, health monitor | Accepted (schema 54) |
| [0011](0011-network-security.md) | Network security: allowed outgoing targets, IP bans, security advisor | Accepted (schema 55) |
| [0012](0012-panel-backup-and-host-services.md) | Nightly panel backup, site restore after a lost server, system services, validation | Accepted (schema 56) |
| [0013](0013-new-site-in-two-questions.md) | New site in two questions: repository analysis and migration at creation | Accepted (no schema change) |
| [0014](0014-sub-accounts-and-support-access.md) | Sub-accounts with role presets, traced support sessions | Accepted (schema 57) |
| [0015](0015-brand-buttons-and-views.md) | Help links, custom buttons, simple or full view | Accepted (schema 58) |
| [0016](0016-quick-search.md) | Quick search (Ctrl+K): names by visibility, pages from the menu, actions | Accepted (no schema change) |
| [0017](0017-application-sheets-and-licences.md) | Application sheets, licences that forbid resale, wave 1 (50 applications), tools in the theme | Accepted (no schema change) |
| [0018](0018-isolation-matrix.md) | Customer isolation matrix over every route (anonymous, other customer, read-only collaborator) | Accepted (no schema change) |
| [0019](0019-areas-and-one-subject-per-page.md) | Areas with their own menu, one subject per page | Accepted (no schema change) |
| [0020](0020-mail-backups.md) | Mail backups, apart from the sites: one per mailbox, restores that only add | Accepted (schema 63) |
| [0021](0021-leaving-a-cpanel-account.md) | Leaving a cPanel account: mail from a full backup | Accepted (schema 62) |
| [0023](0023-moving-between-two-navirack-servers.md) | Moving sites between two Navirack servers: a code, sealed messages, copies that resume | Accepted (schema 67) |
| [0024](0024-switching-a-site-to-another-server.md) | Switching a copied site: last copy, relay by the old server, way back | Accepted (schema 68) |
| [0025](0025-mail-sent-by-the-server-itself.md) | Mail sent by the server itself, without an SMTP provider | Accepted (schema 73) |
| [0026](0026-moving-mailboxes.md) | Moving mailboxes between two servers | Accepted (schema 74) |
| [0027](0027-moving-catalogue-applications.md) | Moving catalogue applications, with the sites that use them | Accepted (schema 75) |
| [0028](0028-moving-customers-and-resellers.md) | Moving customers, resellers and the platform's brand | Accepted (schema 76) |
| [0029](0029-what-takes-the-room-on-a-server.md) | What takes the room on a server, and what can go safely | Accepted (no schema change) |
| [0030](0030-deleting-backups-by-hand.md) | Deleting stored backups by hand | Accepted (schema 77) |
| [0031](0031-shorter-retention-confirmed.md) | A shorter retention that erases backups is confirmed | Accepted (no schema change) |
