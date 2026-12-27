# 0031. A shorter retention that erases backups is confirmed

- Status: Accepted
- Date: 2026-12-27

## Context

Deleting stored backups needs a strict proof ([0030](0030-deleting-backups-by-hand.md)). Lowering the retention did the same
without any: "keep 1" on a site, or a rotation of one day, and the next hourly pass erased the rest.

## Decision

- **Only the loss is confirmed.** Each settings change is saved in a transaction that compares the copies let go before and after
  it, with the very function the retention uses. No stored copy lost: saved at once, whether the number goes up or down.
- **Otherwise, the proof of 0030**: list of the copies, word SUPPRIMER, e-mail code or second factor, settled for a day, alert to
  the team. The settings are saved by the confirmation, and the hourly retention erases the copies.
- **Settings covered**: rotation of the server's disk, number kept by a site (and its return to the rotation or to the plan),
  rotation of the mailboxes, days a deleted mailbox is kept, days of the nightly panel backups. The retention of a plan is not: it is
  fixed in each copy when it is made, and changes only the next ones.
- **Seven days ahead**: a setting counted in days also counts the copies it would erase within a week. Without that, keeping one day
  less than the age of the oldest copies would erase them the next day without a word.
- **Platform owner only**: a technician, a customer or an API token may lower the number as long as nothing stored goes. Beyond that they
  are refused, and told the smallest number that keeps every copy.
- **A copy in use counts**: one that is being read, or is the way back of a restore, only waits; it is listed with the others.
- **The list shown is what goes**: when new copies push out others before the confirmation, it has to be asked again.
- **The normal rotation asks nobody.**

## Consequences

- Copies made after the change follow the new settings, so the old ones still leave as new ones come. A site saved every hour
  with a small number to keep renews its copies within hours: an external storage with object lock is what resists that.
- Tests: `retention-change.test.ts`.
