# 0022. Importing a site from the computer

- Status: Accepted (schema 66)
- Date: 2026-12-26

## Context

An import needed one archive holding everything, already on the server or behind a link. Most people leave a host with two
files on their computer: a ZIP of the site and an export of its database. The former import also had fixed ceilings, took
the safety backup before it knew whether the archive was usable, and missed addresses written with escaped slashes.

## Decision

- **Two files, one button.** The browser sends both in 8 MB pieces (`site_uploads`, `services/uploads.ts`), each written
  at its offset on the server of the site, out of its web root. The same file chosen again goes on where it stopped.
  Uploads left behind are swept after three days.
- **Check, then touch.** The agent extracts and checks everything aside (`importCheck`): paths, links, size against the
  free space of the disk, a complete SQL export. Only then come the safety backup and the replacement. A bad file costs
  neither a backup nor a restore.
- **No fixed size.** The free space of the disk is the only limit; files and database are read as streams.
- **WordPress is settled fully**: settings file, table prefix, lines made for the former host, then every form of the old
  address (`http`, `https`, with and without `www`, escaped in JSON, encoded in links) through WP-CLI, which rewrites
  serialised data. E-mail addresses are left alone.
- **Other sites are not guessed at.** Files and database are put in place, and the report says what remains to be done by
  hand. The agent returns codes (`notes`); the panel words them.
- **Not for Git sites**: files put there would vanish at the next deploy.

## Consequences

- Measured with a real WordPress moved from MySQL 8.4 to MariaDB 11.4: a database of 700 MB took 2 min 39 s, 175 000
  replacements, with 38 MB of memory in the agent (`agent/importer_real_test.go`, `NAVIRACK_TEST_IMPORT=1`).
- An import needs room for the archive, its extracted files and the current site at the same time.
- Databases other than MySQL and MariaDB are not covered.
