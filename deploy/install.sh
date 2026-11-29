#!/bin/sh
# Installation du gestionnaire de sites mutualisé (GSM), à côté de Coolify ou seul.
#   curl -fsSL <url>/install.sh | sudo sh
#   sudo sh install.sh [--domain panel.exemple.ci] [--port 8090] [--version 0.2.0] [--admin-email moi@exemple.ci]
#                      [--coolify-url http://ip:8000 --coolify-token <jeton d'API Coolify>]
#                      [--with-mail --mail-hostname mail.exemple.ci]   (serveur de messagerie complet, Stalwart)
#                      [--with-webmail]   (webmail SnappyMail sur webmail.<mail-hostname>, avec --with-mail, via le proxy de Coolify)
#                      [--image <registre/image>] [--no-build]   (par défaut, depuis un clone du dépôt : image construite sur le serveur)
#                      [--no-mariadb] (pas de base MariaDB partagée pour les sites)  [--with-antivirus] (ClamAV sur l'hôte)
#                      [--with-dns --nameservers ns1.exemple.ci,ns2.exemple.ci [--dns-ip <IP publique>]]   (DNS faisant autorité sur ce serveur)
#                      [--security-updates]
#   Serveur secondaire (agent seul, relié au panneau) : GSM_JOIN_TOKEN='gsmsrv_…' sh install.sh --join https://panel.exemple.ci [--no-mariadb]   (mises à jour de sécurité automatiques du système : Debian/Ubuntu, Red Hat)
# Si des données existent déjà (désinstallation avec conservation), elles sont reprises telles quelles.
set -eu

GSM_HOME=${GSM_HOME:-/opt/gsm}
GSM_DATA=${GSM_DATA:-/var/lib/gsm}
GSM_BIN=${GSM_BIN:-/usr/local/bin/gsm}
GSM_IMAGE=${GSM_IMAGE:-ghcr.io/gsm-panel/gsm}      # [à définir] image publiée par la CI du dépôt
GSM_SOURCE=${GSM_SOURCE:-https://raw.githubusercontent.com/gsm-panel/gsm/main/deploy}  # [à définir]
VERSION=${GSM_VERSION:-latest}
PORT=8090 BIND=0.0.0.0 DOMAIN= ADMIN_EMAIL= ASSUME_YES=0 INSTALL_DOCKER=0 COOLIFY_URL=${COOLIFY_URL:-} COOLIFY_TOKEN=${COOLIFY_TOKEN:-} WITH_MAIL=0 WITH_WEBMAIL=0 MAIL_HOSTNAME=${MAIL_HOSTNAME:-} WITH_MARIADB=1 WITH_AV=0 WITH_DNS=0 NAMESERVERS= DNS_IP= JOIN_URL=

say()  { printf '%s\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31mErreur : %s\033[0m\n' "$*" >&2; exit 1; }
ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
rand() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "${1:-40}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN=$2; shift ;;
    --port) PORT=$2; shift ;;
    --bind) BIND=$2; shift ;;
    --version) VERSION=$2; shift ;;
    --data-dir) GSM_DATA=$2; shift ;;
    --admin-email) ADMIN_EMAIL=$2; shift ;;
    --image) GSM_IMAGE=$2; IMAGE_SET=1; shift ;;
    --no-build) NO_BUILD=1 ;;
    --coolify-url) COOLIFY_URL=$2; shift ;;
    --coolify-token) COOLIFY_TOKEN=$2; shift ;;
    --with-mail) WITH_MAIL=1 ;;
    --with-webmail) WITH_WEBMAIL=1 ;;
    --no-mariadb) WITH_MARIADB=0 ;;
    --with-antivirus) WITH_AV=1 ;;
    --with-dns) WITH_DNS=1 ;;
    --join) JOIN_URL=$2; shift ;;
    --nameservers) NAMESERVERS=$2; shift ;;
    --dns-ip) DNS_IP=$2; shift ;;
    --mail-hostname) MAIL_HOSTNAME=$2; shift ;;
    --install-docker) INSTALL_DOCKER=1 ;;
    --security-updates) SECURITY_UPDATES=1 ;;
    --yes) ASSUME_YES=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) die "option inconnue : $1" ;;
  esac
  shift
done

