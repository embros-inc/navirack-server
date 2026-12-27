# 0030. Deleting stored backups by hand

- Status: Accepted (schema 77)
- Date: 2026-12-27

## Context

Backups only left by themselves, with the retention. To free a disk, or to drop a copy that must no longer exist, the owner
had to work on the server. Yet backups are what is left after an attack: a stolen session must not be enough to delete them.

## Decision

- **Every stored copy** can go: sites, mailboxes, whole platform, on the server's disk or on an external storage. One list,
  Backups > Stored backups, and a button beside each copy where it is already shown.
- **The platform owner only**, in their own session: no technician, customer, API token, AI agent or impersonation.
- **Proof, each time**, tied to one exact list of copies and valid for 15 minutes: a 6-digit code sent to the owner's
  address (kept as an HMAC, 5 guesses for a request whatever the number of codes, 10 codes an hour), or the second factor
  (authenticator, passkey) when the e-mail cannot leave or does not arrive. The word SUPPRIMER is typed as well.
- **Settled for a day**: what an open session can set up without proof does not count for 24 hours. An administrator just added,
  promoted or enabled again deletes nothing; a passkey or an authenticator just added does not confirm; nor does the
  e-mail when the person's address or the panel's way of sending just changed. The team hears about every new administrator.
- **Address held by this panel** (mailbox or DNS zone): no code by e-mail, since the session is enough to open that mailbox.
  The same for 24 hours after the domain left the panel (`released_domains`), as its mail may have been sent elsewhere first.
- **Last copy**: when a site, a mailbox or the panel is left with nothing, it is named and has to be accepted apart. A copy that failed its
  restore test, or that was taken before a fix (files only), does not count as something left.
- **Refused as a whole** when a copy is gone, being read or written, or is the way back of a restore still to confirm. This is
  checked again under row locks at the time of the confirmation.
- **Two steps**: the copies leave the lists and can no longer be restored at once; the operation `backup-delete` then runs
  "restic forget --prune". A destination out of reach is tried again every hour by the retention, and cannot be
  removed from Navirack meanwhile, since nothing could then erase the files.
- **Rows are kept** (`deleted_at`): the schedules still see that the backup was made and do not start another one at once.
- **Told to the whole team** by an e-mail that cannot be turned off, with entries in the audit log and the site's journal.
  Whoever left the team in the last 24 hours gets it too, so that removing them first does not keep it quiet.
- **The panel is saved again** within the hour when its schedule is on: a server rebuilt from an older copy of the panel would
  look for the copies that are gone.
- Copies of private customers are neither listed nor deletable one by one. A platform backup holds them too: deleting it
  takes them along, and a site left without a copy is told without its name.

## Consequences

- An attacker needs the session and the mailbox (or the second factor); the team hears about it either way.
- Copies share their common data: deleting one frees only what no other uses, often less than its size. The page says so.
- Someone with root access to the server can still delete the files; only an external storage with object lock prevents it.
- Going back to the version before an update (`navirack rollback`) brings back the panel's data of that time: copies deleted
  since show again as usable although their files are gone, and restoring one fails.
- Lowering the retention is confirmed the same way when it erases copies: [0031](0031-shorter-retention-confirmed.md).
- Tests: `backup-deletion.test.ts`.
