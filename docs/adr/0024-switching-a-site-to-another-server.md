# 0024. Switching a copied site to the new server

- Status: Accepted (schema 68)
- Date: 2026-12-26

## Context

A copy made by a transfer (ADR 0023) answers on a trial address. Putting it in service means a last copy without losing an
order, then moving the domains. DNS changes take hours to be known everywhere, and are made by someone who is not a developer.

## Decision

- **One operation per site, `move-switch`, started from the new server.** The old server shows a maintenance page and stops
  the site; the last differences are copied; certificates come over; what was held starts here; the old server then hands over
  its visitors.
- **A closing has a number.** Each later question carries it. A site opened again in between, by its administrator or by itself,
  answers another number: the switch gives up instead of going on with a copy that lacks the last orders.
- **The settings are read again once the site is closed** (domains, variables, versions, scheduled tasks, notifications, file accounts).
  When the container depends on what changed, it is deployed again before the site opens.
- **The old server relays, its proxy does it.** Until the DNS is changed, its route file for the site points at the new server.
  Its own copy is stopped, so two sites never take orders at once. Over HTTPS the only certificate accepted is the one the new
  server named (`rootCAs`), never an unverified connection. A domain without a certificate is handed over in plain HTTP only.
- **Relayed visitors all have the old server's address.** They already went through the address filter and the rate limit there, so
  the new server skips both for them. It knows them by that address and by a secret its panel gave to the other one, sent by the old
  proxy in a header and removed before the site: another program of the old server gets no such pass. A list of allowed
  addresses changed on the new server since is applied again there. Failed sign-ins on the sites never ban that address.
- **Certificates travel with the site**, sealed, only while it is closed, and never one that also opens a site staying behind.
  Each domain leaves the place to Let's Encrypt once its DNS has been right for a day. Until then only the old server can renew them: the new one fetches
  the renewed ones there and names them to the old proxy again.
- **A failure gives the site back.** The copy is held first (trial address, nothing scheduled), then the old server is told, again and
  again for about six hours. If the new server disappears during the last copy, the old one opens the site by itself after six hours.
  Asked for by a person, the old server opens first.
- **Opening a site again is done step by step and marked until the end**, so that a Docker or agent failure in the middle is taken up
  again every half hour instead of leaving the site nowhere.
- **The old server keeps everything.** Its administrator can take a site back alone, from Settings, even if the new server is gone.
  What the new server received since the switch stays there: the page says so before both ways back.
- **DNS**: zones linked to the old server are changed, only for a record that led to that server and nowhere else. They are put
  back on the way back unless someone changed them since; one that cannot be is tried again for a week, the site being open. For the others the page shows the record to set and checks it.
- **A site given away takes no change**: `envFor` refuses every permission but reading, the queue refuses its operations, scheduled
  tasks, backups and file accounts stop. `environments.moved` (lib/moved.ts) says where it is at.

## Consequences

- A copy in service is never copied over, whatever a transfer says of it.
- During the relay the site sees the old server's address for relayed visitors (logs, geolocation, rules on addresses).
- No relay behind Coolify's proxy: the page says visitors come back when the DNS is changed.
- Both servers must know their public address, and not share one.
- A transfer closed or a code stopped during the relay ends the renewal of the certificates: change the DNS before they expire.
- Changing the database engine or adding a first database on the old server after the copy asks for a new copy.
- Wildcard domains are not switched. A domain without a certificate is named on the page: https shows an error there until its DNS is changed.
- A site received less than a day after its DNS was changed cannot be handed on to a third server yet.
- An IPv6 address of the new server that the panel does not know counts as another server; the certificate is then replaced ten days before it ends.
- The site is closed for the time of the last copy, the database being copied whole.
- The `environment_certs.kind` list gained `moved`; its constraint now exists once in `schema.sql`, because the file is replayed
  at each start and an older list would refuse the rows of a newer one.
