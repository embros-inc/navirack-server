#!/bin/sh
# Installs the shared hosting manager (Navirack) on any Linux server with Docker, alone or next to Coolify.
#   curl -fsSL <url>/install.sh | sudo sh
#   sudo sh install.sh --domain panel.exemple.ci [--port 8090] [--version 1.0.0] [--admin-email moi@exemple.ci]
#                      [--acme-email moi@exemple.ci]   (Let's Encrypt for the Navirack proxy; defaults to the administrator's e-mail)
#                      [--cloudflare-token <token>]   (panel certificate by DNS through Cloudflare: works behind the orange proxy, SSL Full (strict); token: Zone > DNS > Edit + Zone > Zone > Read; or NAVIRACK_CLOUDFLARE_TOKEN)
#                      [--panel-cert <cert.pem> --panel-key <key.pem>]   (the panel's own certificate, e.g. a Cloudflare Origin CA certificate made by hand: Full (strict) without a token; later: navirack panel-cert)
#                      [--no-proxy]   (no Navirack proxy on 80/443: sites are not published by Navirack)
#                      [--no-builder] (builds with Docker's builder, without the low-priority builder)
#                      [--engine coolify --coolify-url http://ip:8000 --coolify-token <Coolify API token>]   (optional Coolify connector;
#                       default is the native engine: Navirack drives Docker itself, without Coolify)
#                      [--with-mail --mail-hostname mail.exemple.ci]   (full mail server, Stalwart)
#                      [--with-webmail]   (SnappyMail webmail on webmail.<mail-hostname>, with --with-mail)
#                      [--image <registry/image>] [--no-build]   (default, from a clone of the repository: image built on the server)
#                      [--no-mariadb] (no shared MariaDB database for sites)  [--with-antivirus] (ClamAV on the host)
#                      [--with-dns --nameservers ns1.exemple.ci,ns2.exemple.ci [--dns-ip <public IP>]]   (authoritative DNS on this server)
#                      [--security-updates]
#                      [--smtp-url smtp://login:key@smtp-relay.brevo.com:587 [--mail-from "Navirack <no-reply@exemple.ci>"]]   (SMTP relay for the panel's and the sites' e-mail; or NAVIRACK_SMTP_URL; later: Settings > E-mail)
#                      [--pro <navirack-pro-x.y.z.tar.gz|directory> [--licence <file>]]   (licensed hosting providers module: resellers,
#                       white label, WHMCS provisioning; optional, the panel works without it)
#   Secondary server (agent only, joined to the panel): NAVIRACK_JOIN_TOKEN='nvk_srv_…' sh install.sh --join https://panel.exemple.ci [--panel-key <key>] [--no-mariadb] [--no-proxy] [--acme-email …]
#   (automatic security updates of the system: Debian/Ubuntu, Red Hat)
# Existing data (uninstalled with keep) is reused as is.
set -eu

NAVIRACK_HOME=${NAVIRACK_HOME:-/opt/navirack}
NAVIRACK_BIN=${NAVIRACK_BIN:-/usr/local/bin/navirack}
# Data: /var/lib/navirack, except where an installation made before the rename to Navirack left its data in
# /var/lib/gsm (uninstalled with keep, or a reinstall): that folder is reused where it is, never moved.
if [ -n "${NAVIRACK_DATA:-}" ]; then :
elif [ ! -e /var/lib/navirack/install.json ] && [ -e /var/lib/gsm/install.json ]; then NAVIRACK_DATA=/var/lib/gsm
else NAVIRACK_DATA=/var/lib/navirack; fi
# Names used before the rename to Navirack, only to recognise an earlier installation and clear what it left.
LEGACY_HOME=${NAVIRACK_LEGACY_HOME:-/opt/gsm}
LEGACY_BIN=$(dirname "$NAVIRACK_BIN")/gsm
# Host agent: binary and systemd service (gsm-agent before the rename, replaced by navirack-agent here).
NAVIRACK_AGENT_BIN=${NAVIRACK_AGENT_BIN:-/usr/local/bin/navirack-agent}
SYSTEMD_DIR=${NAVIRACK_SYSTEMD_DIR:-/etc/systemd/system}
AGENT_UNIT=navirack-agent LEGACY_AGENT_UNIT=gsm-agent
LEGACY_AGENT_BIN=$(dirname "$NAVIRACK_AGENT_BIN")/gsm-agent
NAVIRACK_IMAGE=${NAVIRACK_IMAGE:-ghcr.io/embros-inc/navirack-server}      # [to be defined] image published by the repository's CI
NAVIRACK_SOURCE=${NAVIRACK_SOURCE:-https://raw.githubusercontent.com/embros-inc/navirack-server/main/deploy}  # [to be defined]
VERSION=${NAVIRACK_VERSION:-latest}
PORT=8090 BIND=0.0.0.0 DOMAIN= ADMIN_EMAIL= ASSUME_YES=0 INSTALL_DOCKER=0 COOLIFY_URL=${COOLIFY_URL:-} COOLIFY_TOKEN=${COOLIFY_TOKEN:-} WITH_MAIL=0 WITH_WEBMAIL=0 MAIL_HOSTNAME=${MAIL_HOSTNAME:-} WITH_MARIADB=1 WITH_AV=0 WITH_DNS=0 NAMESERVERS= DNS_IP= JOIN_URL= PANEL_KEY=
ENGINE= WITH_PROXY=1 WITH_BUILDER=1 ACME_EMAIL=
CF_TOKEN=${NAVIRACK_CLOUDFLARE_TOKEN:-}
PANEL_CERT=
PANEL_KEY=
PRO_SRC= LICENCE_FILE=
# Outgoing SMTP relay (Brevo, Mailgun, SES…): the panel's mail and the sites' mail (through the mail gateway).
SMTP_URL=${NAVIRACK_SMTP_URL:-} MAIL_FROM=${NAVIRACK_MAIL_FROM:-}
# The module's folder of an installation made before the rename (/opt/gsm-pro) moves to /opt/navirack-pro.
NAVIRACK_PRO_HOST_DIR=${NAVIRACK_PRO_HOST_DIR:-/opt/navirack-pro}
if [ "$NAVIRACK_PRO_HOST_DIR" = /opt/navirack-pro ] && [ -f /opt/gsm-pro/package.json ] && [ ! -e /opt/navirack-pro ]; then mv /opt/gsm-pro /opt/navirack-pro 2>/dev/null || NAVIRACK_PRO_HOST_DIR=/opt/gsm-pro; fi
EDGE_NET=navirack-edge                                  # network shared by the proxy and the sites (never the panel's own "navirack" network)
PROXY_IMAGE=${NAVIRACK_PROXY_IMAGE:-traefik:v3}        # [P-1] pin a tested v3 minor on a real server

say()  { printf '%s\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31mErreur : %s\033[0m\n' "$*" >&2; exit 1; }
ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }

# ---- progress: numbered steps with elapsed time; long commands write to a log and report every 30 s.
# Long commands never read the terminal (stdin is /dev/null): on Ubuntu 26.04, sudo-rs can suspend a program
# that touches the terminal under "curl … | sudo bash" (Launchpad bug 2150073), which looked like a hang.
NAVIRACK_LOG=${NAVIRACK_LOG:-/var/log/navirack.log}
{ : >> "$NAVIRACK_LOG"; } 2>/dev/null || NAVIRACK_LOG=/tmp/navirack.log
STEP_N=0; RUN_START=$(date +%s)
fmt_dur() { if [ "$1" -ge 60 ]; then printf '%d min %02d s' $(($1 / 60)) $(($1 % 60)); else printf '%d s' "$1"; fi; }
step() { STEP_N=$((STEP_N + 1)); printf '\n\033[1m[%d] %s\033[0m  (%s écoulées)\n' "$STEP_N" "$*" "$(fmt_dur $(( $(date +%s) - RUN_START )))"; printf '\n### %s [%d] %s\n' "$(date '+%F %T')" "$STEP_N" "$*" >> "$NAVIRACK_LOG" 2>/dev/null || true; }
long_run() { # long_run "what" command…: output to the log, a line every 30 s, the end of the log on failure
  lr_what=$1; shift; lr_start=$(date +%s); lr_next=30
  printf '%s $ %s\n' "$(date '+%T')" "$*" >> "$NAVIRACK_LOG" 2>/dev/null || true
  "$@" </dev/null >> "$NAVIRACK_LOG" 2>&1 &
  lr_pid=$!
  while kill -0 "$lr_pid" 2>/dev/null; do
    sleep 1; lr_e=$(( $(date +%s) - lr_start ))
    if [ "$lr_e" -ge "$lr_next" ]; then lr_next=$((lr_next + 30)); say "    … $lr_what : en cours depuis $(fmt_dur "$lr_e") (détail en direct : tail -f $NAVIRACK_LOG)"; fi
  done
  wait "$lr_pid"; lr_rc=$?
  if [ "$lr_rc" = 0 ]; then say "    $lr_what : fait en $(fmt_dur $(( $(date +%s) - lr_start )))."
  else warn "    $lr_what : échec (code $lr_rc). Fin du journal ($NAVIRACK_LOG) :"; tail -n 25 "$NAVIRACK_LOG" | sed 's/^/      /' >&2; fi
  return "$lr_rc"
}
rand() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "${1:-40}"; }
has_systemd() { command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; }
# The agent service of an installation made before the rename (gsm-agent) gives way to navirack-agent.
retire_legacy_agent() {
  [ -f "$SYSTEMD_DIR/$LEGACY_AGENT_UNIT.service" ] || return 0
  has_systemd && systemctl disable --now "$LEGACY_AGENT_UNIT" >/dev/null 2>&1 || true
  rm -f "$SYSTEMD_DIR/$LEGACY_AGENT_UNIT.service"
  ok "Ancien service $LEGACY_AGENT_UNIT remplacé par $AGENT_UNIT."
}
remove_legacy_agent_bin() {
  [ "$LEGACY_AGENT_BIN" != "$NAVIRACK_AGENT_BIN" ] || return 0
  if [ -L "$LEGACY_AGENT_BIN" ] || [ -f "$LEGACY_AGENT_BIN" ]; then rm -f "$LEGACY_AGENT_BIN"; fi
  return 0
}

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN=$2; shift ;;
    --port) PORT=$2; shift ;;
    --bind) BIND=$2; shift ;;
    --version) VERSION=$2; shift ;;
    --data-dir) NAVIRACK_DATA=$2; shift ;;
    --admin-email) ADMIN_EMAIL=$2; shift ;;
    --image) NAVIRACK_IMAGE=$2; IMAGE_SET=1; shift ;;
    --no-build) NO_BUILD=1 ;;
    --coolify-url) COOLIFY_URL=$2; shift ;;
    --coolify-token) COOLIFY_TOKEN=$2; shift ;;
    --engine) ENGINE=$2; shift ;;
    --acme-email) ACME_EMAIL=$2; shift ;;
    --cloudflare-token) CF_TOKEN=$2; shift ;;
    --panel-cert) PANEL_CERT=$2; shift ;;
    --panel-key) PANEL_KEY=$2; shift ;;
    --no-proxy) WITH_PROXY=0 ;;
    --no-builder) WITH_BUILDER=0 ;;
    --with-mail) WITH_MAIL=1 ;;
    --with-webmail) WITH_WEBMAIL=1 ;;
    --no-mariadb) WITH_MARIADB=0 ;;
    --with-antivirus) WITH_AV=1 ;;
    --with-dns) WITH_DNS=1 ;;
    --join) JOIN_URL=$2; shift ;;
    --panel-key) PANEL_KEY=$2; shift ;;
    --nameservers) NAMESERVERS=$2; shift ;;
    --dns-ip) DNS_IP=$2; shift ;;
    --mail-hostname) MAIL_HOSTNAME=$2; shift ;;
    --install-docker) INSTALL_DOCKER=1 ;;
    --security-updates) SECURITY_UPDATES=1 ;;
    --pro) PRO_SRC=$2; shift ;;
    --licence) LICENCE_FILE=$2; shift ;;
    --smtp-url) SMTP_URL=$2; shift ;;
    --mail-from) MAIL_FROM=$2; shift ;;
    --yes) ASSUME_YES=1 ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    *) die "option inconnue : $1" ;;
  esac
  shift