# ------------------------------------------------------------------ source : dépôt cloné → image construite ici
SRC_DIR=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd || echo /nonexistent)
BUILD=0
if [ "${IMAGE_SET:-0}" != 1 ] && [ "${NO_BUILD:-0}" != 1 ] && [ -f "$SRC_DIR/Dockerfile" ] && [ -f "$SRC_DIR/apps/api/package.json" ]; then
  BUILD=1
  GSM_IMAGE=gsm-local
  if [ "$VERSION" = latest ]; then
    VERSION="src-$(git -C "$SRC_DIR" rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M)"
  fi
fi

# ------------------------------------------------------------------ système
ETC=${GSM_ETC:-/etc}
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

# Automatic security updates of the host (opt-in): unattended-upgrades on Debian/Ubuntu, dnf-automatic on Red Hat.
enable_security_updates() {
  case "$OS_FAMILY" in
    debian)
      DEBIAN_FRONTEND=noninteractive apt-get install -y unattended-upgrades >/dev/null || die "installation de unattended-upgrades impossible"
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

# ------------------------------------------------------------------ prérequis
[ "$(id -u)" = 0 ] || [ "${GSM_TEST:-0}" = 1 ] || die "lancez l'installation en root (sudo)."
if ! command -v docker >/dev/null 2>&1; then
  [ "$INSTALL_DOCKER" = 1 ] || die "Docker est requis. Relancez avec --install-docker pour l'installer (script officiel get.docker.com)."
  curl -fsSL https://get.docker.com | sh
fi
docker info >/dev/null 2>&1 || die "Docker est installé mais ne répond pas (service arrêté ?)."
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 est requis (paquet docker-compose-plugin)."
command -v curl >/dev/null 2>&1 || die "curl est requis."

[ "${SECURITY_UPDATES:-0}" = 1 ] && enable_security_updates

# Host tools used by the agent: restic (backups), zstd (log archives), ClamAV on request.
install_host_tools() {
  want="restic zstd"; [ "$WITH_AV" = 1 ] && want="$want clamav"
  missing=; for t in $want; do b=$t; [ "$t" = clamav ] && b=clamscan; command -v "$b" >/dev/null 2>&1 || missing="$missing $t"; done
  [ -z "$missing" ] && return 0
  case "$OS_FAMILY" in
    debian) DEBIAN_FRONTEND=noninteractive apt-get install -y $missing >/dev/null 2>&1 || warn "Installation de$missing impossible : les sauvegardes et archives en dépendent." ;;
    rhel) dnf install -y $missing >/dev/null 2>&1 || warn "Installation de$missing impossible (activez EPEL pour restic)." ;;
    *) warn "Installez à la main :$missing" ;;
  esac
  for t in $missing; do b=$t; [ "$t" = clamav ] && b=clamscan; command -v "$b" >/dev/null 2>&1 && ok "Outil installé : $t"; done
  [ "$WITH_AV" = 1 ] && command -v freshclam >/dev/null 2>&1 && (freshclam >/dev/null 2>&1 &)
  return 0
}
install_host_tools

