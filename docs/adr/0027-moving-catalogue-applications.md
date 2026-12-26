# 0027. Moving catalogue applications, with the sites that use them

- Status: Accepted (schema 75)
- Date: 2026-12-26

## Context

ADR 0023 and 0024 move sites. The applications beside them (a shared PostgreSQL, an automation tool, a password vault) stayed behind, and a
site that uses one of them could not be put in service. An application differs from a site: its data lives in Docker volumes that change
while it runs, several sites may share it, and a second copy at work would do things twice (scheduled jobs, messages sent).

## Decision

- **The volumes travel like the files of a site**: the same sealed exchange, only the differences, resumed after a cut. A first copy is made
  while the application runs there; it is not consistent and is never started. The consistent one is the last, once the application is stopped there.
- **The copy here stays stopped and locked** until it is put in service. Its record says `moved.state = 'copy'` and every action refuses it.
- **What is tied goes together.** Sites and applications that use each other form a group, worked out by the panel (closure of the links): all
  are closed there, then the applications start here, then their sites. One failure gives all of them back; one request for the way back takes all of them back.
- **Each waits for the other by reading its state**, never by holding a worker. A group that has decided to go back cannot be passed to
  "in service" by a late member: the decision and the passage take the same row lock.
- **The images come with the copy**, and the switch uses them as they are: nobody waits for a download while the sites are closed, and a registry
  that does not answer stops nothing. They are kept when the application is given back.
- **Visitors are handed over once the application answers.** The proxy ignores a container until the check of its image passes, and many images
  check once a minute: on Docker 25 or newer they are checked every two seconds while they start.
- **A trial site may fail to start** without its applications: that is said on its line, and it does not stop the copy.
- **The old server is not believed on who may use what**: an application joins here the sites of its own switch only, whose customer may use it, under a
  name a person could have chosen. The old one refuses an application that a private customer's site uses, whatever the list says.
- **An application that cannot start again on the old server does not keep its sites closed**: its containers are created again when they are gone,
  otherwise it is marked as failed there and the sites open. On a way back asked for by a person it is tried first, and the whole group stays in service here
  when it does not start.
- **An old server that is gone for good does not lock the copies**: after some hours (two days once it had opened here, since the old one may
  be handing visitors over) they are copies again.
- **The old server always hears that a site or an application has left**, even without a domain to relay: otherwise it would take it for abandoned
  and open it again six hours later.

## Consequences

- An application cannot be tried here before it is in service. The trial of a site that uses one is limited too.
- Images are named by tag: a moving tag such as `latest` may give a newer version here than there.
- Hard links inside a volume become separate files.
- While the old server relays, the application sees its address in place of the visitors'. Without any certificate there, no relay in HTTPS.
- Sites that share an application must be on the same server here.
- What the application received here stays here after a way back, as for sites.
- On a requested way back, an application starts there before it stops here: for a few moments both work. The page says so.
- Agents that do not know this (feature `service-move`) are refused with the way to update them.