done

case "${ENGINE:-native}" in
  native) ;;
  coolify) [ -n "$COOLIFY_URL" ] && [ -n "$COOLIFY_TOKEN" ] || die "--engine coolify demande --coolify-url et --coolify-token" ;;
  *) die "--engine attend native ou coolify" ;;
esac
if [ -z "$ENGINE" ] && [ -n "$COOLIFY_URL" ] && [ -n "$COOLIFY_TOKEN" ]; then
  warn "Identifiants Coolify enregistrés comme connecteur ; moteur natif retenu. Pour déployer les sites par Coolify : --engine coolify."
fi
ENGINE=${ENGINE:-native}
check_smtp() {
  [ -z "$SMTP_URL" ] || printf '%s' "$SMTP_URL" | grep -Eq '^smtps?://[^[:space:]/?#]+(:[0-9]+)?/?(\?[^[:space:]]*)?$' \
    || die "--smtp-url attend smtp://identifiant:clé@serveur:587 ou smtps://identifiant:clé@serveur:465 (dans la clé, remplacez / par %2F et + par %2B ; ou réglez le relais plus tard dans le panneau)"
  [ -z "$MAIL_FROM" ] || printf '%s' "$MAIL_FROM" | grep -Eq '^[^[:cntrl:]]*@[^[:cntrl:]@]+$' || die "--mail-from attend une adresse, par ex. \"Navirack <no-reply@exemple.ci>\""
}
check_smtp

# ------------------------------------------------------------------ source: cloned repository → image built here
SRC_DIR=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd || echo /nonexistent)
BUILD=0
if [ "${IMAGE_SET:-0}" != 1 ] && [ "${NO_BUILD:-0}" != 1 ] && [ -f "$SRC_DIR/Dockerfile" ] && [ -f "$SRC_DIR/apps/api/package.json" ]; then
  BUILD=1
  NAVIRACK_IMAGE=navirack-local
  if [ "$VERSION" = latest ]; then
    # On a release tag (vX.Y.Z, production) the version is its number, else src-<commit>.
    VERSION=$(git -C "$SRC_DIR" tag --points-at HEAD 2>/dev/null | grep -E '^v?[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1)
    VERSION=${VERSION#v}
    [ -n "$VERSION" ] || VERSION="src-$(git -C "$SRC_DIR" rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M)"
  fi
fi

# Nothing below reads the terminal when the script comes through a pipe (curl … | bash): see long_run.
[ -t 0 ] || exec </dev/null

# ------------------------------------------------------------------ system
step "Vérification du système"
ETC=${NAVIRACK_ETC:-/etc}
OS_ID=$( (. "$ETC/os-release" 2>/dev/null && echo "${ID:-inconnu}") || echo inconnu)
OS_LIKE=$( (. "$ETC/os-release" 2>/dev/null && echo "${ID_LIKE:-}") || true)
case "$OS_ID $OS_LIKE" in
  debian*|ubuntu*|*" debian"*) OS_FAMILY=debian ;;
  rhel*|centos*|rocky*|almalinux*|fedora*|*rhel*|*fedora*) OS_FAMILY=rhel ;;
  *) OS_FAMILY=other ;;
esac
case "$OS_FAMILY" in
  debian) ok "Système : $OS_ID (famille Debian, cible principale)." ;;
  rhel) ok "Système : $OS_ID (famille Red Hat : pris en charge via Docker, moins éprouvé que Debian/Ubuntu)." ;;
  *) printf 'Attention : système %s non testé. Debian ou Ubuntu sont recommandés.\n' "$OS_ID" ;;
esac

# apt-get without any question and without reading the terminal. On a new server, Ubuntu's own daily update often
# holds the dpkg lock for a few minutes: wait for it (up to 10 minutes) instead of failing or looking stuck.
apt_get() {
  DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -o DPkg::Lock::Timeout=600 "$@" </dev/null
}

# Automatic security updates of the host (opt-in): unattended-upgrades on Debian/Ubuntu, dnf-automatic on Red Hat.
enable_security_updates() {
  case "$OS_FAMILY" in
    debian)
      apt_get install -y unattended-upgrades >/dev/null || die "installation de unattended-upgrades impossible"
      mkdir -p "$ETC/apt/apt.conf.d"
      printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > "$ETC/apt/apt.conf.d/20auto-upgrades"
      ok "Mises à jour de sécurité automatiques activées (unattended-upgrades)." ;;
    rhel)
      dnf install -y dnf-automatic >/dev/null || die "installation de dnf-automatic impossible"
      sed -i 's/^upgrade_type *=.*/upgrade_type = security/; s/^apply_updates *=.*/apply_updates = yes/' "$ETC/dnf/automatic.conf"
      systemctl enable --now dnf-automatic.timer >/dev/null || die "activation de dnf-automatic.timer impossible"
      ok "Mises à jour de sécurité automatiques activées (dnf-automatic)." ;;
    *) printf 'Attention : mises à jour automatiques non gérées sur %s, à configurer à la main.\n' "$OS_ID" ;;
  esac
}

# ------------------------------------------------------------------ prerequisites
[ "$(id -u)" = 0 ] || [ "${NAVIRACK_TEST:-0}" = 1 ] || die "lancez l'installation en root (sudo)."
if ! command -v docker >/dev/null 2>&1; then
  [ "$INSTALL_DOCKER" = 1 ] || die "Docker est requis. Relancez avec --install-docker pour l'installer (script officiel get.docker.com)."
  step "Installation de Docker (script officiel get.docker.com, 1 à 3 min)"
  long_run "Installation de Docker" sh -c 'curl -fsSL https://get.docker.com | sh' || die "installation de Docker impossible (journal ci-dessus)."
fi
docker info >/dev/null 2>&1 || die "Docker est installé mais ne répond pas (service arrêté ?)."
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 est requis (paquet docker-compose-plugin)."
command -v curl >/dev/null 2>&1 || die "curl est requis."

[ "${SECURITY_UPDATES:-0}" = 1 ] && enable_security_updates

# Host tools used by the agent: restic (backups), zstd (log archives), git (sources of the native engine), ClamAV on request.
install_host_tools() {
  want="restic zstd git"; [ "$WITH_AV" = 1 ] && want="$want clamav"
  missing=; for t in $want; do b=$t; [ "$t" = clamav ] && b=clamscan; command -v "$b" >/dev/null 2>&1 || missing="$missing $t"; done
  [ -z "$missing" ] && return 0
  case "$OS_FAMILY" in
    debian)
      step "Outils du serveur :$missing (apt ; attend la fin des mises à jour automatiques d'Ubuntu si elles tournent)"
      { long_run "Liste des paquets" apt_get update -q || true; long_run "Installation de$missing" apt_get install -y $missing; } || warn "Installation de$missing impossible : les sauvegardes, archives et déploiements Git en dépendent." ;;
    rhel) dnf install -y $missing >/dev/null 2>&1 || warn "Installation de$missing impossible (activez EPEL pour restic)." ;;
    *) warn "Installez à la main :$missing" ;;
  esac
  for t in $missing; do b=$t; [ "$t" = clamav ] && b=clamscan; command -v "$b" >/dev/null 2>&1 && ok "Outil installé : $t"; done
  [ "$WITH_AV" = 1 ] && command -v freshclam >/dev/null 2>&1 && (freshclam >/dev/null 2>&1 &)
  return 0
}
install_host_tools

# Listening sockets read from /proc (no dependency on ss or netstat): state 0A = LISTEN, port in hex.
# NAVIRACK_TEST_BUSY_PORTS simulates busy ports in the install tests only.
port_busy() {
  [ "${NAVIRACK_TEST:-0}" = 1 ] && case " ${NAVIRACK_TEST_BUSY_PORTS:-} " in *" $1 "*) return 0 ;; esac
  hex=$(printf '%04X' "$1"); cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v p=":$hex" '$4 == "0A" && substr($2, length($2) - 4) == p { f = 1 } END { exit !f }'
}

