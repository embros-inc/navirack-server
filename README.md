<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brand/navirack-proue-logo-sombre.svg">
    <img src="apps/web/public/brand/navirack-proue-logo-clair.svg" alt="Navirack" height="72">
  </picture>
</p>

<p align="center">
  An open-source, self-hostable control panel for web hosting.<br>
  Run all your clients' sites on your own Linux servers, from one interface.
</p>

<p align="center">
  <a href="https://navirack.com/docs/installation/">Documentation</a> ·
  <a href="https://navirack.com">Website</a> ·
  <a href="LICENSE">AGPL-3.0</a>
</p>

---

## About

Navirack turns any Linux server with Docker into a shared hosting platform. It builds and runs your sites itself, publishes them over HTTPS, backs them up, keeps them secure, and gives your team and your clients a simple interface to manage them: no terminal needed.

Your servers, your data, no vendor lock-in.

## Installation

```bash
curl -fsSL https://navirack.com/install.sh | sudo bash
```

With your panel's domain and admin e-mail:

```bash
curl -fsSL https://navirack.com/install.sh | sudo bash -s -- --domain panel.example.com --admin-email you@example.com
```

- Runs on Debian or Ubuntu (recommended); Red Hat family supported. Docker is installed if missing.
- Run the same command again to **update**: a backup is taken first, and the previous version comes back if the new one does not start.
- Uninstall (data kept): `curl -fsSL https://navirack.com/uninstall.sh | sudo bash`

Full guide, options and requirements: **[navirack.com/docs/installation](https://navirack.com/docs/installation/)**.

## Features

- **Any stack**: PHP 8.2 to 8.6 (OpenLiteSpeed, Nginx or Apache), Node.js, Python, Go, Java and static sites.
- **Git deployments** with live logs, zero-downtime switch-over, one-click rollback and webhooks (GitHub, GitLab, Gitea, Forgejo).
- **Automatic HTTPS** with Let's Encrypt, custom domains and web rules applied without restarting the site.
- **Database manager** on demand (phpMyAdmin or Adminer), added to one site, to one customer, or to the accounts chosen for the whole server, opened from the panel already signed in to the site's database: no port or domain opened, stopped when idle, dressed in the panel's theme.
- **Backups** encrypted and deduplicated, to the server's disk or any S3-compatible storage, with self-service restore.
- **Security**: WordPress vulnerability scans and one-click fixes, malware scans, web application firewall, intrusion blocking, mandatory 2FA and passkeys for staff.
- **WordPress** tools: updates with automatic rollback, maintenance mode, fleet-wide updates.
- **Clients and plans**: per-client isolation, quotas, per-site permissions, SFTP/SSH accounts and a web terminal.
- **E-mail and DNS** (optional): mailboxes with webmail, Cloudflare or self-hosted DNS.
- **Multiple servers** managed from one panel, without opening any port on the secondary servers.
- **AI-ready**: built-in MCP server, scoped tokens, every AI action logged.
- **Light on resources**: hosted sites always come first; the panel stays under 250 MB of memory.

## For hosting companies

The optional **Hosters module** (paid license, per server and per month) adds resellers, white label and billing provisioning (WHMCS). The core stays free and fully usable without it.

## Development

Requires Node.js 22 or later.

```bash
npm install
cp .env.example .env            # then set ADMIN_PASSWORD (12 characters minimum)
set -a; . ./.env; set +a
npm run seed -w apps/api        # default plans and super administrator
npm run dev                     # API on :3001, interface on :5173
```

No Docker needed for development: the engine and the server agent are simulated. Architecture, configuration and every option are described in the [technical reference](docs/reference.md) (French).

## License

Navirack is released under the [GNU AGPL-3.0](LICENSE).