# ------------------------------------------------------------------ serveur secondaire : agent seul, relié au panneau
# The agent calls the panel (outbound HTTPS only, nothing to open here). The token comes from the
# environment or a hidden prompt, never from the command line, and is only written to agent.env (600).
if [ -n "$JOIN_URL" ]; then
  case "$JOIN_URL" in https://*|http://127.0.0.1*|http://localhost*) ;; *) die "--join attend l'adresse https:// du panneau principal" ;; esac
  JOIN_URL=${JOIN_URL%/}
  JOIN_TOKEN=${GSM_JOIN_TOKEN:-}
  if [ -z "$JOIN_TOKEN" ] && [ -t 0 ]; then printf 'Jeton du serveur (affiché une fois par le panneau) : '; stty -echo 2>/dev/null || true; read -r JOIN_TOKEN; stty echo 2>/dev/null || true; echo; fi
  case "$JOIN_TOKEN" in gsmsrv_*) ;; *) die "jeton absent : GSM_JOIN_TOKEN='gsmsrv_…' sh install.sh --join $JOIN_URL" ;; esac
  GSM_AGENT_BIN=${GSM_AGENT_BIN:-/usr/local/bin/gsm-agent}
  SYSTEMD_DIR=${GSM_SYSTEMD_DIR:-/etc/systemd/system}
  mkdir -p "$GSM_DATA" "$(dirname "$GSM_AGENT_BIN")"; chmod 700 "$GSM_DATA"
  printf 'header = "Authorization: Bearer %s"\n' "$JOIN_TOKEN" | curl -fsS --config - -o "$GSM_AGENT_BIN.new" "$JOIN_URL/api/agent/binary" \
    || { rm -f "$GSM_AGENT_BIN.new"; die "téléchargement de l'agent depuis $JOIN_URL impossible (adresse, jeton ou pare-feu)"; }
  install -m 755 "$GSM_AGENT_BIN.new" "$GSM_AGENT_BIN"; rm -f "$GSM_AGENT_BIN.new"
  ok "Agent téléchargé depuis le panneau ($($GSM_AGENT_BIN -version))."
  umask 077
  [ -f "$GSM_DATA/secrets.env" ] || printf 'AGENT_REPO_PASSWORD=%s\nMARIADB_ROOT_PASSWORD=%s\n' "$(rand 40)" "$(rand 32)" > "$GSM_DATA/secrets.env"
  sec() { sed -n "s/^$1=//p" "$GSM_DATA/secrets.env"; }
  cat > "$GSM_DATA/agent.env" <<EOJ
AGENT_PANEL_URL=$JOIN_URL
AGENT_PANEL_TOKEN=$JOIN_TOKEN
AGENT_REPO_PASSWORD=$(sec AGENT_REPO_PASSWORD)
GSM_DATA=$GSM_DATA
AGENT_MARIADB_CONTAINER=gsm-mariadb
AGENT_MARIADB_ROOT_PASSWORD=$(sec MARIADB_ROOT_PASSWORD)
EOJ
  printf 'MARIADB_ROOT_PASSWORD=%s\nMARIADB_AUTO_UPGRADE=1\n' "$(sec MARIADB_ROOT_PASSWORD)" > "$GSM_DATA/mariadb.env"
  umask 022
  if [ "$WITH_MARIADB" = 1 ] && ! docker ps -a --format '{{.Names}}' | grep -qx gsm-mariadb; then
    # Same settings as stack.mariadb.yml; on Coolify's network so that the sites of this server reach it [P-1].
    net=; docker network inspect coolify >/dev/null 2>&1 && net="--network coolify"
    mkdir -p "$GSM_DATA/mariadb"
    docker run -d --name gsm-mariadb --restart unless-stopped --memory 512m $net --env-file "$GSM_DATA/mariadb.env" \
      -v "$GSM_DATA/mariadb:/var/lib/mysql" mariadb:11.4 --innodb-buffer-pool-size=128M --max-connections=150 --performance-schema=OFF \
      --skip-name-resolve --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci >/dev/null || die "démarrage de MariaDB impossible"
    ok "MariaDB démarrée pour les sites de ce serveur."
  fi
  mkdir -p "$SYSTEMD_DIR"
  cat > "$SYSTEMD_DIR/gsm-agent.service" <<EOU
[Unit]
Description=GSM agent (secondary server, joined to $JOIN_URL)
After=docker.service network-online.target
Wants=docker.service network-online.target

[Service]
EnvironmentFile=$GSM_DATA/agent.env
ExecStart=$GSM_AGENT_BIN
Restart=always
RestartSec=5
MemoryMax=96M
# The sites come first: the agent and everything it starts (backups, scans, archives) get a small
# share of CPU and disk when the machine is busy.
Nice=10
CPUWeight=20
IOWeight=20

[Install]
WantedBy=multi-user.target
EOU
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    systemctl daemon-reload && systemctl enable --now gsm-agent >/dev/null 2>&1 && ok "Agent démarré : ce serveur apparaît « connecté » dans la page Serveurs du panneau." \
      || warn "L'agent ne démarre pas (journalctl -u gsm-agent)."
  else
    warn "systemd absent : démarrez l'agent avec « set -a; . $GSM_DATA/agent.env; $GSM_AGENT_BIN »."
  fi
  printf '{ "role": "secondary", "panel": "%s", "joined_at": "%s", "mariadb": %s }\n' "$JOIN_URL" "$(date -u +%FT%TZ)" "$([ "$WITH_MARIADB" = 1 ] && echo true || echo false)" > "$GSM_DATA/install.json"
  say ""
  ok "Serveur secondaire prêt. Pour le retirer : systemctl disable --now gsm-agent; docker rm -f gsm-mariadb (les données restent dans $GSM_DATA)."
  exit 0