# ------------------------------------------------------------------ native engine: sites network, Navirack proxy, builder
# Proxy choice, per server (recorded in install.json and agent.env):
#   navirack: 80/443 free → Navirack's own Traefik (navirack-proxy, Let's Encrypt HTTP-01) routes the navirack.managed=true containers;
#   coolify : Coolify's proxy already owns 80/443 → navirack-proxy is not started, the sites also join the "coolify"
#             network and Coolify's Traefik routes them by their labels (interconnection, nothing changed in Coolify);
#   none    : --no-proxy, or 80/443 held by another program → the sites run but are not published by Navirack.
coolify_proxy_running() { docker ps --format '{{.Names}}' 2>/dev/null | grep -qx coolify-proxy; }
# Created but stopped (server just restarted, proxy being updated): 80/443 look free, they are still Coolify's.
coolify_proxy_stopped() { ! coolify_proxy_running && docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx coolify-proxy; }
# The sites are routed by Traefik labels, which Coolify's other proxy (Caddy) does not read.
check_coolify_proxy_kind() {
  case "$(docker inspect -f '{{.Config.Image}}' coolify-proxy 2>/dev/null)" in
    *caddy*) die "le proxy de Coolify est Caddy : Navirack ne sait publier ses sites que par Traefik. Dans Coolify, page Servers > Proxy, passez à Traefik (ou relancez avec --no-proxy et publiez les sites vous-même). Le panneau n'a pas été installé." ;;
  esac
}
own_proxy_exists() { docker ps -a --filter label=navirack.role=proxy --format '{{.Names}}' 2>/dev/null | grep -qx navirack-proxy; }
# The proxy of a server set up before the rename to Navirack: the agent moves it (and its sites) to the current names
# without requesting the certificates again, so its files are left as they are here.
legacy_proxy_exists() { [ "$(docker inspect -f '{{index .Config.Labels "gsm.role"}}' gsm-proxy 2>/dev/null)" = proxy ]; }
decide_proxy() {
  PROXY_MODE=navirack
  if [ "$WITH_PROXY" = 0 ]; then PROXY_MODE=none; return 0; fi
  if ! own_proxy_exists && coolify_proxy_stopped; then
    check_coolify_proxy_kind; PROXY_MODE=coolify
    warn "Le proxy de Coolify est arrêté : les ports 80/443 lui sont laissés. Démarrez-le (Coolify > Servers > Proxy) pour publier le panneau et les sites."
    return 0
  fi
  if port_busy 80 || port_busy 443; then
    if own_proxy_exists; then PROXY_MODE=navirack                    # our own proxy (reinstallation)
    elif coolify_proxy_running; then check_coolify_proxy_kind; PROXY_MODE=coolify
      ok "Ports 80/443 tenus par le proxy de Coolify : interconnexion (les sites passent par son Traefik, Coolify n'est pas modifié)."
    else PROXY_MODE=none
      warn "Ports 80/443 déjà utilisés par un autre programme : proxy Navirack non démarré. Les sites tourneront sans être publiés ;"
      warn "libérez ces ports puis lancez « navirack proxy start »."
    fi
  fi
  return 0
}
ensure_edge_network() {
  docker network inspect "$EDGE_NET" >/dev/null 2>&1 || docker network create --label navirack.managed=true "$EDGE_NET" >/dev/null || die "création du réseau Docker $EDGE_NET impossible"
}
# Panel certificate through Cloudflare (--cloudflare-token): Let's Encrypt DNS-01, so the panel's name can stay
# behind Cloudflare's orange proxy with SSL "Full (strict)" (HTTP-01 does not get through that proxy). The token
# (Zone > DNS > Edit, Zone > Zone > Read) is kept in $NAVIRACK_DATA/proxy/cloudflare.env (600), read by navirack-proxy only;
# a reinstall over the same data keeps using it. The sites keep their own resolver (navirackle, or Origin CA from the panel).
CF_ENV=$NAVIRACK_DATA/proxy/cloudflare.env
save_cloudflare_token() {
  [ -n "$CF_TOKEN" ] || return 0
  case "$CF_TOKEN" in *[!A-Za-z0-9_-]*) die "--cloudflare-token : jeton invalide (lettres, chiffres, - et _ seulement)" ;; esac
  v=$(curl -sS --max-time 15 -H "Authorization: Bearer $CF_TOKEN" https://api.cloudflare.com/client/v4/user/tokens/verify 2>/dev/null) || v=
  case "$v" in
    *'"success":true'*) ok "Jeton Cloudflare valide." ;;
    *'"success":false'*) die "jeton Cloudflare refusé par Cloudflare : vérifiez-le (droits Zone > DNS > Edit et Zone > Zone > Read sur la zone du panneau)." ;;
    *) warn "Jeton Cloudflare non vérifié (api.cloudflare.com injoignable) : il est enregistré tel quel." ;;
  esac
  mkdir -p "$NAVIRACK_DATA/proxy"; umask 077
  printf 'CF_DNS_API_TOKEN=%s\n' "$CF_TOKEN" > "$CF_ENV"; chmod 600 "$CF_ENV"; umask 022
}
cloudflare_resolver() {
  [ -f "$CF_ENV" ] || return 0
  printf '  navirackcf:\n    acme:\n      email: "%s"\n      storage: /acme/acme-cloudflare.json\n      dnsChallenge:\n        provider: cloudflare\n        resolvers:\n          - "1.1.1.1:53"\n          - "1.0.0.1:53"\n' "$ACME_EMAIL"
}
panel_resolver() { if [ -f "$PANEL_CERT_YML" ]; then echo manual; elif [ -f "$CF_ENV" ]; then echo navirackcf; else echo navirackle; fi; }
# TLS of the panel's route: its own certificate when one was given (served from Traefik's store), else a resolver.
panel_tls() { if [ "$(panel_resolver)" = manual ]; then printf '      tls: {}'; else printf '      tls:\n        certResolver: %s' "$(panel_resolver)"; fi; }

# The panel's own certificate, given by hand (--panel-cert/--panel-key, or "navirack panel-cert" later): a Cloudflare
# Origin CA certificate made in the Cloudflare dashboard, or any certificate bought elsewhere. Full (strict) without
# any token. Checked (key, validity, domain) with openssl when present, then written in Traefik's TLS store
# ($NAVIRACK_DATA/proxy/dynamic/navirack-panel-cert.yml, 600, PEM inline): it wins over Let's Encrypt for the panel's name.
PANEL_CERT_YML=$NAVIRACK_DATA/proxy/dynamic/navirack-panel-cert.yml
# Route files kept from an installation made before the rename (gsm-*.yml): the panel's own certificate is kept under
# its new name, the routes are written again below under theirs (two files for one host would conflict).
if [ -f "$NAVIRACK_DATA/proxy/dynamic/gsm-panel-cert.yml" ] && [ ! -f "$PANEL_CERT_YML" ]; then
  sed 's/gsm-panel/navirack-panel/g' "$NAVIRACK_DATA/proxy/dynamic/gsm-panel-cert.yml" > "$PANEL_CERT_YML" && chmod 600 "$PANEL_CERT_YML"
fi
rm -f "$NAVIRACK_DATA/proxy/dynamic/gsm-panel-cert.yml" "$NAVIRACK_DATA/proxy/dynamic/gsm-panel.yml" "$NAVIRACK_DATA/proxy/dynamic/gsm-webmail.yml"
rm -f "$NAVIRACK_DATA/proxy/dynamic/navirack-panel-former.yml"   # former addresses of an uninstalled panel (navirack domain)
pem_json() { awk 'BEGIN{ORS=""} {sub(/\r$/,""); if ($0 != "") print $0 "\\n"}' "$1"; }
save_panel_cert() {
  [ -n "$PANEL_CERT$PANEL_KEY" ] || return 0
  [ -n "$PANEL_CERT" ] && [ -n "$PANEL_KEY" ] || die "--panel-cert et --panel-key vont ensemble (certificat et clé privée, format PEM)."
  [ -r "$PANEL_CERT" ] || die "--panel-cert : fichier illisible : $PANEL_CERT"
  [ -r "$PANEL_KEY" ] || die "--panel-key : fichier illisible : $PANEL_KEY"
  grep -q -- '-----BEGIN CERTIFICATE-----' "$PANEL_CERT" || die "--panel-cert : ce n'est pas un certificat PEM (-----BEGIN CERTIFICATE-----)."
  grep -q -- '-----BEGIN [A-Z ]*PRIVATE KEY-----' "$PANEL_KEY" || die "--panel-key : ce n'est pas une clé privée PEM (-----BEGIN PRIVATE KEY-----)."
  if command -v openssl >/dev/null 2>&1; then
    a=$(openssl x509 -in "$PANEL_CERT" -noout -pubkey 2>/dev/null | openssl sha256 2>/dev/null) || a=
    b=$(openssl pkey -in "$PANEL_KEY" -pubout 2>/dev/null | openssl sha256 2>/dev/null) || b=
    [ -n "$a" ] && [ "$a" = "$b" ] || die "la clé privée ne correspond pas au certificat (ou un des fichiers est illisible)."
    openssl x509 -in "$PANEL_CERT" -noout -checkend 0 >/dev/null 2>&1 || die "--panel-cert : certificat expiré."
    if [ -n "$DOMAIN" ] && ! openssl x509 -in "$PANEL_CERT" -noout -checkhost "$DOMAIN" 2>/dev/null | grep -q 'does match'; then
      die "--panel-cert : le certificat ne couvre pas $DOMAIN."
    fi
    ok "Certificat du panneau valide jusqu'au $(openssl x509 -in "$PANEL_CERT" -noout -enddate | cut -d= -f2)."
  else warn "openssl absent : certificat du panneau enregistré sans vérification."; fi
  mkdir -p "$NAVIRACK_DATA/proxy/dynamic"; umask 077
  { echo "# Managed by Navirack (install.sh, navirack panel-cert): the panel's own certificate."
    echo "tls:"; echo "  certificates:"
    printf '    - "certFile": "%s"\n      "keyFile": "%s"\n' "$(pem_json "$PANEL_CERT")" "$(pem_json "$PANEL_KEY")"; } > "$PANEL_CERT_YML.tmp"
  chmod 600 "$PANEL_CERT_YML.tmp"; mv "$PANEL_CERT_YML.tmp" "$PANEL_CERT_YML"; umask 022
}

# Static configuration of navirack-proxy: docker provider limited to navirack.managed=true containers on the sites' network,
# file provider for the shared middlewares (navirack-waf@file, written by "navirack waf-setup") and the panel's route.
write_proxy_config() {
  mkdir -p "$NAVIRACK_DATA/proxy/dynamic" "$NAVIRACK_DATA/proxy/acme" "$NAVIRACK_DATA/proxy/plugins"
  chmod 700 "$NAVIRACK_DATA/proxy/acme"
  [ -f "$NAVIRACK_DATA/proxy/plugins.yml" ] || : > "$NAVIRACK_DATA/proxy/plugins.yml"
  case "$ACME_EMAIL" in *[!A-Za-z0-9._%+@-]*) die "--acme-email invalide : $ACME_EMAIL" ;; esac
  cat > "$NAVIRACK_DATA/proxy/traefik.yml" <<EOT
# Managed by Navirack (install.sh, navirack proxy). Static configuration of navirack-proxy. [P-1] checked against Traefik v3 documentation only.
# readTimeout covers the whole request, body included: Traefik's 60 s would cut (502) any upload longer than a minute.
entryPoints:
  web:
    address: ":80"
    transport:
      respondingTimeouts:
        readTimeout: 30m
  websecure:
    address: ":443"
    transport:
      respondingTimeouts:
        readTimeout: 30m
providers:
  docker:
    exposedByDefault: false
    network: $EDGE_NET
    constraints: "Label(\`navirack.managed\`,\`true\`)"
  file:
    directory: /etc/traefik/dynamic
    watch: true
certificatesResolvers:
  navirackle:
    acme:
      email: "$ACME_EMAIL"
      storage: /acme/acme.json
      httpChallenge:
        entryPoint: web
$(cloudflare_resolver)
api:
  dashboard: false
ping: {}
log:
  level: WARN
