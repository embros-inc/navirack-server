# 0011. Network security: allowed outgoing targets, IP bans, security advisor

- Status: Accepted (schema 55)
- Date: 2026-12-19
- Plan 2.0, lane 2B, lot 2

## Context

The panel sends requests to addresses its users type: webhooks, notification channels, uptime checks, Git forges,
OAuth client metadata, IMAP imports. Each service had its own private-address check (three copies, slightly
different), checked the name and then let `fetch` resolve it again (DNS rebinding), and the team had no way to allow an
internal network or to refuse a host. Failed sign-ins were counted per account (and, since the release audit, capped
per address on the panel), but nothing stopped an address guessing SFTP, SSH or WordPress passwords on the servers.

## Decision

**Outgoing requests** go through `lib/egress.ts`:

- one list of refused ranges (loopback, private, link-local, CGNAT, metadata, multicast, IPv6 ULA/link-local, NAT64,
  IPv4-mapped). The families are kept in separate lists: Node's `BlockList` checks an IPv4 address against IPv6 rules
  as `::ffff:a.b.c.d`, so `::ffff:0:0/96` in a shared list matched every IPv4 address;
- every address of a name must pass; the connection is made to the address that was checked (pinned `lookup`), never
  re-resolved; redirects are never followed; bodies are cut at 1 MB by default; credentials in URLs are refused;
- a platform policy (`navirack_meta` key `egress`): private networks allowed, hosts always refused, an optional list of
  the only hosts customers may target, and whether the team's own hooks may reach private networks (on by default).
  Customers' targets must be https://; the team's may stay http:// (internal tools).

**IP bans** (`services/ip-bans.ts`, tables `ip_bans` and `ip_failures`):

- sources: panel sign-in (password, e-mail code, TOTP, passkey), SFTP/SSH accounts of the sites (authentication hooks),
  SSH to the host (monitoring ingestion), WordPress (`POST /wp-login.php` answered 200 and `POST /xmlrpc.php`, read by
  each agent from the proxy access log), and by hand;
- thresholds per source (default 10 in 15 min; host SSH 8 in 10; WordPress 20 in 10), first ban 60 min, ×4 when banned
  again within 7 days, up to a week; a manual ban can last until lifted;
- never banned automatically: the allowlist, the servers' addresses, Cloudflare's proxies (a ban there cuts every site
  behind Cloudflare), an address a team member signed in from in the last 24 hours. A manual ban of one's own address,
  a server or Cloudflare is refused;
- the panel refuses a banned address in an `onRequest` hook (403, except `/healthz`, the agents' channel and hooks); each
  server drops it in its own nftables table `inet navirack_bans` (sets with timeouts, input and forward, so containers
  are covered), replaced atomically every minute (`agent/bans.go`);
- lifting a ban also forgets the address's failures and its panel sign-in cap.

Forwarded headers are only believed from local and private proxies (dev-env commit "Trust X-Forwarded-For only from
local proxies"), so an address cannot be forged to dodge a ban or to get someone else banned.

**Security advisor** (`services/security-advisor.ts`, `GET /api/security/advisor`): team second factor, panel on HTTPS,
automatic bans on and applied on the servers, wide private networks open to customers, urgent flaws, suspicious files,
recent and off-server backups. Score 100, −20 per failure, −7 per warning. Database only, no call to the servers.

## Consequences

- Behind Cloudflare, sites and the panel see Cloudflare's addresses: no automatic ban applies there (Cloudflare's own
  WAF and rate limiting take over). Reading `CF-Connecting-IP` from trusted Cloudflare peers is a follow-up.
- Routes: `GET/PUT /api/settings/egress`, `POST /api/settings/egress/test` (says whether an address would be reached,
  sends nothing), `GET/POST /api/security/ip-bans`, `DELETE /api/security/ip-bans/:id`, `PUT /api/security/ip-bans/settings`,
  `POST /api/security/ip-bans/sync`. The team reads; the platform owner changes; every change is audited.
- Tests: `network-security.test.ts` (SSRF: private, metadata, mapped, mixed answers, credentials, policy, rebinding,
  redirects, size; brute force: ban and lift, escalation, forged X-Forwarded-For, protected addresses, manual bans,
  SFTP hook, WordPress ingestion, synchronisation, purge; advisor), `agent/bans_test.go`.
