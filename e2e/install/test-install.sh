#!/bin/sh
# Install / uninstall / reinstall scenarios, run against the real scripts (deploy/install.sh, deploy/navirack, deploy/gsm)
# with a simulated docker (e2e/install/docker) that runs PostgreSQL 16 and the built app as local processes.
#   FAKE_APP_0_1_0=<older build>  FAKE_APP_0_2_0=<current build>  sh e2e/install/test-install.sh
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
T=${T:-/tmp/gsmtest}
export GSM_HOME=$T/opt GSM_DATA=$T/data GSM_BIN=$T/bin/navirack FAKE_STATE=$T/state GSM_FINAL_BACKUP_DIR=$T/final GSM_TEST=1
# Former names (migration test) and the data link: inside the test tree, never the real /opt/gsm or /var/lib/navirack.
export NAVIRACK_LEGACY_HOME=$T/legacy-gsm NAVIRACK_DATA_LINK=$T/navirack-data-link
export PATH="$ROOT/e2e/install:$T/bin:$PATH" FAKE_PG_PORT=5440
export FAKE_APP_0_1_0=${FAKE_APP_0_1_0:-/tmp/gsm-old} FAKE_APP_0_2_0=${FAKE_APP_0_2_0:-$ROOT}
PORT=8095 B=http://127.0.0.1:8095 J=$T/cookies
SCHEMA=$(sed -n 's/.*SCHEMA_VERSION = \([0-9]*\).*/\1/p' "$ROOT/apps/api/src/db/index.ts")
pass=0 fail=0
check() { if eval "$2"; then pass=$((pass + 1)); printf '  \033[32m✓\033[0m %s\n' "$1"; else fail=$((fail + 1)); printf '  \033[31m✗ %s\033[0m\n' "$1"; fi; }
step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
api() { curl -s -b "$J" -c "$J" -H 'content-type: application/json' "$@"; }
login() { rm -f "$J"; api -X POST "$B/api/auth/login" -d "{\"email\":\"$1\",\"password\":\"$2\"}" | grep -q '"id"'; }
export GSM_ALLOW_NO_DOMAIN=1  # test machines: no DNS
install() { sh "$ROOT/deploy/install.sh" --port $PORT --yes "$@" > "$T/install.out" 2>&1; }
pw_from_output() { sed -n 's/.*Mot de passe   : \([A-Za-z0-9]*\).*/\1/p' "$T/install.out"; }
cleanup() { [ -d "$T" ] && cp "$T"/*.out /tmp/keep/ 2>/dev/null; [ -f "$GSM_HOME/stack.env" ] && navirack uninstall --purge --yes-delete-all-data --no-final-backup >/dev/null 2>&1; pkill -f "apps/api/dist/server.js" 2>/dev/null; su postgres -s /bin/sh -c "/usr/lib/postgresql/16/bin/pg_ctl -D $GSM_DATA/postgres -m fast stop" >/dev/null 2>&1; rm -rf "$T"; mkdir -p "$T/bin" "$T/final"; }
cleanup; [ -n "${STOP_AFTER:-}" ] || true
# Host agent: real Go binary (built here when Go is available), installed into the test tree.
export GSM_AGENT_BIN=$T/agent/navirack-agent GSM_SYSTEMD_DIR=$T/systemd
if command -v go >/dev/null 2>&1; then (cd "$ROOT/agent" && CGO_ENABLED=0 go build -o /tmp/gsm-agent-test . ) && export FAKE_AGENT_BIN=/tmp/gsm-agent-test; fi

step "1. Installation neuve (version 0.1.0, Coolify présent)"
mkdir -p $T/etc && printf 'ID=debian\nVERSION_ID="13"\n' > $T/etc/os-release
printf '#!/bin/sh\necho "$@" >> %s/apt-calls\n' "$T" > $T/bin/apt-get && chmod +x $T/bin/apt-get
GSM_ETC=$T/etc FAKE_COOLIFY=1 install --version 0.1.0 --admin-email ops@exemple.ci --security-updates --with-dns --nameservers ns1.exemple.ci,ns2.exemple.ci --dns-ip 203.0.113.10; rc=$?
check "install.sh se termine sans erreur" "[ $rc = 0 ]"
check "agent serveur extrait de l'image : binaire, réglages privés (600) avec le jeton du panneau, service systemd" "[ -x $GSM_AGENT_BIN ] && $GSM_AGENT_BIN -version | grep -q '^[0-9]' && [ \"\$(stat -c %a $GSM_DATA/agent.env)\" = 600 ] && grep -q \"^AGENT_TOKEN=\$(sed -n 's/^AGENT_TOKEN=//p' $GSM_DATA/secrets.env)\$\" $GSM_DATA/agent.env && grep -q 'ExecStart=$GSM_AGENT_BIN' $GSM_SYSTEMD_DIR/navirack-agent.service"
check "agent non démarré (pas de systemd ici) : le panneau reste en simulation" "! grep -q '^AGENT_SOCKET=' $GSM_HOME/gsm.env && grep -q '\"agent\": false' $GSM_DATA/install.json"
check "base MariaDB partagée prévue pour les sites" "grep -q 'stack.mariadb.yml' $FAKE_STATE/calls && grep -q 'GSM_MARIADB=1' $GSM_HOME/stack.env && grep -q '^MARIADB_ROOT_PASSWORD=' $GSM_DATA/secrets.env"
check "lancé depuis le dépôt : image construite sur le serveur, source retenue pour les mises à jour" "grep -q 'docker build -q -t gsm-local:0.1.0' $FAKE_STATE/calls && grep -q 'GSM_IMAGE=gsm-local' $GSM_HOME/stack.env && grep -q 'GSM_SOURCE_DIR=$ROOT' $GSM_HOME/stack.env"
check "DNS du serveur : PowerDNS publié sur l'adresse publique seulement, clé d'API secrète, serveurs de noms transmis au panneau" "grep -q 'stack.dns.yml' $FAKE_STATE/calls && grep -q 'GSM_DNS_IP=203.0.113.10' $GSM_HOME/stack.env && grep -q '^PDNS_API_KEY=' $GSM_DATA/secrets.env && grep -q 'GSM_NAMESERVERS=ns1.exemple.ci,ns2.exemple.ci' $GSM_HOME/gsm.env && grep -q 'DNS_TARGET=203.0.113.10' $GSM_HOME/gsm.env && grep -q '\"dns\": true' $GSM_DATA/install.json"
check "système Debian détecté" "grep -q 'famille Debian' $T/install.out"
check "mises à jour de sécurité automatiques activées (option)" "grep -q 'install -y unattended-upgrades' $T/apt-calls && grep -q 'Unattended-Upgrade \"1\"' $T/etc/apt/apt.conf.d/20auto-upgrades"
check "Coolify détecté, cohabitation annoncée" "grep -q 'Coolify détecté' $T/install.out"
check "moteur natif par défaut (sans Coolify), plus de mode simulation annoncé pour lui" "grep -q '^ORCHESTRATOR=native' $GSM_HOME/gsm.env && grep -q 'GSM_ENGINE=native' $GSM_HOME/stack.env && ! grep -q 'aucun site n.est réellement déployé' $T/install.out"
check "80/443 libres : proxy GSM démarré (réseau des sites, configuration Traefik limitée à gsm.managed=true), choix noté" "grep -q 'docker network inspect gsm-edge' $FAKE_STATE/calls && grep -q 'docker run -d --name gsm-proxy' $FAKE_STATE/calls && grep -q 'gsm.managed' $GSM_DATA/proxy/traefik.yml && grep -q 'AGENT_PROXY_MODE=gsm' $GSM_DATA/agent.env && grep -q '\"proxy\": \"gsm\"' $GSM_DATA/install.json"
check "panneau en ligne" "curl -fs $B/healthz >/dev/null"
PW=$(pw_from_output)
check "mot de passe administrateur affiché une fois" "[ -n \"$PW\" ]"
check "connexion de l'administrateur" "login ops@exemple.ci $PW"
check "commande navirack installée, gsm en lien vers elle" "[ -x $GSM_BIN ] && [ \"\$(readlink $T/bin/gsm)\" = $GSM_BIN ]"
check "secrets à part, lisibles par root seul" "[ \"\$(stat -c %a $GSM_DATA/secrets.env)\" = 600 ] && grep -q '^APP_KEY=' $GSM_DATA/secrets.env"
$GSM_BIN validate > $T/validate.out 2>&1; R=$(ls $GSM_DATA/validation-*.txt 2>/dev/null | head -1)
check "navirack validate : rapport privé (600), sections et résumé, aucun secret" "[ -n \"$R\" ] && [ \"\$(stat -c %a $R)\" = 600 ] && grep -q '== Panneau et agent' $R && grep -q '^\[OK\] Panneau' $R && grep -q '^Résumé : ' $R && ! grep -qF \"\$(sed -n 's/^AGENT_TOKEN=//p' $GSM_DATA/secrets.env)\" $R && ! grep -qF \"\$(sed -n 's/^APP_KEY=//p' $GSM_DATA/secrets.env)\" $R"
check "Coolify non touché (aucun appel sur ses conteneurs ni son réseau)" "! grep -E 'coolify' $FAKE_STATE/calls | grep -vq 'ps --format'"

step "2. Données de travail"
PLAN=$(api "$B/api/plans" | sed -n 's/^\[{"id":\([0-9]*\).*/\1/p')
api -X POST "$B/api/clients" -d "{\"name\":\"Imprimerie Koné\",\"plan_id\":$PLAN,\"owner\":{\"name\":\"Awa\",\"email\":\"awa@kone.ci\"}}" > $T/client.json
CID=$(sed -n 's/.*"client":{"id":\([0-9]*\).*/\1/p' $T/client.json)
api -X POST "$B/api/sites" -d "{\"client_id\":$CID,\"name\":\"Catalogue\",\"runtime_pack\":\"php\",\"mode\":\"git\",\"git_repo\":\"https://github.com/exemple/catalogue.git\",\"git_branch\":\"main\"}" > $T/site.json
EID=$(sed -n 's/.*"environment":{"id":\([0-9]*\).*/\1/p' $T/site.json)
sleep 3
SECRET1=$(api "$B/api/environments/$EID/webhook" | sed -n 's/.*"secret":"\([^"]*\)".*/\1/p')
check "client et site créés" "[ -n \"$CID\" ] && [ -n \"$EID\" ]"
check "secret de webhook (chiffré en base) lisible" "[ -n \"$SECRET1\" ]"
navirack backup > $T/backup.out 2>&1
check "navirack backup produit une sauvegarde" "ls $GSM_DATA/backups/gsm-*.sql.gz >/dev/null 2>&1"

step "3. Désinstallation : refus puis conservation des données"
echo n | navirack uninstall > $T/u0.out 2>&1; rc=$?
check "réponse « non » : rien n'est fait" "[ $rc != 0 ] && [ -f $GSM_HOME/stack.env ] && curl -fs $B/healthz >/dev/null"
echo o | navirack uninstall > $T/u1.out 2>&1; rc=$?
check "réponse « oui » : désinstallé" "[ $rc = 0 ]"
check "programmes et commandes retirés (navirack, lien gsm)" "[ ! -d $GSM_HOME ] && [ ! -e $GSM_BIN ] && [ ! -e $T/bin/gsm ]"
check "agent retiré (binaire, service), ses réglages gardés avec les données" "[ ! -e $GSM_AGENT_BIN ] && [ ! -e $GSM_SYSTEMD_DIR/navirack-agent.service ] && [ -f $GSM_DATA/agent.env ]"
check "panneau arrêté" "! curl -fs $B/healthz >/dev/null"
check "données conservées (base, secrets, sauvegardes)" "[ -f $GSM_DATA/postgres/PG_VERSION ] && [ -f $GSM_DATA/secrets.env ] && ls $GSM_DATA/backups/*.sql.gz >/dev/null"
KEY_BEFORE=$(grep APP_KEY $GSM_DATA/secrets.env)

step "4. Réinstallation avec une version plus récente (0.2.0) : reprise directe"
FAKE_COOLIFY=1 install --version 0.2.0; rc=$?
check "install.sh se termine sans erreur" "[ $rc = 0 ]"
check "reprise annoncée, aucun nouvel administrateur" "grep -q 'reprise' $T/install.out && ! grep -q 'Mot de passe   :' $T/install.out"
check "même port retrouvé sans le redonner" "grep -q 'GSM_PORT=$PORT' $GSM_HOME/stack.env"
check "version 0.2.0, schéma migré ($SCHEMA)" "curl -fs $B/healthz | grep -q '\"version\":\"0.2.0\",\"schema\":$SCHEMA'"
check "ancien mot de passe administrateur toujours valable" "login ops@exemple.ci $PW"
check "client et site retrouvés" "api $B/api/clients | grep -q 'Imprimerie Koné' && api $B/api/sites | grep -q Catalogue"

check "secrets identiques, données chiffrées toujours lisibles" "[ \"\$(grep APP_KEY $GSM_DATA/secrets.env)\" = \"$KEY_BEFORE\" ] && api $B/api/environments/$EID/webhook | grep -q \"$SECRET1\""

step "4b. Serveur secondaire (--join) : agent seul, relié au panneau"
SRV=$(api -X POST "$B/api/servers" -d '{"name":"VPS secondaire"}')
STOK=$(printf '%s' "$SRV" | sed -n 's/.*"token":"\(gsmsrv_[^"]*\)".*/\1/p')
GSM_JOIN_TOKEN=bad sh "$ROOT/deploy/install.sh" --join "$B" > $T/join-bad.out 2>&1; rc=$?
check "jeton invalide : refus clair" "[ $rc != 0 ] && grep -q 'jeton absent' $T/join-bad.out"
GSM_DATA=$T/sec GSM_AGENT_BIN=$T/sec-bin/navirack-agent GSM_SYSTEMD_DIR=$T/sec-systemd NAVIRACK_JOIN_TOKEN="$STOK" sh "$ROOT/deploy/install.sh" --join "$B" --no-mariadb > $T/join.out 2>&1; rc=$?
check "agent téléchargé depuis le panneau avec le jeton du serveur, réglages privés (600), jeton absent de la ligne de commande" "[ $rc = 0 ] && [ -x $T/sec-bin/navirack-agent ] && [ \"\$(stat -c %a $T/sec/agent.env)\" = 600 ] && grep -q '^AGENT_PANEL_TOKEN=$STOK' $T/sec/agent.env && grep -q 'AGENT_PANEL_URL=$B' $T/sec/agent.env && ! grep -q '$STOK' $T/sec-systemd/navirack-agent.service"
check "clé du panneau épinglée : l'agent n'exécute que les ordres signés" "grep -q '^AGENT_PANEL_KEY=[A-Za-z0-9_-]\\{43\\}$' $T/sec/agent.env"
check "serveur secondaire décrit, sans panneau ni base locale" "grep -q '\"role\": \"secondary\"' $T/sec/install.json && [ ! -f $T/sec/stack.env ]"

check "journal du serveur : reprise schéma 3 → $SCHEMA" "grep -q 'Reprise des données existantes : schéma 3 → $SCHEMA' $FAKE_STATE/gsm.log"
check "installation déjà présente : seconde installation refusée" "! sh $ROOT/deploy/install.sh --yes --port 8096 >/dev/null 2>&1"

step "4c. Installation antérieure au nom Navirack (gsm) : migration sans perte"
L=$NAVIRACK_LEGACY_HOME
mv "$GSM_HOME" "$L" && sed -i "s|^GSM_HOME=.*|GSM_HOME=$L|" "$L/stack.env"
rm -f "$GSM_BIN" "$T/bin/gsm"; cp "$ROOT/deploy/gsm" "$T/bin/gsm"     # what "gsm update" of a former version installs
mv "$GSM_AGENT_BIN" "$T/agent/gsm-agent"
sed -e 's/^Description=Navirack /Description=GSM /' -e "s|^ExecStart=.*|ExecStart=$T/agent/gsm-agent|" "$GSM_SYSTEMD_DIR/navirack-agent.service" > "$GSM_SYSTEMD_DIR/gsm-agent.service"
rm -f "$GSM_SYSTEMD_DIR/navirack-agent.service"
gsm status > $T/mig1.out 2>&1; rc=$?
check "ancienne commande gsm : installe navirack depuis les sources et lui passe la main" "[ $rc = 0 ] && [ -x $GSM_BIN ] && grep -q 'Panneau en ligne' $T/mig1.out"
check "programmes déplacés vers le nouveau dossier, lien à l'ancien emplacement, panneau toujours en ligne" "[ -f $GSM_HOME/stack.env ] && [ -L $L ] && grep -q '^GSM_HOME=$GSM_HOME\$' $GSM_HOME/stack.env && curl -fs $B/healthz >/dev/null"
check "agent sous son ancien nom signalé" "grep -q 'navirack migrate' $T/mig1.out"
navirack migrate > $T/mig2.out 2>&1; rc=$?
check "agent renommé : service navirack-agent avec les mêmes réglages, binaire déplacé, lien gsm-agent" "[ $rc = 0 ] && [ ! -e $GSM_SYSTEMD_DIR/gsm-agent.service ] && grep -q 'ExecStart=$GSM_AGENT_BIN\$' $GSM_SYSTEMD_DIR/navirack-agent.service && grep -q 'EnvironmentFile=$GSM_DATA/agent.env' $GSM_SYSTEMD_DIR/navirack-agent.service && grep -q '^Description=Navirack ' $GSM_SYSTEMD_DIR/navirack-agent.service && [ -x $GSM_AGENT_BIN ] && [ ! -L $GSM_AGENT_BIN ] && [ -L $T/agent/gsm-agent ]"
check "commande gsm devenue un lien vers navirack, avec un rappel du nouveau nom" "[ \"\$(readlink $T/bin/gsm)\" = $GSM_BIN ] && gsm version 2>&1 | grep -q 'désormais'"
check "données jamais déplacées, lien du nouveau chemin vers elles, comptes et clients intacts" "[ \"\$(readlink $NAVIRACK_DATA_LINK)\" = $GSM_DATA ] && [ -f $GSM_DATA/secrets.env ] && login ops@exemple.ci $PW && api $B/api/clients | grep -q 'Imprimerie Koné'"
navirack migrate > $T/mig3.out 2>&1; rc=$?
check "migration rejouée : rien ne change" "[ $rc = 0 ] && [ -L $L ] && [ -f $GSM_HOME/stack.env ] && [ -f $GSM_SYSTEMD_DIR/navirack-agent.service ]"

step "5. Mise à jour vers une version défaillante : retour automatique"
export FAKE_APP_9_9_9=$T/broken-app; mkdir -p $T/broken-app/apps/api/dist; echo 'process.exit(1)' > $T/broken-app/apps/api/dist/server.js
navirack update 9.9.9 > $T/update.out 2>&1; rc=$?
check "mise à jour refusée (échec signalé)" "[ $rc != 0 ] && grep -q 'retour à 0.2.0' $T/update.out"
check "version 0.2.0 rétablie et en ligne, données intactes" "curl -fs $B/healthz | grep -q '0.2.0' && login ops@exemple.ci $PW && api $B/api/clients | grep -q 'Imprimerie Koné'"

check "sauvegarde d'avant mise à jour gardée à part, programmes remis, aucun retour en attente" "ls $GSM_DATA/backups/pre-update/gsm-0.2.0-*.sql.gz >/dev/null 2>&1 && grep -q '^GSM_VERSION=0.2.0' $GSM_HOME/stack.env && grep -q '^GSM_PREVIOUS_VERSION=$' $GSM_HOME/stack.env && cmp -s $GSM_DATA/backups/pre-update/programs/stack.yml $GSM_HOME/stack.yml"

step "5b. Mise à jour réussie pendant une opération, puis retour arrière (navirack rollback)"
export FAKE_APP_0_2_1=$FAKE_APP_0_2_0
psql -q -h localhost -p 5440 -U gsm -d gsm -c "insert into operations (kind, status, started_at) values ('platform-backup', 'running', now())" >/dev/null
GSM_UPDATE_WAIT=0 navirack update 0.2.1 > $T/update2.out 2>&1; rc=$?
check "opération en cours signalée avant l'arrêt du panneau" "grep -q 'opération(s) en cours' $T/update2.out"
check "mise à jour 0.2.0 → 0.2.1 réussie, retour possible annoncé" "[ $rc = 0 ] && curl -fs $B/healthz | grep -q '\"version\":\"0.2.1\"' && grep -q '^GSM_PREVIOUS_VERSION=0.2.0' $GSM_HOME/stack.env && grep -q 'navirack rollback' $T/update2.out"
sleep 2
check "opération coupée par la mise à jour close comme interrompue (la file n'est plus bloquée)" "psql -h localhost -p 5440 -U gsm -d gsm -tAc \"select status from operations where kind='platform-backup' and error like 'Interr%'\" | grep -q failed"
login ops@exemple.ci $PW
api -X POST "$B/api/clients" -d "{\"name\":\"Client après mise à jour\",\"plan_id\":$PLAN,\"owner\":{\"name\":\"Ali\",\"email\":\"ali@apres.ci\"}}" >/dev/null
# Objects added by a newer version that point at existing tables must not block the restore.
psql -q -h localhost -p 5440 -U gsm -d gsm -c "create table newer_feature (client_id int references clients(id)); create view newer_view as select id from clients" >/dev/null
navirack rollback < /dev/null > $T/rb0.out 2>&1; rc=$?
check "navirack rollback sans confirmation : refus, rien ne change" "[ $rc != 0 ] && curl -fs $B/healthz | grep -q '0.2.1'"
echo o | navirack rollback > $T/rb.out 2>&1; rc=$?
check "retour à 0.2.0 avec les données d'avant la mise à jour" "[ $rc = 0 ] && curl -fs $B/healthz | grep -q '\"version\":\"0.2.0\"' && login ops@exemple.ci $PW && api $B/api/clients | grep -q 'Imprimerie Koné' && ! api $B/api/clients | grep -q 'Client après mise à jour'"
check "objets de la version plus récente retirés, données du jour exportées avant le retour" "! psql -h localhost -p 5440 -U gsm -d gsm -tAc \"select 1 from pg_tables where tablename='newer_feature'\" | grep -q 1 && gunzip -c \$(ls -1t $GSM_DATA/backups/gsm-*.sql.gz | head -1) | grep -q 'Client après mise à jour'"
navirack rollback > $T/rb2.out 2>&1; rc=$?
check "un seul retour possible" "[ $rc != 0 ] && grep -q 'aucune mise à jour à annuler' $T/rb2.out"

step "6. Protection contre le retour à une version plus ancienne"
psql -q -h localhost -p 5440 -U gsm -d gsm -c "update gsm_meta set value='99' where key='schema_version'" >/dev/null
navirack restart > $T/r.out 2>&1; rc=$?
check "démarrage refusé sur des données plus récentes" "[ $rc != 0 ] && grep -q 'version plus récente' $FAKE_STATE/gsm.log"
psql -q -h localhost -p 5440 -U gsm -d gsm -c "update gsm_meta set value='$SCHEMA' where key='schema_version'" >/dev/null
navirack start > /dev/null 2>&1
check "redémarre une fois les données compatibles" "curl -fs $B/healthz >/dev/null"

step "7. Suppression totale : confirmation obligatoire"
navirack uninstall --purge < /dev/null > $T/p0.out 2>&1; rc=$?
check "sans confirmation : refus, rien supprimé" "[ $rc != 0 ] && [ -d $GSM_DATA/postgres ] && curl -fs $B/healthz >/dev/null"
if command -v script >/dev/null; then
  printf 'supprimer\n' | script -qec "navirack uninstall --purge --no-final-backup" /dev/null > $T/p1.out 2>&1
  check "mot de confirmation erroné (terminal) : refus" "[ -d $GSM_DATA/postgres ] && grep -q 'Annulé' $T/p1.out"
fi
navirack uninstall --purge --yes-delete-all-data > $T/p2.out 2>&1; rc=$?
check "confirmation explicite : suppression faite" "[ $rc = 0 ]"
check "données, programmes, commandes et anciens liens supprimés" "[ ! -d $GSM_DATA ] && [ ! -d $GSM_HOME ] && [ ! -e $GSM_BIN ] && [ ! -e $T/bin/gsm ] && [ ! -L $NAVIRACK_LEGACY_HOME ] && [ ! -L $NAVIRACK_DATA_LINK ]"
check "dernier export conservé hors du dossier supprimé" "ls $GSM_FINAL_BACKUP_DIR/gsm-final-*.sql.gz >/dev/null 2>&1 && gunzip -c $GSM_FINAL_BACKUP_DIR/gsm-final-*.sql.gz | grep -q 'Imprimerie Koné'"
check "panneau arrêté" "! curl -fs $B/healthz >/dev/null"

step "8. Réinstallation après suppression : installation neuve"
install --version 0.2.0 --admin-email nouveau@exemple.ci; rc=$?
PW2=$(pw_from_output)
check "nouvelle installation, nouvel administrateur" "[ $rc = 0 ] && [ -n \"$PW2\" ] && login nouveau@exemple.ci $PW2"
check "aucune donnée de l'ancienne installation" "! api $B/api/clients | grep -q 'Imprimerie Koné' && ! login ops@exemple.ci $PW"

step "9. Port occupé et proxy Coolify"
navirack uninstall --purge --yes-delete-all-data --no-final-backup >/dev/null 2>&1
python3 -m http.server 8097 --bind 127.0.0.1 >/dev/null 2>&1 & HP=$!; sleep 1
sh "$ROOT/deploy/install.sh" --port 8097 --version 0.2.0 --yes > $T/busy.out 2>&1; rc=$?
check "port occupé détecté avant toute installation" "[ $rc != 0 ] && grep -q 'déjà utilisé' $T/busy.out && [ ! -d $GSM_HOME ]"
kill $HP
: > $FAKE_STATE/calls
GSM_TEST_BUSY_PORTS="80 443" FAKE_COOLIFY=1 install --version 0.2.0 --domain panel.exemple.ci; rc=$?
check "avec un domaine : publié par le proxy Coolify, port local seulement" "[ $rc = 0 ] && grep -q 'GSM_BIND=127.0.0.1' $GSM_HOME/stack.env && grep -q 'stack.coolify.yml' $FAKE_STATE/calls"
check "80/443 tenus par le proxy de Coolify : interconnexion, pas de gsm-proxy" "grep -q 'GSM_PROXY=coolify' $GSM_HOME/stack.env && grep -q 'AGENT_PROXY_MODE=coolify' $GSM_DATA/agent.env && ! grep -q 'name gsm-proxy' $FAKE_STATE/calls"

step "10. Messagerie complète (--with-mail)"
navirack uninstall --purge --yes-delete-all-data --no-final-backup >/dev/null 2>&1
sh "$ROOT/deploy/install.sh" --port $PORT --version 0.2.0 --yes --with-mail > $T/mail0.out 2>&1; rc=$?
check "nom du serveur de messagerie exigé" "[ $rc != 0 ] && grep -q 'mail-hostname' $T/mail0.out"
install --version 0.2.0 --with-mail --mail-hostname mail.exemple.ci; rc=$?
check "installation avec messagerie, avertissements IP et port 25" "[ $rc = 0 ] && grep -q 'Cloudflare' $T/install.out && grep -q 'port 25 sortant' $T/install.out"
check "pile de messagerie ajoutée" "grep -q 'stack.mail.yml' $FAKE_STATE/calls && grep -q 'GSM_MAIL=1' $GSM_HOME/stack.env"
check "rôle de lecture : lit les vues des boîtes" "psql -tA -h localhost -p 5440 -U gsm_mail_ro -d gsm -c 'select count(*) from gsm_mail_accounts' >/dev/null 2>&1"
check "rôle de lecture : aucun accès au reste (utilisateurs, secrets)" "! psql -tA -h localhost -p 5440 -U gsm_mail_ro -d gsm -c 'select * from users' >/dev/null 2>&1"
echo o | navirack uninstall >/dev/null 2>&1
install --version 0.2.0; rc=$?
check "réinstallation : messagerie et son nom retrouvés sans les redonner" "[ $rc = 0 ] && grep -q 'GSM_MAIL=1' $GSM_HOME/stack.env && grep -q 'MAIL_HOSTNAME=mail.exemple.ci' $GSM_HOME/stack.env"
navirack uninstall --purge --yes-delete-all-data --no-final-backup > $T/pm.out 2>&1
check "suppression totale : les boîtes mail sont annoncées dans l'avertissement" "grep -q 'boîtes mail' $T/pm.out"
step "11. Serveur perdu : reconstruction depuis le kit de reprise"
install --version 0.2.0 --admin-email ancien@exemple.ci; rc=$?
PWA=$(pw_from_output)
login ancien@exemple.ci "$PWA"
PLAN=$(api $B/api/plans | sed -n 's/^\[{"id":\([0-9]*\).*/\1/p')
api -X POST "$B/api/clients" -d "{\"name\":\"Garage Bamba\",\"plan_id\":$PLAN,\"owner\":{\"name\":\"Moussa\",\"email\":\"moussa@bamba.ci\"}}" >/dev/null
# Stub restic: the "repository" is a directory holding what the agent's panel snapshot contains.
mkdir -p $T/repo && pg_dump -Fc -h localhost -p 5440 -U gsm gsm > $T/repo/gsm.dump && cp $GSM_DATA/secrets.env $T/repo/secrets.env
cat > $T/bin/restic <<EOS
#!/bin/sh
[ "\$RESTIC_PASSWORD" = mot-de-passe-du-depot ] || { echo "wrong password" >&2; exit 1; }
case "\$1" in snapshots) [ -s "\$RESTIC_REPOSITORY/gsm.dump" ] ;; dump) for a; do f=\$a; done; cat "\$RESTIC_REPOSITORY\$f" ;; *) exit 1 ;; esac
EOS
chmod +x $T/bin/restic
printf 'GSM — kit de reprise\nRESTIC_REPOSITORY=%s\nRESTIC_PASSWORD=mot-de-passe-du-depot\n' "$T/repo" > $T/kit.txt
OLDKEY=$(grep '^APP_KEY=' $GSM_DATA/secrets.env)
navirack uninstall --purge --yes-delete-all-data --no-final-backup >/dev/null 2>&1
install --version 0.2.0 --admin-email nouveau@exemple.ci; rc=$?
check "nouveau serveur installé (autres secrets, sans les données)" "[ $rc = 0 ] && ! grep -q \"$OLDKEY\" $GSM_DATA/secrets.env && ! login ancien@exemple.ci \"$PWA\""
navirack restore-platform --kit $T/kit.txt < /dev/null > $T/rp0.out 2>&1; rc=$?
check "sans confirmation : refus, rien remplacé" "[ $rc != 0 ] && login nouveau@exemple.ci \"$(pw_from_output)\""
printf 'RESTIC_REPOSITORY=%s\nRESTIC_PASSWORD=faux\n' "$T/repo" > $T/badkit.txt
navirack restore-platform --kit $T/badkit.txt --yes > $T/rp1.out 2>&1; rc=$?
check "kit incorrect : refus clair" "[ $rc != 0 ] && grep -q 'aucune sauvegarde du panneau' $T/rp1.out"
navirack restore-platform --kit $T/kit.txt --yes > $T/rp2.out 2>&1; rc=$?
check "reprise : panneau en ligne avec les anciens comptes, clients et clés" "[ $rc = 0 ] && curl -fs $B/healthz >/dev/null && grep -q \"$OLDKEY\" $GSM_DATA/secrets.env && login ancien@exemple.ci \"$PWA\" && api $B/api/clients | grep -q 'Garage Bamba'"
check "reprise : secrets remplacés gardés à côté, restauration des sites tentée" "[ -f $GSM_DATA/secrets.env.avant-reprise ] && grep -q 'Sites non restaurés\\|Restauration des sites lancée' $T/rp2.out"

[ -n "${KEEP:-}" ] || cleanup; [ -n "${STOP_AFTER:-}" ] || true

printf '\n%s réussis, %s en échec\n' "$pass" "$fail"
[ "$fail" = 0 ]