accessLog: {}
$(cat "$NAVIRACK_DATA/proxy/plugins.yml")
EOT
}
# The panel's own address through navirack-proxy (when --domain is given and Navirack's proxy serves this server).
write_panel_route() {
  [ -n "$1" ] || { rm -f "$NAVIRACK_DATA/proxy/dynamic/navirack-panel.yml"; return 0; }
  mkdir -p "$NAVIRACK_DATA/proxy/dynamic"   # first install: written before start_proxy creates the proxy folders
  cat > "$NAVIRACK_DATA/proxy/dynamic/navirack-panel.yml" <<EOT
# Managed by Navirack (install.sh): the panel, reached on the "navirack" network.
http:
  routers:
    navirack-panel:
      rule: "Host(\`$1\`)"
      # Above every site router (the longest rule wins by default): a site can never take this address.
      priority: 1000000
      entryPoints: [websecure]
      service: navirack-panel
$(panel_tls)
    navirack-panel-http:
      rule: "Host(\`$1\`)"
      # Above every site router (the longest rule wins by default): a site can never take this address.
      priority: 1000000
      entryPoints: [web]
      middlewares: [navirack-panel-https]
      service: navirack-panel
  middlewares:
    navirack-panel-https:
      redirectScheme:
        scheme: https
        permanent: true
  services:
    navirack-panel:
      loadBalancer:
        servers:
          - url: "http://panel:3001"
EOT
}
# The webmail's address through navirack-proxy (reached on the "navirack" network, like the panel).
write_webmail_route() {
  if [ "$WITH_WEBMAIL" != 1 ] || [ -z "$MAIL_HOSTNAME" ]; then rm -f "$NAVIRACK_DATA/proxy/dynamic/navirack-webmail.yml"; return 0; fi
  mkdir -p "$NAVIRACK_DATA/proxy/dynamic"
  cat > "$NAVIRACK_DATA/proxy/dynamic/navirack-webmail.yml" <<EOT
# Managed by Navirack (install.sh): the webmail, reached on the "navirack" network.
http:
  routers:
    navirack-webmail:
      rule: "Host(\`webmail.$MAIL_HOSTNAME\`)"
      # Above every site router (the longest rule wins by default): a site can never take this address.
      priority: 1000000
      entryPoints: [websecure]
      service: navirack-webmail
      tls:
        certResolver: navirackle
    navirack-webmail-http:
      rule: "Host(\`webmail.$MAIL_HOSTNAME\`)"
      # Above every site router (the longest rule wins by default): a site can never take this address.
      priority: 1000000
      entryPoints: [web]
      middlewares: [navirack-webmail-https]
      service: navirack-webmail
  middlewares:
    navirack-webmail-https:
      redirectScheme:
        scheme: https
        permanent: true
  services:
    navirack-webmail:
      loadBalancer:
        servers:
          - url: "http://webmail:8888"
EOT
}
# navirack-proxy: read-only root, no capability but binding 80/443, Docker socket read-only (the proxy only, never a site).
# Its limits come from the agent (agent/capacity.go): worked out from this server's memory, or set by its owner in the
# panel. The fixed ones only serve while the agent is not installed yet.
# The exact start command is kept in $NAVIRACK_DATA/proxy/run.sh, reused by "navirack proxy start|restart" and "navirack waf-setup".
start_proxy() {
  write_proxy_config
  cat > "$NAVIRACK_DATA/proxy/run.sh" <<EOR
#!/bin/sh
# Managed by Navirack (install.sh): (re)starts Navirack's reverse proxy. Only a navirack-proxy created by Navirack is ever replaced.
set -eu
LIMITS=\$(NAVIRACK_DATA='$NAVIRACK_DATA' '$NAVIRACK_AGENT_BIN' -proxy-limits 2>/dev/null) || LIMITS='--memory 512m --memory-swap 512m -e GOMEMLIMIT=400MiB --pids-limit 1024'
if docker inspect navirack-proxy >/dev/null 2>&1; then
  [ "\$(docker inspect -f '{{index .Config.Labels "navirack.role"}}' navirack-proxy)" = proxy ] || { echo "navirack-proxy existe sans avoir été créé par Navirack : non touché" >&2; exit 1; }
  docker rm -f navirack-proxy >/dev/null
fi
docker run -d --name navirack-proxy --restart unless-stopped \\
  --label navirack.managed=true --label navirack.role=proxy --label managed-by=navirack \\
  --network "$EDGE_NET" -p 80:80 -p 443:443 \\
  \$LIMITS \\
  --read-only --tmpfs /tmp:size=16m --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges \\
  --log-opt max-size=20m --log-opt max-file=5 \\
  -v /var/run/docker.sock:/var/run/docker.sock:ro \\
  -v "$NAVIRACK_DATA/proxy/traefik.yml:/etc/traefik/traefik.yml:ro" \\
  -v "$NAVIRACK_DATA/proxy/dynamic:/etc/traefik/dynamic:ro" \\
  -v "$NAVIRACK_DATA/proxy/acme:/acme" -v "$NAVIRACK_DATA/proxy/plugins:/plugins-storage" \\
  $( [ -f "$CF_ENV" ] && printf -- '--env-file %s' "$CF_ENV" ) \\
  "$PROXY_IMAGE" >/dev/null
# The panel's route needs the panel's network (main server only).
if docker network inspect navirack >/dev/null 2>&1; then docker network connect navirack navirack-proxy >/dev/null 2>&1 || true; fi
EOR
  chmod 700 "$NAVIRACK_DATA/proxy/run.sh"
  sh "$NAVIRACK_DATA/proxy/run.sh" || die "démarrage du proxy Navirack (navirack-proxy) impossible"
  ok "Proxy Navirack démarré (navirack-proxy, ports 80/443, certificats Let's Encrypt)."
}
# Low-priority builder for the sites' images (rule: a build never slows the hosted sites). [P-1] driver options
# checked against the buildx documentation only; the builder runs BuildKit in its own container.
setup_builder() {
  BUILDER=
  [ "$WITH_BUILDER" = 1 ] || return 0
  docker buildx version >/dev/null 2>&1 || { warn "docker buildx absent : constructions avec le constructeur de Docker (priorité basse du client seulement)."; return 0; }
  if ! docker buildx inspect navirack-builder >/dev/null 2>&1; then
    docker buildx create --name navirack-builder --driver docker-container \
      --driver-opt "cpu-shares=128,memory=2g,memory-swap=2g,default-load=true" >/dev/null 2>&1 \
      || { warn "constructeur navirack-builder non créé : constructions avec le constructeur de Docker."; return 0; }
  fi
  BUILDER=navirack-builder
  docker buildx rm gsm-builder >/dev/null 2>&1 || true   # its former name (a build cache only)
  ok "Constructeur des sites : navirack-builder (faible priorité processeur, mémoire limitée à 2 Go)."
}
# Native-engine settings of the agent on this server (appended to agent.env).
engine_env() {
  printf 'AGENT_PROXY_MODE=%s\nAGENT_EDGE_NETWORK=%s\nAGENT_BUILDER=%s\n' "$PROXY_MODE" "$EDGE_NET" "${BUILDER:-}"
}
setup_native_engine() {
  ensure_edge_network
  if legacy_proxy_exists; then
    PROXY_MODE=navirack
    ok "Proxy Navirack en place : l'agent le passe sous son nouveau nom (navirack-proxy), puis chaque site, sans perte ni nouveau certificat."
  else
    decide_proxy
    [ "$PROXY_MODE" = navirack ] && start_proxy
  fi
  setup_builder
  return 0
}

# ------------------------------------------------------------------ secondary server: agent only, joined to the panel
# The agent calls the panel (outbound HTTPS only, nothing to open here). The token comes from the
# environment or a hidden prompt, never from the command line, and is only written to agent.env (600).
if [ -n "$JOIN_URL" ]; then
  case "$JOIN_URL" in https://*|http://127.0.0.1*|http://localhost*) ;; *) die "--join attend l'adresse https:// du panneau principal" ;; esac
  JOIN_URL=${JOIN_URL%/}
  JOIN_TOKEN=${NAVIRACK_JOIN_TOKEN:-${NAVIRACK_JOIN_TOKEN:-}}   # NAVIRACK_JOIN_TOKEN: former name
  if [ -z "$JOIN_TOKEN" ] && [ -t 0 ]; then printf 'Jeton du serveur (affiché une fois par le panneau) : '; stty -echo 2>/dev/null || true; read -r JOIN_TOKEN; stty echo 2>/dev/null || true; echo; fi
  case "$JOIN_TOKEN" in nvk_srv_*|gsmsrv_*) ;; *) die "jeton absent : NAVIRACK_JOIN_TOKEN='nvk_srv_…' sh install.sh --join $JOIN_URL" ;; esac
  mkdir -p "$NAVIRACK_DATA" "$(dirname "$NAVIRACK_AGENT_BIN")"; chmod 700 "$NAVIRACK_DATA"
  printf 'header = "Authorization: Bearer %s"\n' "$JOIN_TOKEN" | curl -fsS --config - -o "$NAVIRACK_AGENT_BIN.new" "$JOIN_URL/api/agent/binary" \
    || { rm -f "$NAVIRACK_AGENT_BIN.new"; die "téléchargement de l'agent depuis $JOIN_URL impossible (adresse, jeton ou pare-feu)"; }
  install -m 755 "$NAVIRACK_AGENT_BIN.new" "$NAVIRACK_AGENT_BIN"; rm -f "$NAVIRACK_AGENT_BIN.new"
  # The panel's signing key: the agent then runs only calls signed by this panel. Given by the join
  # command (--panel-key), otherwise read once from the panel over HTTPS.
  if [ -z "$PANEL_KEY" ]; then
    PANEL_KEY=$(printf 'header = "Authorization: Bearer %s"\n' "$JOIN_TOKEN" | curl -fsS --config - "$JOIN_URL/api/agent/identity" 2>/dev/null | sed -n 's/.*"publicKey":"\([A-Za-z0-9_-]*\)".*/\1/p') || true
    [ -n "$PANEL_KEY" ] || warn "Clé du panneau introuvable (panneau plus ancien ?) : l'agent ne vérifiera pas la signature des ordres."
  fi
  case "$PANEL_KEY" in ''|[A-Za-z0-9_-]*) ;; *) die "--panel-key invalide" ;; esac
  ok "Agent téléchargé depuis le panneau ($($NAVIRACK_AGENT_BIN -version))."
  umask 077
  [ -f "$NAVIRACK_DATA/secrets.env" ] || printf 'AGENT_REPO_PASSWORD=%s\nMARIADB_ROOT_PASSWORD=%s\n' "$(rand 40)" "$(rand 32)" > "$NAVIRACK_DATA/secrets.env"
  sec() { sed -n "s/^$1=//p" "$NAVIRACK_DATA/secrets.env"; }
  umask 022
  setup_native_engine
  umask 077
  cat > "$NAVIRACK_DATA/agent.env" <<EOJ