fi

COOLIFY=0
if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx coolify || [ -d /data/coolify/source ]; then
  COOLIFY=1; ok "Coolify détecté : installation côte à côte (réseau, ports et données séparés)."
fi
if [ "$COOLIFY" = 1 ] && [ -n "$DOMAIN" ]; then BIND=127.0.0.1; fi   # published by Coolify's proxy, not on a public port

# Listening sockets read from /proc (no dependency on ss or netstat): state 0A = LISTEN, port in hex.
port_busy() { hex=$(printf '%04X' "$1"); cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v p=":$hex" '$4 == "0A" && substr($2, length($2) - 4) == p { f = 1 } END { exit !f }'; }
EXISTING=0; [ -f "$GSM_DATA/install.json" ] && EXISTING=1
if [ "$EXISTING" = 1 ]; then
  prev_port=$(sed -n 's/.*"port": *\([0-9]*\).*/\1/p' "$GSM_DATA/install.json")
  prev_domain=$(sed -n 's/.*"domain": *"\([^"]*\)".*/\1/p' "$GSM_DATA/install.json")
  [ "$PORT" = 8090 ] && [ -n "$prev_port" ] && PORT=$prev_port
  [ -z "$DOMAIN" ] && DOMAIN=$prev_domain
  grep -q '"mariadb": *false' "$GSM_DATA/install.json" && WITH_MARIADB=0
  grep -q '"dns": *true' "$GSM_DATA/install.json" && WITH_DNS=1
  [ -z "$NAMESERVERS" ] && NAMESERVERS=$(sed -n 's/.*"nameservers": *"\([^"]*\)".*/\1/p' "$GSM_DATA/install.json")
  [ -z "$DNS_IP" ] && DNS_IP=$(sed -n 's/.*"dns_ip": *"\([^"]*\)".*/\1/p' "$GSM_DATA/install.json")
fi
if [ "$WITH_DNS" = 1 ]; then
  [ -n "$NAMESERVERS" ] || die "--with-dns demande --nameservers ns1.exemple.ci,ns2.exemple.ci (noms qui pointent vers ce serveur)"
  [ -n "$DNS_IP" ] || DNS_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
  [ -n "$DNS_IP" ] || die "adresse publique introuvable : précisez --dns-ip"
  port_busy 53 && warn "Le port 53 est déjà ouvert sur une adresse de ce serveur (souvent le résolveur local) : le DNS sera publié sur $DNS_IP uniquement."
fi
if [ -f "$GSM_HOME/stack.env" ]; then die "GSM est déjà installé dans $GSM_HOME. Utilisez « gsm update » ou « gsm uninstall »."; fi
port_busy "$PORT" && die "le port $PORT est déjà utilisé. Choisissez-en un autre : --port 8091"
if [ "$EXISTING" = 1 ] && grep -q '"mail": *true' "$GSM_DATA/install.json" && [ "$WITH_MAIL" = 0 ]; then
  WITH_MAIL=1; MAIL_HOSTNAME=${MAIL_HOSTNAME:-$(sed -n 's/.*"mail_hostname": *"\([^"]*\)".*/\1/p' "$GSM_DATA/install.json")}
fi
if [ "$WITH_MAIL" = 1 ]; then
  [ -n "$MAIL_HOSTNAME" ] || die "--with-mail demande --mail-hostname (ex. mail.exemple.ci, avec un enregistrement A vers ce serveur)."
  for p in 25 465 587 993; do port_busy $p && die "le port $p (messagerie) est déjà utilisé sur ce serveur."; done
  warn "Messagerie : les ports 25/465/587/993 seront ouverts. Le proxy de Cloudflare ne relaie pas le courrier :"
  warn "l'adresse IP de ce serveur sera publique. Un serveur dédié à la messagerie est recommandé."
  warn "Vérifiez aussi que votre hébergeur autorise le port 25 sortant et configurez le PTR (DNS inverse) sur $MAIL_HOSTNAME."
