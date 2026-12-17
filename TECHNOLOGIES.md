# Technologies utilisées

Document interne de référence : il n'est pas déployé (exclu de l'image Docker par `.dockerignore`).
À tenir à jour à chaque ajout ou retrait de dépendance. Les versions exactes font foi dans `package-lock.json`.

Légende : **en place** = utilisé et testé · **P-1** = prévu, interface prête, à valider sur un serveur réel.

## 1. Langages et environnement d'exécution

| Technologie | Version | Rôle |
|---|---|---|
| TypeScript | 7 | API et interface |
| Go | 1.22+ (bibliothèque standard seulement) | Agent serveur `navirack-agent` sur l'hôte |
| Node.js | ≥ 22 (image : 24, bookworm-slim) | Exécution de l'API et des commandes de maintenance |
| npm (workspaces) | — | Dépendances : `apps/api`, `apps/web`, un seul fichier de verrouillage |
| Shell POSIX (`sh`) | — | Installeur `deploy/install.sh`, commande `navirack` |
| SQL (PostgreSQL) | — | Schéma versionné `apps/api/src/db/schema.sql` (migrations idempotentes) |

## 2. API (`apps/api`)

| Bibliothèque | Version | Rôle |
|---|---|---|
| Fastify | 5 | Serveur HTTP, routes, SSE (mises à jour en direct) |
| @fastify/cookie | 11 | Cookie de session (`httpOnly`, `SameSite=Strict`) |
| @fastify/static | 11 | Interface web servie précompressée (brotli, gzip) |
| Zod | 4 | Validation de toutes les entrées, messages en français |
| pg (node-postgres) | 8 | Accès PostgreSQL en production (pool de 4 connexions) |
| @electric-sql/pglite | 0.6 | PostgreSQL embarqué pour le développement et les tests (chargé à la demande) |
| @node-rs/argon2 | 2 | Hachage Argon2id des mots de passe (panneau, comptes SFTP/SSH, boîtes mail) |
| bcryptjs | 3 | Hachage bcrypt pour la protection par mot de passe des sites (format Traefik) |
| nodemailer | 10 | Envoi des e-mails du panneau par SMTP (chargé à la demande) |
| qrcode | 1.5 | QR code de la double authentification (chargé à la demande) |
| yaml | 2 | Lecture des packs au build (convertis en JSON pour l'exécution) |
| node:crypto | intégré | AES-256-GCM (secrets), HMAC-SHA256 (webhooks), TOTP, clés DKIM RSA-2048, jetons |
| ssh2 | 1 | Terminal web : client SSH vers la passerelle, génération des clés ed25519 (chargé à la demande) |
| @fastify/websocket | 11 | Canal du terminal web entre le navigateur et le panneau |
| ACME v2 (RFC 8555), client maison | — | Certificats Let's Encrypt validés par DNS-01 dans les zones gérées par le panneau, renouvelés 30 jours avant l'expiration (`lib/acme.ts`, sans dépendance) |
| node:crypto (X.509) | intégré | Clé ECDSA P-256, demande de certificat PKCS#10 et lecture des certificats d'origine (`lib/x509.ts`, sans dépendance) |
| node:tls, fetch | intégrés | Diagnostic HTTPS (certificat, HTTP/2 par ALPN, annonce HTTP/3), sondes de disponibilité |
| node:os, node:fs | intégrés | Mesures du serveur (processeur, charge, mémoire, disque) |

## 3. Interface (`apps/web`)

| Bibliothèque | Version | Rôle |
|---|---|---|
| React | 19 | Interface |
| react-router | 8 | Navigation, pages chargées à la demande |
| TanStack Query | 5 | Données, cache, mises à jour sans rechargement |
| Tailwind CSS | 4 | Styles |
| lucide-react | 1 | Icônes |
| @fontsource-variable/inter | 5 | Police Inter, servie localement (aucun appel externe) |
| Vite | 8 | Build et serveur de développement |
| SVG natif | — | Graphiques du monitoring (aucune bibliothèque de graphiques) |
| xterm.js (@xterm/xterm, @xterm/addon-fit) | 6 | Terminal web (chargé seulement à l'ouverture du terminal) |

## 4. Données

| Technologie | Version | Rôle |
|---|---|---|
| PostgreSQL | 17 (image `postgres:17-alpine`) | Base du panneau, réglée pour la légèreté (192 Mo au plus) |
| PowerDNS Authoritative | 4.9 (image `powerdns/pdns-auth-49`, [P-1]) | DNS faisant autorité sur le serveur, option `--with-dns` ; piloté par son API HTTP |
| API Cloudflare | v4 | DNS, réglages de sécurité des zones et certificats d'origine (Origin CA, mode « Full (strict) »), avec le jeton de chaque client |
| MariaDB | 11.4 (image `mariadb:11.4`) | Bases des sites (une base et un utilisateur par environnement), 512 Mo au plus, désactivable (`--no-mariadb`) |
| Vues SQL + rôle en lecture seule | — | Annuaire des boîtes mail lu par Stalwart (`deploy/mail-directory.sql`) |

## 5. Infrastructure et déploiement

| Technologie | Statut | Rôle |
|---|---|---|
| Docker, Docker Compose v2 | en place | Panneau et base dans un projet Compose séparé (`navirack`), à côté de Coolify |
| Coolify | en place (API P-1) | Moteur : construction, déploiement, démarrage/arrêt des sites |
| Traefik v3 (proxy de Coolify) | P-1 | HTTPS, Let's Encrypt, HTTP/2, règles web par labels (redirections, HSTS, listes d'IP, mot de passe, noindex) |
| GitHub Actions | en place | Intégration continue (`ci.yml`), blocage des montées majeures (`dependabot-majors.yml`) |
| Dependabot | en place | Mises à jour de sécurité ; correctifs et mineures groupés chaque semaine ; majeures bloquées |
| Debian, Ubuntu | cible principale | Système hôte (installeur testé) |
| RHEL, Rocky, Alma, CentOS Stream, Fedora | P-1 | Détectés, pris en charge via Docker |
| unattended-upgrades / dnf-automatic | P-1 | Mises à jour de sécurité du système (option `--security-updates`) |

## 6. Technologies des sites hébergés (packs `packs/`)

| Pack | Versions | Serveur web |
|---|---|---|
| PHP | 8.2 → 8.6 (3 branches suivies) | OpenLiteSpeed + LSPHP (`litespeedtech/openlitespeed`), Nginx + PHP-FPM (`php:<v>-fpm-bookworm`), Apache + mod_php (`php:<v>-apache-bookworm`) |
| Node.js | 22, 24, 26 (LTS) | Application Node (`node:<v>-slim`) |
| Python | 3.11, 3.12, 3.13 | Gunicorn (WSGI : Django, Flask) ou Uvicorn (ASGI : FastAPI), image `python:<v>-slim`, environnement virtuel, mode Git |
| Go | 1.23 (fin de vie), 1.24, 1.25 | Construction `golang:<v>-alpine`, exécution `alpine:3.22` (binaire seul), mode Git |
| Java | 17, 21, 25 (LTS) | Eclipse Temurin : construction `eclipse-temurin:<v>-jdk` (Maven `maven:3.9` ou Gradle `gradle:9` si le dépôt n'a pas de wrapper), exécution `eclipse-temurin:<v>-jre` ; variantes Spring Boot et jar générique, mode Git |
| Statique | — | Nginx (`nginx:<v>-alpine`) |
| Extensions PHP | — | `mlocati/php-extension-installer`, seules les extensions cochées par le site sont compilées dans son image |
| Outils à la carte | — | Choisis par site (`build.tools`, `tools:` de chaque pack.yaml) : paquets apt/apk ou binaires copiés d'images officielles (`composer:2`, `node:24-bookworm-slim`, `wordpress:cli`) ; paquets système libres pour les développeurs (`build.system_packages`, noms validés) |
| Catalogue des versions | en place | endoflife.date (cycle de vie, fins de support) |

## 7. Services intégrés (pilotes remplaçables)

| Service | Statut | Rôle |
|---|---|---|
| restic | en place (agent, testé avec restic 0.18 réel) | Sauvegardes chiffrées et dédupliquées ; dépôts locaux ou S3 |
| Stockages S3 : Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO | P-1 | Destinations de sauvegarde |
| WP-CLI | P-1 | Inventaire WordPress, mises à jour, maintenance, installation en un clic |
| Wordfence Intelligence (flux de vulnérabilités) | en place | Failles WordPress, priorités P0–P3 |
| ClamAV, maldet | P-1 | Antimalware et quarantaine |
| CrowdSec | P-1 | Prévention d'intrusion (logs Traefik et SSH), blocages visibles dans Sécurité |
| SFTPGo | P-1 | SFTP et gestionnaire de fichiers, authentification par le panneau |
| ContainerSSH | P-1 | SSH par environnement, authentification par le panneau |
| Stalwart Mail Server | P-1 | Boîtes mail complètes (IMAP, SMTP, Sieve), DKIM, quotas |
| Postfix ou Stalwart (passerelle SMTP) | P-1 | Envoi des e-mails des sites avec quotas |
| Sablier | P-1 | Mise en veille et réveil des sites à la demande |
| journald / auth.log / secure | P-1 | Événements SSH de l'hôte |
| zstd (niveau 19) | P-1 | Archives quotidiennes compressées des journaux |
| API Claude (Anthropic) | en place (optionnel, `ANTHROPIC_API_KEY`) | « Expliquer cette erreur », avec masquage des secrets et confirmation humaine |

## 8. Tests et qualité

| Outil | Rôle |
|---|---|
| Vitest 5 | Tests d'intégration de l'API (PGlite en mémoire) |
| Playwright + Chrome | Parcours navigateur, exploration de toutes les pages (ordinateur et téléphone), captures |
| Docker simulé + PostgreSQL 16 réel | Test de l'installeur, de la désinstallation, de la reprise et de la reconstruction d'un serveur perdu |
| tsc (`--noEmit`) | Vérification des types |

## 9. Activer les mises à jour de sécurité Dependabot (une fois par dépôt)

Le fichier `.github/dependabot.yml` règle les mises à jour de version. Les **alertes** et les **mises à jour de sécurité** s'activent sur le dépôt lui-même. Il faut être administrateur du dépôt, et les alertes doivent être actives avant les mises à jour de sécurité :

```sh
gh api -X PUT repos/<propriétaire>/navirack-server/vulnerability-alerts
gh api -X PUT repos/<propriétaire>/navirack-server/automated-security-fixes
```

Ensuite, rendez obligatoire la vérification « Block major updates » sur la branche `main`. Une montée majeure proposée par Dependabot ne peut alors être fusionnée qu'à la main, après les tests complets : `npm test`, `e2e/run-all.sh` et `e2e/install/test-install.sh`.