AGENT_PANEL_URL=$JOIN_URL
AGENT_PANEL_TOKEN=$JOIN_TOKEN
AGENT_PANEL_KEY=$PANEL_KEY
AGENT_REPO_PASSWORD=$(sec AGENT_REPO_PASSWORD)
NAVIRACK_DATA=$NAVIRACK_DATA
AGENT_MARIADB_CONTAINER=navirack-mariadb
AGENT_MARIADB_ROOT_PASSWORD=$(sec MARIADB_ROOT_PASSWORD)
$(engine_env)
EOJ
  printf 'MARIADB_ROOT_PASSWORD=%s\nMARIADB_AUTO_UPGRADE=1\n' "$(sec MARIADB_ROOT_PASSWORD)" > "$NAVIRACK_DATA/mariadb.env"
  umask 022
  # MariaDB of a server joined before the rename to Navirack: same container, same data, under its new name.
  docker ps -a --format '{{.Names}}' | grep -qx gsm-mariadb && docker rename gsm-mariadb navirack-mariadb >/dev/null 2>&1 || true
  if [ "$WITH_MARIADB" = 1 ] && ! docker ps -a --format '{{.Names}}' | grep -qx navirack-mariadb; then
    # Same settings as stack.mariadb.yml; on the sites' network so that the sites of this server reach it [P-1].
    net="--network $EDGE_NET --network-alias mariadb"
    mkdir -p "$NAVIRACK_DATA/mariadb"
    docker run -d --name navirack-mariadb --restart unless-stopped --log-opt max-size=20m --log-opt max-file=3 --memory 512m $net --env-file "$NAVIRACK_DATA/mariadb.env" \
      -v "$NAVIRACK_DATA/mariadb:/var/lib/mysql" mariadb:11.4 --innodb-buffer-pool-size=128M --max-connections=150 --performance-schema=OFF \
      --skip-name-resolve --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci >/dev/null || die "démarrage de MariaDB impossible"
    ok "MariaDB démarrée pour les sites de ce serveur."
  fi
  mkdir -p "$SYSTEMD_DIR"
  retire_legacy_agent; remove_legacy_agent_bin
  cat > "$SYSTEMD_DIR/$AGENT_UNIT.service" <<EOU
[Unit]
Description=Navirack agent (secondary server, joined to $JOIN_URL)
After=docker.service network-online.target
Wants=docker.service network-online.target

[Service]
EnvironmentFile=$NAVIRACK_DATA/agent.env
ExecStart=$NAVIRACK_AGENT_BIN
Restart=always
RestartSec=5
# A stop lets the restore or the copy in progress finish: only the agent is told, not the commands it runs.
KillMode=mixed
TimeoutStopSec=90
# A ceiling, not a reservation (about 15 MB in use): uploads and SQL imports sent from the panel go through its memory.
MemoryMax=512M
# The sites come first: the agent and everything it starts (backups, scans, archives) get a small
# share of CPU and disk when the machine is busy.
Nice=10
CPUWeight=20
IOWeight=20

[Install]
WantedBy=multi-user.target
EOU
  if has_systemd; then
    systemctl daemon-reload && systemctl enable --now $AGENT_UNIT >/dev/null 2>&1 && ok "Agent démarré : ce serveur apparaît « connecté » dans la page Serveurs du panneau." \
      || warn "L'agent ne démarre pas (journalctl -u $AGENT_UNIT)."
  else
    warn "systemd absent : démarrez l'agent avec « set -a; . $NAVIRACK_DATA/agent.env; $NAVIRACK_AGENT_BIN »."
  fi
  printf '{ "role": "secondary", "panel": "%s", "joined_at": "%s", "mariadb": %s, "proxy": "%s" }\n' "$JOIN_URL" "$(date -u +%FT%TZ)" "$([ "$WITH_MARIADB" = 1 ] && echo true || echo false)" "$PROXY_MODE" > "$NAVIRACK_DATA/install.json"
  say ""
  ok "Serveur secondaire prêt (proxy : $PROXY_MODE). Pour le retirer : systemctl disable --now $AGENT_UNIT; docker rm -f navirack-mariadb navirack-proxy (les données restent dans $NAVIRACK_DATA)."
  exit 0
fi

COOLIFY=0
if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx coolify || [ -d /data/coolify/source ]; then
  COOLIFY=1; ok "Coolify détecté : installation côte à côte (réseau, ports et données séparés)."
fi
EXISTING=0; [ -f "$NAVIRACK_DATA/install.json" ] && EXISTING=1
if [ "$EXISTING" = 1 ]; then
  prev_port=$(sed -n 's/.*"port": *\([0-9]*\).*/\1/p' "$NAVIRACK_DATA/install.json")
  prev_domain=$(sed -n 's/.*"domain": *"\([^"]*\)".*/\1/p' "$NAVIRACK_DATA/install.json")
  [ "$PORT" = 8090 ] && [ -n "$prev_port" ] && PORT=$prev_port
  [ -z "$DOMAIN" ] && DOMAIN=$prev_domain
  grep -q '"mariadb": *false' "$NAVIRACK_DATA/install.json" && WITH_MARIADB=0
  grep -q '"dns": *true' "$NAVIRACK_DATA/install.json" && WITH_DNS=1
  [ -z "$NAMESERVERS" ] && NAMESERVERS=$(sed -n 's/.*"nameservers": *"\([^"]*\)".*/\1/p' "$NAVIRACK_DATA/install.json")
  [ -z "$DNS_IP" ] && DNS_IP=$(sed -n 's/.*"dns_ip": *"\([^"]*\)".*/\1/p' "$NAVIRACK_DATA/install.json")
  grep -q '"proxy": *"none"' "$NAVIRACK_DATA/install.json" && WITH_PROXY=0
fi
# A self-hosted panel is reached through the owner's own domain or subdomain (HTTPS, links in e-mails,
# agents of secondary servers). NAVIRACK_ALLOW_NO_DOMAIN=1 is for test machines only.
if [ -z "$DOMAIN" ] && [ "${NAVIRACK_ALLOW_NO_DOMAIN:-0}" != 1 ]; then
  die "--domain est obligatoire : indiquez le domaine ou sous-domaine du panneau (ex. --domain panel.exemple.ci), avec un enregistrement DNS A vers ce serveur."
fi
case "$DOMAIN" in
  ''|*[!A-Za-z0-9.-]*|.*|*.|*..*) [ -z "$DOMAIN" ] || die "--domain : nom de domaine invalide ($DOMAIN)" ;;
  *.*) ;;
  *) die "--domain : nom de domaine complet attendu (ex. panel.exemple.ci)" ;;
esac
# Who publishes the panel's domain and the sites: Navirack's proxy, Coolify's (interconnection), or nobody.
if [ "$ENGINE" = coolify ]; then
  PROXY_MODE=none; [ "$COOLIFY" = 1 ] && PROXY_MODE=coolify        # the Coolify connector: Coolify routes its applications
else
  decide_proxy
fi
if [ -n "$DOMAIN" ] && [ "$PROXY_MODE" != none ]; then BIND=127.0.0.1; fi   # published by a proxy, not on a public port
[ -z "$ACME_EMAIL" ] && ACME_EMAIL=$ADMIN_EMAIL
if [ -n "$CF_TOKEN" ]; then
  [ "$PROXY_MODE" = navirack ] || die "--cloudflare-token sert au proxy Navirack (ports 80/443), absent ici (proxy : $PROXY_MODE)."
  [ -n "$ACME_EMAIL" ] || die "--cloudflare-token demande --admin-email ou --acme-email (contact Let's Encrypt)."
fi
if [ -n "$PANEL_CERT$PANEL_KEY" ]; then
  [ "$PROXY_MODE" = navirack ] || die "--panel-cert sert au proxy Navirack (ports 80/443), absent ici (proxy : $PROXY_MODE)."
  [ -n "$DOMAIN" ] || die "--panel-cert demande --domain (le nom couvert par le certificat)."
fi
if [ "$WITH_DNS" = 1 ]; then
  [ -n "$NAMESERVERS" ] || die "--with-dns demande --nameservers ns1.exemple.ci,ns2.exemple.ci (noms qui pointent vers ce serveur)"
  [ -n "$DNS_IP" ] || DNS_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
  [ -n "$DNS_IP" ] || die "adresse publique introuvable : précisez --dns-ip"
  port_busy 53 && warn "Le port 53 est déjà ouvert sur une adresse de ce serveur (souvent le résolveur local) : le DNS sera publié sur $DNS_IP uniquement."
fi
# A first installation that stopped before its end (panel too slow to answer, connection lost…) wrote its settings but
# not install.json, and has no administrator: the same command run again finishes it, with the same secrets.
RESUMED=0
if [ "$EXISTING" = 0 ] && [ -f "$NAVIRACK_HOME/stack.env" ] && [ -f "$NAVIRACK_DATA/secrets.env" ] && grep -qxF "NAVIRACK_DATA=$NAVIRACK_DATA" "$NAVIRACK_HOME/stack.env"; then
  RESUMED=1; ok "Première installation inachevée trouvée : elle est reprise."
fi
for h in "$NAVIRACK_HOME" "$LEGACY_HOME"; do
  [ "$RESUMED" = 1 ] && [ "$h" = "$NAVIRACK_HOME" ] && continue
  if [ -f "$h/stack.env" ]; then die "Navirack est déjà installé dans $h. Utilisez « navirack update » ou « navirack uninstall »."; fi
done
if [ "$RESUMED" = 1 ]; then docker rm -f navirack-panel-1 >/dev/null 2>&1 || true; fi   # it holds the port; started again below
port_busy "$PORT" && die "le port $PORT est déjà utilisé. Choisissez-en un autre : --port 8091"
if [ "$EXISTING" = 1 ] && grep -q '"mail": *true' "$NAVIRACK_DATA/install.json" && [ "$WITH_MAIL" = 0 ]; then
  WITH_MAIL=1; MAIL_HOSTNAME=${MAIL_HOSTNAME:-$(sed -n 's/.*"mail_hostname": *"\([^"]*\)".*/\1/p' "$NAVIRACK_DATA/install.json")}
fi
if [ "$WITH_MAIL" = 1 ]; then
  [ -n "$MAIL_HOSTNAME" ] || die "--with-mail demande --mail-hostname (ex. mail.exemple.ci, avec un enregistrement A vers ce serveur)."
  for p in 25 465 587 993; do port_busy $p && die "le port $p (messagerie) est déjà utilisé sur ce serveur."; done
  warn "Messagerie : les ports 25/465/587/993 seront ouverts. Le proxy de Cloudflare ne relaie pas le courrier :"
  warn "l'adresse IP de ce serveur sera publique. Un serveur dédié à la messagerie est recommandé."
  warn "Vérifiez aussi que votre hébergeur autorise le port 25 sortant et configurez le PTR (DNS inverse) sur $MAIL_HOSTNAME."
fi
if [ "$EXISTING" = 1 ] && grep -q '"webmail": *true' "$NAVIRACK_DATA/install.json"; then WITH_WEBMAIL=1; fi
if [ "$WITH_WEBMAIL" = 1 ]; then
  [ "$WITH_MAIL" = 1 ] || die "--with-webmail demande --with-mail."
fi

# Optional SMTP relay, asked on a first installation run from a terminal (never through curl … | bash, which has no
# terminal: there, pass --smtp-url, or set the relay later in the panel, Settings > E-mail).
if [ "$EXISTING" = 0 ] && [ -z "$SMTP_URL" ] && [ -t 0 ] && [ "$ASSUME_YES" = 0 ] && [ -z "$JOIN_URL" ]; then
  say "Relais SMTP (facultatif) : sans lui, ce serveur envoie lui-même les e-mails (alertes, invitations, formulaires des sites)."
  say "  Brevo : smtp://<identifiant>:<clé SMTP>@smtp-relay.brevo.com:587 · Mailgun : smtp://<login>:<mot de passe>@smtp.mailgun.org:587"
  printf 'URL du relais (Entrée pour passer, réglable plus tard dans le panneau) : '; stty -echo 2>/dev/null || true; read -r SMTP_URL || true; stty echo 2>/dev/null || true; echo
  if [ -n "$SMTP_URL" ] && [ -z "$MAIL_FROM" ]; then printf 'Expéditeur [Navirack <no-reply@%s>] : ' "${DOMAIN:-localhost}"; read -r MAIL_FROM || true; fi
  check_smtp
