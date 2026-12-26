# 0025. Mail sent by the server itself, without an SMTP provider

- Status: Accepted (schema 73)
- Date: 2026-12-26

## Context

Until now nothing left a new server before an SMTP provider was set: no alert, no invitation, no form of a site. That is
one account too many for people who do not code, and it reads badly in a product that will have its own mail manager.

## Decision

- **The server sends by default.** An SMTP provider stays possible, in Settings > E-mail, for whoever prefers one. A
  relay already set (panel or `SMTP_URL`) is kept as it is by an update. `MAIL_DIRECT=off` turns direct sending off.
- **Inside the panel, no new container.** The queue is in PostgreSQL and the delivery loop already existed. A Postfix
  would have cost memory all day, one more image to follow, and a second queue to watch and back up.
- **Nothing listens.** The only way in is the gateway of the sites, which keeps its checks (credentials, sender,
  quotas), so the server cannot become an open relay. Private addresses are never contacted, whatever a domain's MX says.
- **Every message is signed (DKIM)** with a key per domain and customer, shared with that customer's mailboxes on the
  domain: opening mailboxes later does not change the record to publish. A key never passes to another customer, so the
  records a former one left in DNS are worth nothing to the next.
- **What is checked is what is sent.** The message is put in its final form first, then its headers are read strictly
  (`lib/mail-message.ts`): one sender, without any doubt, in the domain that was verified. A sender written loosely by an
  old script is written again plainly; one that shows someone else is refused. The signature covers the
  headers that are shown, even when absent, so that none can be added.
- **One site cannot harm the others.** The panel's own mail has its lanes; a site has a share of the deliveries, a
  largest message and a room in the queue (all settings). Contents are stored in pieces, never whole in memory. Blocking,
  switching off or suspending a site holds what it has waiting, and the queue of a site can be emptied.
- **The panel tells the truth about delivery**: port 25, reverse DNS, SPF, DKIM and DMARC are checked and shown one by
  one, with the line to copy, or a button when Navirack manages the zone. Each refusal is kept in the recipient's words,
  with an explanation when it is a known one.
- **A site's domain must be proven** before it can send: it points here, or the customer's DKIM key is published. SPF is
  no proof: it names the server, which every customer shares.
- **The panel's own mail requires TLS** (it carries links that open an account); the sites' mail uses it when offered.
- **It can give way.** The source of sending is one setting. The future mail manager, a module, adds its own source and
  the sites and the panel change nothing.

## Consequences

- Many hosting providers close port 25 or give addresses with a bad reputation. No setting of ours changes that: the
  panel says so and offers the SMTP provider.
- The content of a site's message stays in the database until it is delivered or given up (48 hours by default), then it
  is erased; the log keeps the recipients and the answers.
- IPv4 only: an IPv6 address without its own reverse DNS is refused by the large providers.
- A bounce that comes back later by mail is not read: only the refusals given during delivery are known.
- A panel killed in the middle of a delivery tries that message again after 30 minutes, once it is sure to be over.
- The panel's backups leave the contents out: a restored panel does not send old messages again.
