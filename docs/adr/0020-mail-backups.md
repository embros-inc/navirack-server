# 0020. Mail backups, apart from the sites

- Status: Accepted (schema 63)
- Date: 2026-12-25

## Context

Hosted mailboxes were in no backup. Hosts need to bring back one message, a batch, or everything a customer had, without
touching the customer's sites, and customers' needs differ. The mail server keeps all mailboxes in one store: a copy of
its data directory could only be restored whole, for every customer at once.

## Decision

- **One backup per mailbox**, read over IMAP with the master account. Any mailbox, message or customer can be restored
  alone, and the backup does not depend on the storage format of the mail server.
- **The same system as the sites**: same destinations (restic, encrypted and deduplicated), same general switch, same
  rotation rules. Hours, retention and destination are separate settings, with hours per customer.
- **A compressed copy stays on disk** (`mail-work/backups/<archive>`, one file per message named after its SHA-256), so
  that each backup reads only new messages. The agent makes a snapshot of that folder; `manifest.json` in it makes a
  backup readable without the panel.
- **An index in the database** (`mail_backup_items`: first and last backup of each message) lists and searches the
  messages without opening a backup. It holds subjects and addresses, never the text of a message.
- **A restore only adds.** Messages already there are skipped (Message-ID and size), nothing is replaced or deleted. It
  can be run again after a failure.
- **An archive outlives its mailbox** (`mail_archives`) for a set number of days, with what is needed to create the
  mailbox again: password hash, size, rules, aliases.
- **The existing queue** (`mail_jobs`, one job at a time): what people ask for goes before the scheduled backups.
- **A restart of the mail server is expected**: a job waits for it, then goes on. A backup that could not read the
  mailbox because the server stayed down fails, it is never reported as good.

## Consequences

- The copy takes disk space on the server, roughly the compressed size of the mailboxes.
- A lost copy is not a lost backup: it is read again from the mailbox at the next backup.
- The latest backup of a mailbox never expires while the mailbox exists.