fi
[ -n "$SMTP_URL" ] && [ -z "$MAIL_FROM" ] && [ -n "$DOMAIN" ] && MAIL_FROM="Navirack <no-reply@$DOMAIN>"

# ------------------------------------------------------------------ program files
step "Fichiers du panneau, secrets et réseau"
mkdir -p "$NAVIRACK_HOME" "$NAVIRACK_DATA/postgres" "$NAVIRACK_DATA/backups"
chmod 700 "$NAVIRACK_DATA"
save_cloudflare_token
save_panel_cert
here=$(cd "$(dirname "$0")" 2>/dev/null && pwd || echo .)
for f in stack.yml stack.coolify.yml stack.webmail-coolify.yml stack.mail.yml stack.mariadb.yml stack.dns.yml stack.pro.yml mail-directory.sql navirack; do
  if [ -f "$here/$f" ]; then cp "$here/$f" "$NAVIRACK_HOME/$f"
  else curl -fsSL "$NAVIRACK_SOURCE/$f" -o "$NAVIRACK_HOME/$f" || die "téléchargement de $f impossible"; fi
done
install -m 755 "$NAVIRACK_HOME/navirack" "$NAVIRACK_BIN"
# "gsm", the command's name before the rename, is removed when it is Navirack's own (a link, or its former script).
if [ "$LEGACY_BIN" != "$NAVIRACK_BIN" ] && { [ -L "$LEGACY_BIN" ] || grep -q 'navirack' "$LEGACY_BIN" 2>/dev/null; }; then
  rm -f "$LEGACY_BIN"
fi
# Terminal tool images are built from tools/ (navirack tools-build).
[ -d "$here/../tools" ] && { rm -rf "$NAVIRACK_HOME/tools"; cp -r "$here/../tools" "$NAVIRACK_HOME/tools"; }