fi
if [ "$EXISTING" = 1 ] && grep -q '"webmail": *true' "$GSM_DATA/install.json"; then WITH_WEBMAIL=1; fi
if [ "$WITH_WEBMAIL" = 1 ]; then
  [ "$WITH_MAIL" = 1 ] || die "--with-webmail demande --with-mail."
  docker network inspect coolify >/dev/null 2>&1 || warn "Webmail : réseau « coolify » absent ; publiez 127.0.0.1:8092 avec votre propre proxy (webmail.$MAIL_HOSTNAME)."
fi

# ------------------------------------------------------------------ fichiers du programme
mkdir -p "$GSM_HOME" "$GSM_DATA/postgres" "$GSM_DATA/backups"
chmod 700 "$GSM_DATA"
here=$(cd "$(dirname "$0")" 2>/dev/null && pwd || echo .)
for f in stack.yml stack.coolify.yml stack.mail.yml stack.mariadb.yml stack.dns.yml mail-directory.sql gsm; do
  if [ -f "$here/$f" ]; then cp "$here/$f" "$GSM_HOME/$f"
  else curl -fsSL "$GSM_SOURCE/$f" -o "$GSM_HOME/$f" || die "téléchargement de $f impossible"; fi
done
install -m 755 "$GSM_HOME/gsm" "$GSM_BIN"
# Terminal tool images are built from tools/ (gsm tools-build).
[ -d "$here/../tools" ] && { rm -rf "$GSM_HOME/tools"; cp -r "$here/../tools" "$GSM_HOME/tools"; }

# ------------------------------------------------------------------ secrets (créés une fois, conservés pour toujours)
if [ -f "$GSM_DATA/secrets.env" ]; then
  ok "Données existantes trouvées dans $GSM_DATA : reprise (mêmes secrets, mêmes comptes, même configuration)."
else
  [ "$EXISTING" = 1 ] && die "$GSM_DATA/install.json existe mais secrets.env manque : les données chiffrées seraient illisibles. Restaurez secrets.env."
  umask 077
  cat > "$GSM_DATA/secrets.env" <<EOF
# Ne jamais modifier ni perdre : sans APP_KEY, les mots de passe stockés deviennent illisibles.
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
cat > "$GSM_HOME/stack.env" <<EOF
GSM_HOME=$GSM_HOME
GSM_DATA=$GSM_DATA
GSM_IMAGE=$GSM_IMAGE
GSM_SOURCE_DIR=$( [ "$BUILD" = 1 ] && echo "$SRC_DIR" )
GSM_VERSION=$VERSION
GSM_MARIADB=$WITH_MARIADB
GSM_DNS=$WITH_DNS
GSM_DNS_IP=$DNS_IP
GSM_PORT=$PORT
GSM_BIND=$BIND
GSM_DOMAIN=$DOMAIN
GSM_COOLIFY=$COOLIFY
GSM_MAIL=$WITH_MAIL
MAIL_HOSTNAME=$MAIL_HOSTNAME
COMPOSE_PROFILES=$([ "$WITH_WEBMAIL" = 1 ] && echo webmail)
EOF
for k in MAIL_RO_PASSWORD AGENT_TOKEN AGENT_REPO_PASSWORD MARIADB_ROOT_PASSWORD PDNS_API_KEY STALWART_MASTER_PASSWORD; do   # added by later versions
  grep -q "^$k=" "$GSM_DATA/secrets.env" || echo "$k=$(rand 40)" >> "$GSM_DATA/secrets.env"
done
# Settings of the panel itself; edit then « gsm restart ». Not overwritten by updates.
[ -f "$GSM_HOME/gsm.env" ] || cat > "$GSM_HOME/gsm.env" <<EOF
PUBLIC_URL=$PUBLIC_URL
ORCHESTRATOR=$([ -n "$COOLIFY_URL" ] && [ -n "$COOLIFY_TOKEN" ] && echo coolify || echo fake)
COOLIFY_URL=$COOLIFY_URL
COOLIFY_TOKEN=$COOLIFY_TOKEN
SMTP_URL=
MAIL_FROM=
DNS_TARGET=$( [ -n "$DNS_IP" ] && echo "$DNS_IP" )
MAIL_HOSTNAME=$MAIL_HOSTNAME
EOF

