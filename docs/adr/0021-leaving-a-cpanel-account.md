# 0021. Leaving a cPanel account: mail from a full backup

- Status: Accepted (schema 62)
- Date: 2026-12-25

## Context

Hosts keep a standard cPanel account alive only because their customers' mailboxes live there. The existing IMAP import
needs the password of every mailbox, which the host does not have, and creates nothing: domains, mailboxes and
forwarders had to be made by hand first.

## Decision

- **The full account backup is the source.** Any cPanel account can make one, without reseller or root access, and it
  holds every message, the password hashes and the forwarders. IMAP import remains for other hosts.
- **Two ways in**: Navirack asks cPanel for the backup and downloads it, or the person uploads the file, in pieces that
  resume. The download with an API token is not documented by cPanel, so the upload is always available.
- **The archive is read as a stream**, once to list what it holds and once to import. Nothing is extracted to disk.
- **Password hashes are copied as they are** (SHA512-crypt), so customers keep their password. They are never returned
  by the API nor logged. A mailbox without a usable hash is created with a random password and reported.
- **A separate table and runner** (`mail_migrations`, `services/mail-migration.ts`) rather than a `mail_jobs` kind: one
  backup covers several customers, while a job belongs to one mailbox.
- **Team only.** Each domain is given to a customer, whose plan limits apply.
- **Importing again only adds** messages that are missing (Message-ID and size), which is how the messages received
  during the DNS change are recovered.

## Consequences

- Forwarders to an outside address are listed, not created: aliases stay inside the domain.
- Mailboxes stored as mdbox cannot be read from a backup and are refused before anything is created.
- The backup holds the whole account: it is deleted after seven days, or at once on request.
