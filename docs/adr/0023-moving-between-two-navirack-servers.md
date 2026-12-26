# 0023. Moving sites between two Navirack servers

- Status: Accepted (schema 67)
- Date: 2026-12-26

## Context

Someone who changes machine has to bring every customer, site, file and database to the new one. Each panel encrypts its
secrets with its own key, the servers may be far apart, a copy lasts hours and will be cut, and the person who does it is
not a developer.

## Decision

- **The new server takes, the old one answers.** The owner creates a code on the old server and pastes it on the new one.
  Nothing on the old server is ever changed by a transfer.
- **The code holds the address and a secret; the secret never travels.** Both sides seal every message with it (AES-256-GCM
  in chunks, key derived per message, the question's number in the answer). A panel reached over plain HTTP, or behind a
  proxy that opens HTTPS, gives nothing away.
- **A code opens every site**, so its creation asks a super administrator for the second factor. It is dead after a day
  unused or a month idle, can be stopped, and belongs to the first server that uses it.
- **Two panels for the settings, two agents for the bytes.** Settings are read again and validated by the new panel like
  anything a person types. Files and databases go from agent to agent as streams, never whole in memory nor through the panel's
  disk. Files are compared first and only differences travel; large ones resume where they were cut.
- **Copies run in turns of fifteen minutes** (operation `move-copy`), so that backups and other sites get theirs. A server
  out of reach, or an agent restarting, is waited for and asked again.
- **What acts on the outside world is held** in `move_items.held` until the switch: domains, scheduled tasks, notifications,
  e-mails (captured), automatic WordPress updates, automatic backups (the old server still makes them). The copy answers on a trial address.
- **The old server is not trusted.** What it says goes through the rules of the forms (`server-move-checks.ts`): a piece refused is
  left out and named in the report. The agent refuses system database names, more bytes than announced and setuid files.
- **Names are kept when they are free** (database, user, file accounts), because PHP sites write them in their files. When
  they are not, `wp-config.php` and the variables follow and the report says so.
- **A copy already in service here is never copied over**: any name of its own, beyond its trial address, counts as in service.

## Consequences

- Private customers stay closed to the team: they are listed by name and must leave private mode themselves.
- Not taken: passkeys (tied to the panel's address), API tokens, logs, licence, history of the backups, settings of the machine.
- Mailboxes and applications of the catalogue are counted and shown as not taken yet; the switch itself comes next.
- The agent refuses a source on a private address unless `AGENT_SSRF_ALLOW` permits it.
- Both servers need this version.