# Mail tools (export / import / Sieve) use a Stalwart master account; webmail link shown in the panel.
if [ "$WITH_MAIL" = 1 ]; then
  mkdir -p "$GSM_DATA/mail-work" "$GSM_DATA/webmail"
  { chown 1000:1000 "$GSM_DATA/mail-work" && chmod 700 "$GSM_DATA/mail-work"; } 2>/dev/null || true   # the panel runs as "node" (uid 1000) in its image
  grep -q '^STALWART_MASTER_USER=' "$GSM_HOME/gsm.env" || echo "STALWART_MASTER_USER=gsm-master" >> "$GSM_HOME/gsm.env"
  if [ "$WITH_WEBMAIL" = 1 ] && ! grep -q '^MAIL_WEBMAIL_URL=' "$GSM_HOME/gsm.env"; then echo "MAIL_WEBMAIL_URL=https://webmail.$MAIL_HOSTNAME" >> "$GSM_HOME/gsm.env"; fi
fi

# ------------------------------------------------------------------ démarrage
export GSM_HOME GSM_BIN
if [ "$BUILD" = 1 ]; then
  say "Construction de l'image depuis les sources ($SRC_DIR, version $VERSION) : quelques minutes la première fois…"
  docker build -q -t "$GSM_IMAGE:$VERSION" "$SRC_DIR" >/dev/null || die "construction de l'image impossible (voir ci-dessus). Rien n'a été démarré."
  ok "Image construite : $GSM_IMAGE:$VERSION"
else
  say "Téléchargement et démarrage (image $GSM_IMAGE:$VERSION)…"
fi
dc() { if [ "$WITH_MAIL" = 1 ]; then set -- -f "$GSM_HOME/stack.mail.yml" "$@"; fi
       if [ "$WITH_MARIADB" = 1 ]; then set -- -f "$GSM_HOME/stack.mariadb.yml" "$@"; fi
       if [ "$WITH_DNS" = 1 ]; then set -- -f "$GSM_HOME/stack.dns.yml" "$@"; fi
       if [ "$COOLIFY" = 1 ] && [ -n "$DOMAIN" ]; then set -- -f "$GSM_HOME/stack.coolify.yml" "$@"; fi
       docker compose -p gsm -f "$GSM_HOME/stack.yml" --env-file "$GSM_HOME/stack.env" --env-file "$GSM_DATA/secrets.env" "$@"; }
if [ "$BUILD" = 1 ]; then dc pull -q postgres 2>/dev/null || true
else dc pull -q 2>/dev/null || warn "Téléchargement des images impossible : utilisation des images locales."; fi

