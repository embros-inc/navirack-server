# 0014. Sub-accounts with role presets, and traced support sessions

- Status: Accepted (schema 57)
- Date: 2026-12-19
- Plan 2.0, lane 2C, lot 1

## Context

A customer could already invite collaborators and give them rights site by site (`site_permissions`). Inviting someone
meant ticking up to 11 boxes on every site, a new site was invisible to every collaborator until the owner came back,
and mail (which belongs to the customer, not to a site) was reserved to owners. The team could sign in as a customer
for one hour and its actions were logged with the impersonator, but nothing said why, nothing stopped a support person
from changing things while only looking, and the customer never saw it.

## Decision

- **Role presets** (`lib/members.ts`): read, deploy, files, mail, developer, and custom (rights chosen site by site).
  Each preset maps to a fixed list of site rights; `developer` never includes `access.manage` (SFTP/SSH accounts stay
  with the owner).
- **site_permissions stays the only place rights are read from.** A preset writes one row per site. « All sites »
  (`users.all_sites` + `all_sites_permissions`) also writes the row for every site created or transferred in later
  (`grantNewSite` in the same transaction as the site). No access check changes, so the isolation rules and their tests
  stay as they were.
- **Mail access** (`users.mail_access`): a collaborator may manage the customer's mail domains and mailboxes; the mail
  routes accept an owner or such a collaborator. Given by the `mail` preset, optional on the others.
- `PUT /api/clients/:id/users/:userId/access` (owner or team, never for a private customer seen by the team), and an
  optional `access` on `POST /api/clients/:id/users`. Editing one site's rights by hand turns the access into `custom`.
  Every change is audited with its before/after.
- **Support sessions**: `POST /api/auth/impersonate/:userId` requires a `reason` (5 to 300 characters) and takes
  `read_only` (the panel ticks it by default). Both are stored on the session. A read-only session refuses every
  non-GET API call except leaving it and signing out. A support session cannot open another one. The session still
  ends after one hour and is never renewed.
- **The customer sees it**: `GET /api/me/support-access` lists the sessions on the account (owner: every user; a
  collaborator: sessions on themselves) with the team member, the reason, read-only or not, the end and the number of
  changes made (audit events carrying an impersonator during the session). Shown in « My profile ».

## Consequences

- Existing collaborators keep their rights (preset NULL, shown as custom when they have rights).
- API clients that signed in as a customer without a reason now get 422: the reason is part of the contract.
- The reseller « connect as client » of navirack-pro follows the same rule (reason, history visible to the customer).
