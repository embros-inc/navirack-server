#!/bin/sh
# Installation du gestionnaire de sites mutualisé (GSM), à côté de Coolify ou seul.
#   curl -fsSL <url>/install.sh | sudo sh
#   sudo sh install.sh [--domain panel.exemple.ci] [--port 8090] [--version 0.2.0] [--admin-email moi@exemple.ci]
#                      [--coolify-url http://ip:8000 --coolify-token <jeton d'API Coolify>]
# Si des données existent déjà (désinstallation avec conservation), elles sont reprises telles quelles.
set -eu

GSM_HOME=${GSM_HOME:-/opt/gsm}
GSM_DATA=${GSM_DATA:-/var/lib/gsm}
GSM_BIN=${GSM_BIN:-/usr/local/bin/gsm}
GSM_IMAGE=${GSM_IMAGE:-ghcr.io/gsm-panel/gsm}      # [à définir] image publiée par la CI du dépôt
GSM_SOURCE=${GSM_SOURCE:-https://raw.githubusercontent.com/gsm-panel/gsm/main/deploy}  # [à définir]
VERSION=${GSM_VERSION:-latest}
PORT=8090 BIND=0.0.0.0 DOMAIN= ADMIN_EMAIL= ASSUME_YES=0 INSTALL_DOCKER=0 COOLIFY_URL=${COOLIFY_URL:-} COOLIFY_TOKEN=${COOLIFY_TOKEN:-}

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
    --image) GSM_IMAGE=$2; shift ;;
    --coolify-url) COOLIFY_URL=$2; shift ;;
    --coolify-token) COOLIFY_TOKEN=$2; shift ;;
    --install-docker) INSTALL_DOCKER=1 ;;
    --yes) ASSUME_YES=1 ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) die "option inconnue : $1" ;;
  esac
  shift
done

# ------------------------------------------------------------------ prérequis
[ "$(id -u)" = 0 ] || [ "${GSM_TEST:-0}" = 1 ] || die "lancez l'installation en root (sudo)."
if ! command -v docker >/dev/null 2>&1; then
  [ "$INSTALL_DOCKER" = 1 ] || die "Docker est requis. Relancez avec --install-docker pour l'installer (script officiel get.docker.com)."
  curl -fsSL https://get.docker.com | sh
fi
docker info >/dev/null 2>&1 || die "Docker est installé mais ne répond pas (service arrêté ?)."
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 est requis (paquet docker-compose-plugin)."
command -v curl >/dev/null 2>&1 || die "curl est requis."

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
fi
if [ -f "$GSM_HOME/stack.env" ]; then die "GSM est déjà installé dans $GSM_HOME. Utilisez « gsm update » ou « gsm uninstall »."; fi
port_busy "$PORT" && die "le port $PORT est déjà utilisé. Choisissez-en un autre : --port 8091"

# ------------------------------------------------------------------ fichiers du programme
mkdir -p "$GSM_HOME" "$GSM_DATA/postgres" "$GSM_DATA/backups"
chmod 700 "$GSM_DATA"
here=$(cd "$(dirname "$0")" 2>/dev/null && pwd || echo .)
for f in stack.yml stack.coolify.yml gsm; do
  if [ -f "$here/$f" ]; then cp "$here/$f" "$GSM_HOME/$f"
  else curl -fsSL "$GSM_SOURCE/$f" -o "$GSM_HOME/$f" || die "téléchargement de $f impossible"; fi
done
install -m 755 "$GSM_HOME/gsm" "$GSM_BIN"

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
EOF
  umask 022
fi

PUBLIC_URL="http://$(hostname -f 2>/dev/null || hostname):$PORT"; [ -n "$DOMAIN" ] && PUBLIC_URL="https://$DOMAIN"
cat > "$GSM_HOME/stack.env" <<EOF
GSM_HOME=$GSM_HOME
GSM_DATA=$GSM_DATA
GSM_IMAGE=$GSM_IMAGE
GSM_VERSION=$VERSION
GSM_PORT=$PORT
GSM_BIND=$BIND
GSM_DOMAIN=$DOMAIN
GSM_COOLIFY=$COOLIFY
EOF
# Settings of the panel itself; edit then « gsm restart ». Not overwritten by updates.
[ -f "$GSM_HOME/gsm.env" ] || cat > "$GSM_HOME/gsm.env" <<EOF
PUBLIC_URL=$PUBLIC_URL
ORCHESTRATOR=$([ -n "$COOLIFY_URL" ] && [ -n "$COOLIFY_TOKEN" ] && echo coolify || echo fake)
COOLIFY_URL=$COOLIFY_URL
COOLIFY_TOKEN=$COOLIFY_TOKEN
SMTP_URL=
MAIL_FROM=
DNS_TARGET=
EOF

# ------------------------------------------------------------------ démarrage
export GSM_HOME GSM_BIN
say "Téléchargement et démarrage (image $GSM_IMAGE:$VERSION)…"
dc() { if [ "$COOLIFY" = 1 ] && [ -n "$DOMAIN" ]; then set -- -f "$GSM_HOME/stack.coolify.yml" "$@"; fi
       docker compose -p gsm -f "$GSM_HOME/stack.yml" --env-file "$GSM_HOME/stack.env" --env-file "$GSM_DATA/secrets.env" "$@"; }
dc pull -q 2>/dev/null || warn "Téléchargement des images impossible : utilisation des images locales."
dc up -d
i=0; until curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; do
  i=$((i + 1)); [ $i -gt 120 ] && { dc logs --tail 50 gsm >&2 || true; die "le panneau ne démarre pas (journaux ci-dessus). Rien n'a été supprimé : corrigez puis « gsm start »."; }
  sleep 1
done
health=$(curl -fsS "http://127.0.0.1:$PORT/healthz")
ok "Panneau en ligne : $health"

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
  "port": $PORT, "domain": "$DOMAIN", "coolify": $([ "$COOLIFY" = 1 ] && echo true || echo false), "home": "$GSM_HOME" }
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
say "  Commandes    : gsm status | gsm update | gsm backup | gsm uninstall [--purge]"