# ------------------------------------------------------------------ agent serveur (service systemd, socket local)
GSM_AGENT_BIN=${GSM_AGENT_BIN:-/usr/local/bin/gsm-agent}
SYSTEMD_DIR=${GSM_SYSTEMD_DIR:-/etc/systemd/system}
AGENT_OK=0
install_agent() {
  cid=$(docker create "$GSM_IMAGE:$VERSION" 2>/dev/null) || { warn "Agent : image introuvable, agent non installé."; return 0; }
  mkdir -p "$(dirname "$GSM_AGENT_BIN")"
  docker cp "$cid:/app/bin/gsm-agent" "$GSM_AGENT_BIN.new" >/dev/null 2>&1 || true
  docker rm "$cid" >/dev/null 2>&1 || true
  [ -s "$GSM_AGENT_BIN.new" ] || { rm -f "$GSM_AGENT_BIN.new"; warn "Agent : binaire absent de l'image, agent non installé (fonctions serveur en simulation)."; return 0; }
  install -m 755 "$GSM_AGENT_BIN.new" "$GSM_AGENT_BIN"; rm -f "$GSM_AGENT_BIN.new"
  sec() { sed -n "s/^$1=//p" "$GSM_DATA/secrets.env"; }
  umask 077
  cat > "$GSM_DATA/agent.env" <<EOA
AGENT_SOCKET=/run/gsm/agent.sock
AGENT_TOKEN=$(sec AGENT_TOKEN)
AGENT_REPO_PASSWORD=$(sec AGENT_REPO_PASSWORD)
GSM_DATA=$GSM_DATA
AGENT_PANEL_POSTGRES=gsm-postgres-1
AGENT_MARIADB_CONTAINER=gsm-mariadb
AGENT_MARIADB_ROOT_PASSWORD=$(sec MARIADB_ROOT_PASSWORD)
EOA
  umask 022
  mkdir -p "$SYSTEMD_DIR"
  cat > "$SYSTEMD_DIR/gsm-agent.service" <<EOU
[Unit]
Description=GSM host agent (backups, files, WP-CLI, monitoring)
After=docker.service
Wants=docker.service

[Service]
EnvironmentFile=$GSM_DATA/agent.env
ExecStart=$GSM_AGENT_BIN
Restart=always
RestartSec=3
MemoryMax=96M
# The sites come first: the agent and everything it starts (backups, scans, archives) get a small
# share of CPU and disk when the machine is busy.
Nice=10
CPUWeight=20
IOWeight=20

[Install]
WantedBy=multi-user.target
EOU
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    systemctl daemon-reload && systemctl enable --now gsm-agent >/dev/null 2>&1 && systemctl restart gsm-agent
    i=0; while [ $i -lt 20 ] && [ ! -S /run/gsm/agent.sock ]; do i=$((i + 1)); sleep 0.5; done
    if [ -S /run/gsm/agent.sock ]; then AGENT_OK=1; ok "Agent serveur démarré ($($GSM_AGENT_BIN -version))."; else warn "Agent : le service ne démarre pas (journalctl -u gsm-agent)."; fi
  else
    warn "Agent installé ($GSM_AGENT_BIN) mais systemd absent : démarrez-le avec « set -a; . $GSM_DATA/agent.env; $GSM_AGENT_BIN »."
  fi
}
install_agent
# The panel uses the real agent only when it is running; otherwise it stays in simulation.
sed -i '/^AGENT_SOCKET=/d' "$GSM_HOME/gsm.env"
[ "$AGENT_OK" = 1 ] && echo "AGENT_SOCKET=/run/gsm/agent.sock" >> "$GSM_HOME/gsm.env"
[ "$WITH_MARIADB" = 1 ] && mkdir -p "$GSM_DATA/mariadb"
# Local DNS: the panel reaches its API on the gsm network; the name servers are shown to clients.
sed -i '/^PDNS_URL=/d; /^GSM_NAMESERVERS=/d' "$GSM_HOME/gsm.env"
if [ "$WITH_DNS" = 1 ]; then
  mkdir -p "$GSM_DATA/pdns"
  printf 'PDNS_URL=http://gsm-pdns:8081\nGSM_NAMESERVERS=%s\n' "$NAMESERVERS" >> "$GSM_HOME/gsm.env"
fi
dc up -d
i=0; until curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; do
  i=$((i + 1)); [ $i -gt 120 ] && { dc logs --tail 50 gsm >&2 || true; die "le panneau ne démarre pas (journaux ci-dessus). Rien n'a été supprimé : corrigez puis « gsm start »."; }
  sleep 1
done
health=$(curl -fsS "http://127.0.0.1:$PORT/healthz")
ok "Panneau en ligne : $health"

# ------------------------------------------------------------------ messagerie : rôle en lecture seule pour Stalwart
if [ "$WITH_MAIL" = 1 ]; then
  mkdir -p "$GSM_DATA/stalwart"
  ro=$(sed -n 's/^MAIL_RO_PASSWORD=//p' "$GSM_DATA/secrets.env")
  dc exec -T postgres psql -q -v ON_ERROR_STOP=1 -v ro_password="$ro" -U gsm -d gsm < "$GSM_HOME/mail-directory.sql" >/dev/null \
    || die "création du rôle de lecture pour la messagerie impossible"
  ok "Messagerie : rôle gsm_mail_ro créé (lecture des boîtes uniquement)."
fi

# ------------------------------------------------------------------ premier administrateur (première installation seulement)
ADMIN_PASSWORD=
if [ "$EXISTING" = 0 ]; then
  if [ -z "$ADMIN_EMAIL" ]; then
    if [ -t 0 ] && [ "$ASSUME_YES" = 0 ]; then printf 'E-mail du premier administrateur : '; read -r ADMIN_EMAIL; fi
    [ -n "$ADMIN_EMAIL" ] || ADMIN_EMAIL="admin@$(hostname -d 2>/dev/null || echo localhost)"
  fi
  ADMIN_PASSWORD=$(rand 20)
  dc exec -T -e ADMIN_EMAIL="$ADMIN_EMAIL" -e ADMIN_PASSWORD="$ADMIN_PASSWORD" gsm node apps/api/dist/seed.js >/dev/null