# ------------------------------------------------------------------ hosting providers module (optional, licensed)
# Unpacked on the host, owned by root and read-only for the panel (stack.pro.yml). Same code as "navirack pro install".
install_pro() { # install_pro <tarball|dir> <dest>
  src=$1 dest=$2 tmp="$2.new"
  rm -rf "$tmp"; mkdir -p "$tmp"
  if [ -d "$src" ]; then cp -R "$src/." "$tmp/"
  else tar -xzf "$src" -C "$tmp" --no-same-owner --no-same-permissions || { rm -rf "$tmp"; die "archive du module illisible : $src"; }; fi
  # A tarball may hold one top folder: use it as the module root.
  if [ ! -f "$tmp/package.json" ]; then
    for d in "$tmp"/*/; do
      if [ -f "${d}package.json" ]; then mv "$d" "$tmp.x"; rm -rf "$tmp"; mv "$tmp.x" "$tmp"; break; fi
    done
  fi
  if ! grep -q '"navirack"\|"gsm"' "$tmp/package.json" 2>/dev/null || [ ! -f "$tmp/dist/server/index.js" ]; then rm -rf "$tmp"; die "$src n'est pas un module Navirack construit (package.json « navirack » et dist/server/index.js attendus)"; fi
  chown -R 0:0 "$tmp"; chmod -R u+rwX,go+rX,go-w "$tmp"
  rm -rf "$dest.old"
  if [ -d "$dest" ]; then mv "$dest" "$dest.old"; fi
  mv "$tmp" "$dest"; rm -rf "$dest.old"
}
PRO=0
if [ -n "$PRO_SRC" ]; then
  [ -e "$PRO_SRC" ] || die "module introuvable : $PRO_SRC"
  install_pro "$PRO_SRC" "$NAVIRACK_PRO_HOST_DIR"; PRO=1
  ok "Module Hébergeurs installé dans $NAVIRACK_PRO_HOST_DIR (chargé par le panneau avec une licence valide)."
elif [ -f "$NAVIRACK_PRO_HOST_DIR/package.json" ]; then
  PRO=1   # reinstall / resume: keep the module already there
fi
[ -z "$LICENCE_FILE" ] || [ -r "$LICENCE_FILE" ] || die "fichier de licence illisible : $LICENCE_FILE"

# ------------------------------------------------------------------ secrets (created once, kept forever)
if [ -f "$NAVIRACK_DATA/secrets.env" ]; then
  ok "Données existantes trouvées dans $NAVIRACK_DATA : reprise (mêmes secrets, mêmes comptes, même configuration)."
else
  [ "$EXISTING" = 1 ] && die "$NAVIRACK_DATA/install.json existe mais secrets.env manque : les données chiffrées seraient illisibles. Restaurez secrets.env."
  umask 077
  cat > "$NAVIRACK_DATA/secrets.env" <<EOF
# Never change or lose: without APP_KEY, stored passwords become unreadable.
APP_KEY=$(rand 48)
HOOK_SECRET=$(rand 40)
POSTGRES_PASSWORD=$(rand 32)
MAIL_RO_PASSWORD=$(rand 32)
AGENT_TOKEN=$(rand 48)
AGENT_REPO_PASSWORD=$(rand 40)
MARIADB_ROOT_PASSWORD=$(rand 32)
PDNS_API_KEY=$(rand 40)
EOF
  umask 022
fi

PUBLIC_URL="http://$(hostname -f 2>/dev/null || hostname):$PORT"; [ -n "$DOMAIN" ] && PUBLIC_URL="https://$DOMAIN"
cat > "$NAVIRACK_HOME/stack.env" <<EOF
NAVIRACK_HOME=$NAVIRACK_HOME
NAVIRACK_DATA=$NAVIRACK_DATA
NAVIRACK_IMAGE=$NAVIRACK_IMAGE
NAVIRACK_SOURCE_DIR=$( [ "$BUILD" = 1 ] && echo "$SRC_DIR" )
NAVIRACK_VERSION=$VERSION
NAVIRACK_MARIADB=$WITH_MARIADB
NAVIRACK_DNS=$WITH_DNS
NAVIRACK_DNS_IP=$DNS_IP
NAVIRACK_PORT=$PORT
NAVIRACK_BIND=$BIND
NAVIRACK_DOMAIN=$DOMAIN
NAVIRACK_COOLIFY=$COOLIFY
NAVIRACK_ENGINE=$ENGINE
NAVIRACK_PROXY=$PROXY_MODE
NAVIRACK_EDGE_NET=$EDGE_NET
NAVIRACK_MAIL=$WITH_MAIL
NAVIRACK_PRO=$PRO
NAVIRACK_PRO_HOST_DIR=$NAVIRACK_PRO_HOST_DIR
NAVIRACK_SFTP_PORT=${NAVIRACK_SFTP_PORT:-2022}
NAVIRACK_DOCKER_VOLUMES=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)/volumes
MAIL_HOSTNAME=$MAIL_HOSTNAME
COMPOSE_PROFILES=$([ "$WITH_WEBMAIL" = 1 ] && echo webmail)
EOF
for k in MAIL_RO_PASSWORD AGENT_TOKEN AGENT_REPO_PASSWORD MARIADB_ROOT_PASSWORD PDNS_API_KEY STALWART_MASTER_PASSWORD; do   # added by later versions
  grep -q "^$k=" "$NAVIRACK_DATA/secrets.env" || echo "$k=$(rand 40)" >> "$NAVIRACK_DATA/secrets.env"
done
# Settings of the panel itself; edit then "navirack restart". Not overwritten by updates.
[ -f "$NAVIRACK_HOME/navirack.env" ] || cat > "$NAVIRACK_HOME/navirack.env" <<EOF
PUBLIC_URL=$PUBLIC_URL
ORCHESTRATOR=$ENGINE
COOLIFY_URL=$COOLIFY_URL
COOLIFY_TOKEN=$COOLIFY_TOKEN
SMTP_URL=$SMTP_URL
MAIL_FROM=$MAIL_FROM
DNS_TARGET=$( [ -n "$DNS_IP" ] && echo "$DNS_IP" )
MAIL_HOSTNAME=$MAIL_HOSTNAME
EOF

# A relay given to a reinstall or a new run replaces the one of navirack.env (the file holds its key: owner only).
set_panel_env() { # set_panel_env KEY VALUE
  { grep -v "^$1=" "$NAVIRACK_HOME/navirack.env" || true; printf '%s=%s\n' "$1" "$2"; } > "$NAVIRACK_HOME/navirack.env.new"
  mv "$NAVIRACK_HOME/navirack.env.new" "$NAVIRACK_HOME/navirack.env"
}
if [ -n "$SMTP_URL" ]; then
  grep -qxF "SMTP_URL=$SMTP_URL" "$NAVIRACK_HOME/navirack.env" || set_panel_env SMTP_URL "$SMTP_URL"
  [ -z "$MAIL_FROM" ] || grep -qxF "MAIL_FROM=$MAIL_FROM" "$NAVIRACK_HOME/navirack.env" || set_panel_env MAIL_FROM "$MAIL_FROM"
  chmod 600 "$NAVIRACK_HOME/navirack.env"
  ok "Relais SMTP : $(printf '%s' "$SMTP_URL" | sed -E 's#^(smtps?://).*@#\1#')"
fi

# Link to Navirack Cloud: the install command of the customer's Navirack Cloud area passes these two variables.
# The panel then reports its servers every minute (apps/api/src/services/cloud-link.ts).
if [ -n "${NAVIRACK_CLOUD_URL:-}" ] || [ -n "${NAVIRACK_CLOUD_TOKEN:-}" ]; then
  printf '%s' "${NAVIRACK_CLOUD_URL:-}" | grep -Eq '^https?://[A-Za-z0-9.-]+(:[0-9]+)?/?$' || die "NAVIRACK_CLOUD_URL invalide : $NAVIRACK_CLOUD_URL"
  printf '%s' "${NAVIRACK_CLOUD_TOKEN:-}" | grep -Eq '^(nvk_panel|gsmp)_[0-9]+_[A-Za-z0-9_-]{20,100}$' || die "NAVIRACK_CLOUD_TOKEN invalide : recopiez la commande affichée dans votre espace Navirack Cloud."
  sed -i '/^NAVIRACK_CLOUD_URL=/d; /^NAVIRACK_CLOUD_TOKEN=/d' "$NAVIRACK_HOME/navirack.env"
  printf 'NAVIRACK_CLOUD_URL=%s\nNAVIRACK_CLOUD_TOKEN=%s\n' "${NAVIRACK_CLOUD_URL%/}" "$NAVIRACK_CLOUD_TOKEN" >> "$NAVIRACK_HOME/navirack.env"
  chmod 600 "$NAVIRACK_HOME/navirack.env"
  ok "Panneau relié à Navirack Cloud ($NAVIRACK_CLOUD_URL)"
fi

# Mail tools (export / import / Sieve) use a Stalwart master account; webmail link shown in the panel.
if [ "$WITH_MAIL" = 1 ]; then
  mkdir -p "$NAVIRACK_DATA/mail-work" "$NAVIRACK_DATA/webmail"
  { chown 1000:1000 "$NAVIRACK_DATA/mail-work" && chmod 700 "$NAVIRACK_DATA/mail-work"; } 2>/dev/null || true   # the panel runs as "node" (uid 1000) in its image
  grep -q '^STALWART_MASTER_USER=' "$NAVIRACK_HOME/navirack.env" || echo "STALWART_MASTER_USER=navirack-master" >> "$NAVIRACK_HOME/navirack.env"
  if [ "$WITH_WEBMAIL" = 1 ] && ! grep -q '^MAIL_WEBMAIL_URL=' "$NAVIRACK_HOME/navirack.env"; then echo "MAIL_WEBMAIL_URL=https://webmail.$MAIL_HOSTNAME" >> "$NAVIRACK_HOME/navirack.env"; fi
fi

# ------------------------------------------------------------------ start
export NAVIRACK_HOME NAVIRACK_BIN
if [ "$BUILD" = 1 ]; then
  # coolify.managed: Coolify's nightly cleanup keeps the images carrying it (previous version, "navirack rollback").
  step "Construction de l'image $NAVIRACK_IMAGE:$VERSION depuis les sources (3 à 8 min la première fois)"
  long_run "Construction" docker build $(docker buildx version >/dev/null 2>&1 && echo --progress=plain) $([ "$COOLIFY" = 1 ] && echo --label coolify.managed=true) -t "$NAVIRACK_IMAGE:$VERSION" "$SRC_DIR" || die "construction de l'image impossible (journal ci-dessus). Rien n'a été démarré."
  ok "Image construite : $NAVIRACK_IMAGE:$VERSION"
else
  step "Téléchargement de l'image $NAVIRACK_IMAGE:$VERSION"
fi
dc() { if [ "$WITH_MAIL" = 1 ]; then set -- -f "$NAVIRACK_HOME/stack.mail.yml" "$@"; fi
       if [ "$PRO" = 1 ]; then set -- -f "$NAVIRACK_HOME/stack.pro.yml" "$@"; fi
       if [ "$WITH_MARIADB" = 1 ]; then set -- -f "$NAVIRACK_HOME/stack.mariadb.yml" "$@"; fi
       if [ "$WITH_DNS" = 1 ]; then set -- -f "$NAVIRACK_HOME/stack.dns.yml" "$@"; fi
       if [ "$PROXY_MODE" = coolify ] && [ -n "$DOMAIN" ]; then set -- -f "$NAVIRACK_HOME/stack.coolify.yml" "$@"; fi
       if [ "$PROXY_MODE" = coolify ] && [ "$WITH_WEBMAIL" = 1 ]; then set -- -f "$NAVIRACK_HOME/stack.webmail-coolify.yml" "$@"; fi
       docker compose -p navirack -f "$NAVIRACK_HOME/stack.yml" --env-file "$NAVIRACK_HOME/stack.env" --env-file "$NAVIRACK_DATA/secrets.env" "$@"; }
if [ "$BUILD" = 1 ]; then long_run "Téléchargement de PostgreSQL" dc pull -q postgres || true
else long_run "Téléchargement des images" dc pull -q || warn "Téléchargement des images impossible : utilisation des images locales."; fi

step "Agent du serveur et démarrage du panneau"

# ------------------------------------------------------------------ agent serveur (service systemd, socket local)
AGENT_OK=0
# Sites' network (also joined by the shared MariaDB) and, for the native engine, the low-priority builder.
ensure_edge_network
BUILDER=; [ "$ENGINE" = native ] && setup_builder
install_agent() {
  cid=$(docker create "$NAVIRACK_IMAGE:$VERSION" 2>/dev/null) || { warn "Agent : image introuvable, agent non installé."; return 0; }
  mkdir -p "$(dirname "$NAVIRACK_AGENT_BIN")"
  docker cp "$cid:/app/bin/navirack-agent" "$NAVIRACK_AGENT_BIN.new" >/dev/null 2>&1 || true
  docker rm "$cid" >/dev/null 2>&1 || true
  [ -s "$NAVIRACK_AGENT_BIN.new" ] || { rm -f "$NAVIRACK_AGENT_BIN.new"; warn "Agent : binaire absent de l'image, agent non installé (fonctions serveur en simulation)."; return 0; }
  install -m 755 "$NAVIRACK_AGENT_BIN.new" "$NAVIRACK_AGENT_BIN"; rm -f "$NAVIRACK_AGENT_BIN.new"
  sec() { sed -n "s/^$1=//p" "$NAVIRACK_DATA/secrets.env"; }
  umask 077
  cat > "$NAVIRACK_DATA/agent.env" <<EOA
AGENT_SOCKET=/run/navirack/agent.sock
AGENT_TOKEN=$(sec AGENT_TOKEN)
AGENT_REPO_PASSWORD=$(sec AGENT_REPO_PASSWORD)
NAVIRACK_DATA=$NAVIRACK_DATA
AGENT_PANEL_POSTGRES=navirack-postgres-1
AGENT_MARIADB_CONTAINER=navirack-mariadb
AGENT_MARIADB_ROOT_PASSWORD=$(sec MARIADB_ROOT_PASSWORD)
$(engine_env)
EOA
  umask 022
  mkdir -p "$SYSTEMD_DIR"
  retire_legacy_agent; remove_legacy_agent_bin
  cat > "$SYSTEMD_DIR/$AGENT_UNIT.service" <<EOU
[Unit]
Description=Navirack host agent (backups, files, WP-CLI, monitoring)
After=docker.service
Wants=docker.service

[Service]
EnvironmentFile=$NAVIRACK_DATA/agent.env
ExecStart=$NAVIRACK_AGENT_BIN
Restart=always
RestartSec=3
# A stop lets the restore or the copy in progress finish: only the agent is told, not the commands it runs.
KillMode=mixed
TimeoutStopSec=90
# A ceiling, not a reservation (about 15 MB in use): uploads and SQL imports sent from the panel go through its memory.
MemoryMax=512M
# The sites come first: the agent and everything it starts (backups, scans, archives) get a small
# share of CPU and disk when the machine is busy.
Nice=10
CPUWeight=20
IOWeight=20

[Install]
WantedBy=multi-user.target
EOU
  if has_systemd; then
    systemctl daemon-reload && systemctl enable --now $AGENT_UNIT >/dev/null 2>&1 && systemctl restart $AGENT_UNIT
    i=0; while [ $i -lt 20 ] && [ ! -S /run/navirack/agent.sock ]; do i=$((i + 1)); sleep 0.5; done
    if [ -S /run/navirack/agent.sock ]; then AGENT_OK=1; ok "Agent serveur démarré ($($NAVIRACK_AGENT_BIN -version))."; else warn "Agent : le service ne démarre pas (journalctl -u $AGENT_UNIT)."; fi
  else
    warn "Agent installé ($NAVIRACK_AGENT_BIN) mais systemd absent : démarrez-le avec « set -a; . $NAVIRACK_DATA/agent.env; $NAVIRACK_AGENT_BIN »."
  fi
}
install_agent
# The panel uses the real agent only when it is running; otherwise it stays in simulation.
sed -i '/^AGENT_SOCKET=/d' "$NAVIRACK_HOME/navirack.env"
[ "$AGENT_OK" = 1 ] && echo "AGENT_SOCKET=/run/navirack/agent.sock" >> "$NAVIRACK_HOME/navirack.env"
[ "$WITH_MARIADB" = 1 ] && mkdir -p "$NAVIRACK_DATA/mariadb"
# Local DNS: the panel reaches its API on the navirack network; the name servers are shown to clients.
sed -i '/^PDNS_URL=/d; /^NAVIRACK_NAMESERVERS=/d' "$NAVIRACK_HOME/navirack.env"
if [ "$WITH_DNS" = 1 ]; then
  mkdir -p "$NAVIRACK_DATA/pdns"
  printf 'PDNS_URL=http://pdns:8081\nNAVIRACK_NAMESERVERS=%s\n' "$NAMESERVERS" >> "$NAVIRACK_HOME/navirack.env"
fi
# Data of an installation made before the rename to Navirack (reinstall over kept data): the panel's database and its
# owner role are renamed in place (gsm → navirack) before the panel starts. Same steps as "navirack update".
if [ -f "$NAVIRACK_DATA/postgres/PG_VERSION" ]; then
  dc up -d postgres >/dev/null
  i=0; until dc exec -T postgres pg_isready -q >/dev/null 2>&1; do i=$((i + 1)); [ $i -gt 60 ] && die "PostgreSQL ne démarre pas (navirack logs postgres)."; sleep 1; done
  if ! dc exec -T postgres psql -U navirack -d navirack -tAc 'SELECT 1' >/dev/null 2>&1 && dc exec -T postgres psql -U gsm -d gsm -tAc 'SELECT 1' >/dev/null 2>&1; then
    pgpw=$(sed -n 's/^POSTGRES_PASSWORD=//p' "$NAVIRACK_DATA/secrets.env" | sed "s/'/''/g")
    printf 'CREATE ROLE navirack_rename SUPERUSER LOGIN;\n' | dc exec -T postgres psql -q -v ON_ERROR_STOP=1 -U gsm -d postgres >/dev/null \
      && printf "ALTER ROLE gsm RENAME TO navirack;\nALTER ROLE navirack PASSWORD '%s';\nALTER DATABASE gsm RENAME TO navirack;\n" "$pgpw" \
        | dc exec -T postgres psql -q -v ON_ERROR_STOP=1 -U navirack_rename -d postgres >/dev/null \
      && printf 'DROP ROLE navirack_rename;\n' | dc exec -T postgres psql -q -v ON_ERROR_STOP=1 -U navirack -d postgres >/dev/null \
      || die "renommage de la base du panneau (gsm → navirack) impossible : rien n'a été supprimé."
    ok "Base du panneau reprise sous son nouveau nom (navirack)."
  fi
fi
long_run "Démarrage des conteneurs" dc up -d || true
say "    Attente de la réponse du panneau (jusqu'à 5 min)…"
i=0; until curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; do
  i=$((i + 1)); [ $i -gt 300 ] && { dc logs --tail 50 panel >&2 || true; die "le panneau ne démarre pas (journaux ci-dessus). Rien n'a été supprimé : corrigez puis relancez la même commande d'installation, elle reprendra."; }
  sleep 1
done
health=$(curl -fsS "http://127.0.0.1:$PORT/healthz")
ok "Panneau en ligne : $health"
# Navirack's own proxy: after the panel, so that it can join the panel's network for the panel's own domain.
if [ "$PROXY_MODE" = navirack ]; then write_panel_route "$DOMAIN"; write_webmail_route; start_proxy; fi
if [ "$WITH_WEBMAIL" = 1 ] && [ "$PROXY_MODE" = none ]; then warn "Webmail : aucun proxy géré ; publiez 127.0.0.1:${WEBMAIL_PORT:-8092} avec votre propre proxy (webmail.$MAIL_HOSTNAME)."; fi

# ------------------------------------------------------------------ mail: read-only role for Stalwart
if [ "$WITH_MAIL" = 1 ]; then
  mkdir -p "$NAVIRACK_DATA/stalwart"
  ro=$(sed -n 's/^MAIL_RO_PASSWORD=//p' "$NAVIRACK_DATA/secrets.env")
  dc exec -T postgres psql -q -v ON_ERROR_STOP=1 -v ro_password="$ro" -U navirack -d navirack < "$NAVIRACK_HOME/mail-directory.sql" >/dev/null \
    || die "création du rôle de lecture pour la messagerie impossible"
  ok "Messagerie : rôle navirack_mail_ro créé (lecture des boîtes uniquement)."
fi

# ------------------------------------------------------------------ first administrator (first install only)
[ "$EXISTING" = 0 ] && step "Premier administrateur"
# The account is created with a random password nobody knows. The panel then shows its first-run assistant: the
# installation code below opens it, and the person chooses name, e-mail and password there (services/first-setup.ts).
# If the panel cannot make the code (older image), a one-time link, else the random password, is shown instead.
ADMIN_PASSWORD= ADMIN_LINK= SETUP_CODE= SETUP_URL=
if [ "$EXISTING" = 0 ]; then
  placeholder=
  if [ -z "$ADMIN_EMAIL" ]; then ADMIN_EMAIL="admin@${DOMAIN:-localhost.localdomain}" placeholder=--placeholder; fi   # the assistant asks for the real one
  seed_password=$(rand 24)
  dc exec -T -e ADMIN_EMAIL="$ADMIN_EMAIL" -e ADMIN_PASSWORD="$seed_password" panel node apps/api/dist/seed.js >/dev/null </dev/null
  out=$(dc exec -T panel node apps/api/dist/cli.js setup-code "$ADMIN_EMAIL" $placeholder </dev/null 2>/dev/null || true)
  SETUP_CODE=$(printf '%s' "$out" | sed -n 's/.*"code":"\([^"]*\)".*/\1/p'); SETUP_URL=$(printf '%s' "$out" | sed -n 's/.*"url":"\([^"]*\)".*/\1/p')
  if [ -z "$SETUP_CODE" ]; then
    out=$(dc exec -T panel node apps/api/dist/cli.js password-link "$ADMIN_EMAIL" </dev/null 2>/dev/null || true)
    ADMIN_LINK=$(printf '%s' "$out" | sed -n 's/.*"url":"\([^"]*\)".*/\1/p')
    [ -n "$ADMIN_LINK" ] || ADMIN_PASSWORD=$seed_password
  fi
