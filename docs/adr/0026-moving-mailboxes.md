# 0026. Moving mailboxes between two servers

- Status: Accepted (schema 74)
- Date: 2026-12-26

## Context

A transfer (ADR 0023) brings sites; their customers' mailboxes stayed behind. Mail differs from a site: it cannot be closed for the last
copy, messages keep arriving on the old server until the MX record changes everywhere, and people hold their own passwords.

## Decision

- **The unit is the mail domain**, chosen apart from the sites: an MX record covers a whole domain.
- **The old panel reads its mailboxes with its own access** and gives them through the sealed exchange. No password travels in clear,
  no port is opened, nothing there is changed. Password hashes and the DKIM key come along: people keep their password, and the
  published DKIM record stays right, so messages sent from either server pass during the change.
- **Copy, then follow.** Each folder remembers how far it was read (UIDVALIDITY and last UID). The next looks, one an hour, only ask for
  what came after: a folder without news costs one question, and what people moved or deleted here since is not put back. A message is
  compared with those already here (Message-ID and size) only where a copy was cut.
- **The old server's settings win until mail arrives here**, then they are left alone: passwords, sizes, rules, aliases. What people changed or deleted here meanwhile stays theirs, and what was never created is created at any time.
- **One mailbox does not hold the others**: one that is full, or gone from the old server, is said on the page while the rest goes on.
- **The end is seen, not declared.** Every MX of the domain must name this server, and that name lead to its address (both servers may bear
  the same name). A last look, started two days later, brings what came in between, and the domain is done.
- **The copies are mail jobs** like exports and backups: one at a time, one message at a time, a pause between two, followed in the
  activity bar. The hourly looks come after what people asked for.
- **What the old server says is checked**: names, hashes of a known cost, the key (its public half is worked out here), rules, sizes. A domain
  held by another customer here is refused.
- **A mailbox suspended there** has to be open here for its copy: until it is suspended too, at the end of its copy or as soon as the copy is
  stopped, its password is one nobody knows.

## Consequences

- What people do on the old server between the copy and the change of DNS is not followed: a message deleted there stays here, one moved to
  another folder there is in both here. The page says so, and to change the DNS soon after the copy.
- A message too large, or that could not be read, is named at every look and at the end: the page then does not say that the old domain can go.
- As soon as a domain is here, the sites of this server deliver to it locally, before the DNS changes. The page says so.
- Mail programs must be given the new server name, unless both servers bear the same one.
- Private customers stay out, as for sites.