fi

schema=$(printf '%s' "$health" | sed -n 's/.*"schema":\([0-9]*\).*/\1/p')
appv=$(printf '%s' "$health" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
first=$(sed -n 's/.*"installed_at": *"\([^"]*\)".*/\1/p' "$GSM_DATA/install.json" 2>/dev/null || true)
cat > "$GSM_DATA/install.json" <<EOF
{ "version": "$appv", "schema": ${schema:-0}, "installed_at": "${first:-$(date -u +%FT%TZ)}", "updated_at": "$(date -u +%FT%TZ)",
  "port": $PORT, "domain": "$DOMAIN", "coolify": $([ "$COOLIFY" = 1 ] && echo true || echo false), "home": "$GSM_HOME",
  "mail": $([ "$WITH_MAIL" = 1 ] && echo true || echo false), "mail_hostname": "$MAIL_HOSTNAME", "webmail": $([ "$WITH_WEBMAIL" = 1 ] && echo true || echo false),
  "mariadb": $([ "$WITH_MARIADB" = 1 ] && echo true || echo false), "agent": $([ "$AGENT_OK" = 1 ] && echo true || echo false),
  "dns": $([ "$WITH_DNS" = 1 ] && echo true || echo false), "nameservers": "$NAMESERVERS", "dns_ip": "$DNS_IP" }
EOF

say ""
ok "Installation terminée."
say "  Adresse      : ${DOMAIN:+https://$DOMAIN  (via le proxy de Coolify)  }http://$BIND:$PORT"
if [ -n "$ADMIN_PASSWORD" ]; then
  say "  Administrateur : $ADMIN_EMAIL"
  say "  Mot de passe   : $ADMIN_PASSWORD   (affiché une seule fois — la double authentification sera demandée)"
else
  say "  Reprise des données : comptes et configuration inchangés (version $appv, schéma $schema)."
fi
if grep -q '^ORCHESTRATOR=fake' "$GSM_HOME/gsm.env"; then
  warn "  Mode simulation : aucun site n'est réellement déployé tant que Coolify n'est pas relié."
  warn "  Renseignez COOLIFY_URL et COOLIFY_TOKEN dans $GSM_HOME/gsm.env, mettez ORCHESTRATOR=coolify, puis « gsm restart »."
fi
if [ "$WITH_MAIL" = 1 ]; then
  say "  Messagerie   : $MAIL_HOSTNAME — annuaire SQL de Stalwart (administration locale : http://127.0.0.1:8091) :"
  say "     base PostgreSQL « gsm » sur l'hôte « postgres », utilisateur gsm_mail_ro (mot de passe : MAIL_RO_PASSWORD dans $GSM_DATA/secrets.env)"
  say '     queryLogin        : SELECT name, secret, description, type FROM gsm_mail_accounts WHERE name = $1 AND active = true'
  say '     queryRecipient    : SELECT a.name FROM gsm_mail_accounts a WHERE a.active = true AND (a.name = $1 OR a.name IN (SELECT e.name FROM gsm_mail_emails e WHERE e.address = $1))'
  say '     queryMemberOf     : SELECT member_of FROM gsm_mail_group_members WHERE name = $1'
  say '     queryEmailAliases : SELECT address FROM gsm_mail_emails WHERE name = $1'
  say "     puis renseignez STALWART_URL et STALWART_TOKEN dans $GSM_HOME/gsm.env et « gsm restart »."
  say "     Export, import, répondeur et filtres : créez dans Stalwart le compte gsm-master avec la permission"
  say "     « impersonate » (sans double authentification), mot de passe STALWART_MASTER_PASSWORD de $GSM_DATA/secrets.env."
  [ "$WITH_WEBMAIL" = 1 ] && say "     Webmail : https://webmail.$MAIL_HOSTNAME (enregistrement DNS A vers ce serveur ; domaine par défaut de SnappyMail : IMAP stalwart:993, SMTP stalwart:465)."
fi
say "  Commandes    : gsm status | gsm update | gsm backup | gsm uninstall [--purge]"