fi

# Licence of the module: read on stdin by the panel (never on a command line), then a restart loads the module.
if [ -n "$LICENCE_FILE" ]; then
  out=$(dc exec -T panel node apps/api/dist/cli.js licence-install < "$LICENCE_FILE" 2>&1) || true
  case "$out" in
    *'"ok":true'*)
      ok "Licence installée."
      if [ "$PRO" = 1 ]; then   # the module is loaded at start-up only
        dc restart panel >/dev/null
        i=0; until curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 || [ $i -ge 90 ]; do i=$((i + 1)); sleep 1; done
      fi ;;
    *) warn "Licence refusée : $(printf '%s' "$out" | sed -n 's/.*"error":"\([^"]*\)".*/\1/p') — « navirack licence install <fichier> » une fois corrigée." ;;
  esac
fi

schema=$(printf '%s' "$health" | sed -n 's/.*"schema":\([0-9]*\).*/\1/p')
appv=$(printf '%s' "$health" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
first=$(sed -n 's/.*"installed_at": *"\([^"]*\)".*/\1/p' "$NAVIRACK_DATA/install.json" 2>/dev/null || true)
cat > "$NAVIRACK_DATA/install.json" <<EOF
{ "version": "$appv", "schema": ${schema:-0}, "installed_at": "${first:-$(date -u +%FT%TZ)}", "updated_at": "$(date -u +%FT%TZ)",
  "port": $PORT, "domain": "$DOMAIN", "coolify": $([ "$COOLIFY" = 1 ] && echo true || echo false), "home": "$NAVIRACK_HOME",
  "mail": $([ "$WITH_MAIL" = 1 ] && echo true || echo false), "mail_hostname": "$MAIL_HOSTNAME", "webmail": $([ "$WITH_WEBMAIL" = 1 ] && echo true || echo false),
  "mariadb": $([ "$WITH_MARIADB" = 1 ] && echo true || echo false), "agent": $([ "$AGENT_OK" = 1 ] && echo true || echo false),
  "dns": $([ "$WITH_DNS" = 1 ] && echo true || echo false), "nameservers": "$NAMESERVERS", "dns_ip": "$DNS_IP",
  "engine": "$ENGINE", "proxy": "$PROXY_MODE", "panel_certificate": "$( [ "$PROXY_MODE" = navirack ] && panel_resolver )" }
EOF

say ""
ok "Installation terminée en $(fmt_dur $(( $(date +%s) - RUN_START ))). Journal complet : $NAVIRACK_LOG"
via=; case "$PROXY_MODE" in navirack) via="(via le proxy Navirack)" ;; coolify) via="(via le proxy de Coolify)" ;; esac
say "  Adresse      : ${DOMAIN:+https://$DOMAIN  $via  }http://$BIND:$PORT"
if [ "$PROXY_MODE" = navirack ]; then
  if [ -f "$PANEL_CERT_YML" ]; then say "  Certificat   : le vôtre (--panel-cert), par ex. Cloudflare Origin CA : SSL « Full (strict) » ; à remplacer : navirack panel-cert"
  elif [ -f "$CF_ENV" ]; then say "  Certificat   : Let's Encrypt par DNS Cloudflare (le nom du panneau peut rester proxifié, SSL « Full (strict) »)"
  else say "  Certificat   : Let's Encrypt par HTTP (nom du panneau en « DNS only » chez Cloudflare)"; fi
fi
case "$ENGINE" in
  native) say "  Moteur       : natif (Docker piloté par Navirack, sans Coolify) · proxy des sites : $PROXY_MODE" ;;
  coolify) say "  Moteur       : connecteur Coolify ($COOLIFY_URL)" ;;
esac
if [ -n "$SETUP_CODE" ]; then
  say ""
  say "  Dernière étape, dans votre navigateur : ouvrez ce lien pour créer votre compte et choisir votre mot de passe."
  say "                   $SETUP_URL"
  say "  Ou ouvrez l'adresse du panneau et tapez ce code d'installation : $SETUP_CODE"
  say "                   (à garder pour vous : il donne le compte administrateur, une seule fois)"
  say ""
elif [ -n "$ADMIN_LINK" ]; then
  say "  Administrateur : $ADMIN_EMAIL"
  say "  Mot de passe   : choisissez-le avec ce lien (valable 24 h, une seule fois ; la double authentification sera demandée ensuite) :"
  say "                   $ADMIN_LINK"
  say "                   Nouveau lien à tout moment : navirack password-link $ADMIN_EMAIL"
elif [ -n "$ADMIN_PASSWORD" ]; then
  say "  Administrateur : $ADMIN_EMAIL"
  say "  Mot de passe   : $ADMIN_PASSWORD   (affiché une seule fois — la double authentification sera demandée)"
else
  say "  Reprise des données : comptes et configuration inchangés (version $appv, schéma $schema)."
fi
if grep -q '^ORCHESTRATOR=fake' "$NAVIRACK_HOME/navirack.env"; then
  warn "  Mode simulation (ORCHESTRATOR=fake, installation antérieure) : aucun site n'est réellement déployé."
  warn "  Mettez ORCHESTRATOR=native dans $NAVIRACK_HOME/navirack.env (moteur natif, sans Coolify), puis « navirack restart »."
elif [ "$AGENT_OK" != 1 ]; then
  warn "  Agent serveur arrêté : tant que $AGENT_UNIT ne tourne pas, le panneau reste en simulation (systemctl status $AGENT_UNIT)."
fi
[ "$ENGINE" = native ] && [ "$PROXY_MODE" = none ] && warn "  Aucun proxy sur 80/443 : les sites tournent mais ne sont pas publiés (« navirack proxy start » une fois les ports libres)."
if [ "$WITH_MAIL" = 1 ]; then
  say "  Messagerie   : $MAIL_HOSTNAME — annuaire SQL de Stalwart (administration locale : http://127.0.0.1:8091) :"
  say "     base PostgreSQL « navirack » sur l'hôte « postgres », utilisateur navirack_mail_ro (mot de passe : MAIL_RO_PASSWORD dans $NAVIRACK_DATA/secrets.env)"
  say '     queryLogin        : SELECT name, secret, description, type FROM navirack_mail_accounts WHERE name = $1 AND active = true'
  say '     queryRecipient    : SELECT a.name FROM navirack_mail_accounts a WHERE a.active = true AND (a.name = $1 OR a.name IN (SELECT e.name FROM navirack_mail_emails e WHERE e.address = $1))'
  say '     queryMemberOf     : SELECT member_of FROM navirack_mail_group_members WHERE name = $1'
  say '     queryEmailAliases : SELECT address FROM navirack_mail_emails WHERE name = $1'
  say "     puis renseignez STALWART_URL et STALWART_TOKEN dans $NAVIRACK_HOME/navirack.env et « navirack restart »."
  say "     Export, import, répondeur et filtres : créez dans Stalwart le compte navirack-master avec la permission"
  say "     « impersonate » (sans double authentification), mot de passe STALWART_MASTER_PASSWORD de $NAVIRACK_DATA/secrets.env."
  [ "$WITH_WEBMAIL" = 1 ] && say "     Webmail : https://webmail.$MAIL_HOSTNAME (enregistrement DNS A vers ce serveur ; domaine par défaut de SnappyMail : IMAP stalwart:993, SMTP stalwart:465)."
fi
if grep -q '^SMTP_URL=.' "$NAVIRACK_HOME/navirack.env"; then
  say "  E-mails      : relais $(sed -n 's/^SMTP_URL=//p' "$NAVIRACK_HOME/navirack.env" | sed -E 's#^(smtps?://).*@#\1#') (panneau et sites ; e-mail de test : Paramètres > E-mail)"
elif [ "$EXISTING" = 0 ]; then
  say "  E-mails      : envoyés par ce serveur. Le panneau vérifie s'ils peuvent arriver et dit quoi ajouter (Paramètres > E-mail),"
  say "                 ou passez par un fournisseur : --smtp-url smtp://identifiant:clé@smtp-relay.brevo.com:587."
fi
if [ "$PRO" = 1 ]; then say "  Module       : Hébergeurs ($NAVIRACK_PRO_HOST_DIR) — état de la licence : navirack licence status"; fi
say "  Commandes    : navirack status | navirack update | navirack backup | navirack uninstall [--purge]"
