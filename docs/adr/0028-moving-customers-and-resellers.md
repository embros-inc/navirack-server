# 0028. Moving customers, resellers and the platform's brand

- Status: Accepted (schema 76)
- Date: 2026-12-26

## Context

ADR 0023 to 0027 bring sites, mailboxes and applications, each with its customer. A customer without any of them stayed behind, and a
hosting provider lost what makes it one: which customer is a reseller, its limits, the plans it may offer, its brand, and which customers are its own.

## Decision

- **A customer brings its reseller.** What describes a customer now holds the reseller it belongs to, created first with its people. So a single site
  of a reseller's customer is enough to find both here, in the right order.
- **A tab brings the customers that have nothing to copy**, and the platform's own brand, links and plans. It only writes in the database, so there is
  no background operation: the page asks for a few customers at a time and shows how far it is. Cut short, it starts again without doubles.
- **What makes a reseller is given once.** Limits, plans and brand changed here afterwards stand, even when another site of its customers is copied.
  The exception is what could not be kept for want of the hosting providers module: it is completed the next time the customer is brought.
- **A billing number never changes hands.** Two billing systems number their services the same way, so a number stands only beside the reseller it came
  with. A customer that comes without its reseller loses it, rather than answer to an order of the platform's own system.
- **What the reseller is on this server counts**: private or closed, its customer comes as one of the platform's; suspended, its customer comes suspended.
  A customer that came first without its reseller joins it at the next request, unless the team arranged things otherwise here.
- **What this server already has is kept**: its brand, its links, its plans of the same name with other limits, the addresses given to another brand, the
  numbers known to the billing system. The person is told of each piece left out,
  or refused by this version, and what is still to do stays written until it is settled.
- **One level, whatever the old server says**: a reseller described under another one comes as a reseller of its own.
- **The data model is the core's, the management is the module's.** Without the module or its licence here, the customers, limits and brands are kept
  and the page says what to install. The licence is not copied: it belongs to a number of servers, not to the data.

## Consequences

- Private customers stay closed: the customer of a private reseller comes as a customer of the platform, and the page says so.
- The domain a reseller uses for trial addresses is not taken: its wildcard still leads to the old server. Its panel address is, and its DNS is to be changed.
- Not taken: accounts of the team (another server must not be able to appoint administrators here), access tokens, one-time sign-on links. The
  billing system gets a new token; its customers keep their number.
- Navirack Cloud knows a server by its token, given at installation: the new server is added there, the old one removed.
