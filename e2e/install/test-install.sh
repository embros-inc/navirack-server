#!/bin/sh
# Install / uninstall / reinstall scenarios, run against the real scripts (deploy/install.sh, deploy/navirack)
# with a simulated docker (e2e/install/docker) that runs PostgreSQL 16 and the built app as local processes.
#   FAKE_APP_0_1_0=<older build>  FAKE_APP_0_2_0=<current build>  sh e2e/install/test-install.sh
# The older build must come from before the rename to Navirack (scenario 12 installs it with its own GSM_* install.sh
# and --with-mail): the parent of commit 73e8359 ("Rename every remaining gsm name…") fits. A build of the last
# release (git worktree add /tmp/v1 v1.0.0) checks the release → current upgrade path instead (scenario 12 then fails).
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
T=${T:-/tmp/navirack-test}
export NAVIRACK_HOME=$T/opt NAVIRACK_DATA=$T/data NAVIRACK_BIN=$T/bin/navirack FAKE_STATE=$T/state NAVIRACK_FINAL_BACKUP_DIR=$T/final NAVIRACK_TEST=1
# Former names (migration test) and the data link: inside the test tree, never the real /opt/gsm or /var/lib/navirack.
export NAVIRACK_LEGACY_HOME=$T/legacy-gsm NAVIRACK_DATA_LINK=$T/navirack-data-link
export PATH="$ROOT/e2e/install:$T/bin:$PATH" FAKE_PG_PORT=5440
export FAKE_APP_0_1_0=${FAKE_APP_0_1_0:-/tmp/navirack-old} FAKE_APP_0_2_0=${FAKE_APP_0_2_0:-$ROOT}
PORT=8095 B=http://127.0.0.1:8095 J=$T/cookies
SCHEMA=$(sed -n 's/.*SCHEMA_VERSION = \([0-9]*\).*/\1/p' "$ROOT/apps/api/src/db/index.ts")
# Schema of the older build (3 for a build from before schema versioning, which has no SCHEMA_VERSION line).
OLD_SCHEMA=$(sed -n 's/.*SCHEMA_VERSION = \([0-9]*\).*/\1/p' "$FAKE_APP_0_1_0/apps/api/src/db/index.ts" 2>/dev/null); OLD_SCHEMA=${OLD_SCHEMA:-3}
pass=0 fail=0
check() { if eval "$2"; then pass=$((pass + 1)); printf '  \033[32m✓\033[0m %s\n' "$1"; else fail=$((fail + 1)); printf '  \033[31m✗ %s\033[0m\n' "$1"; fi; }
step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
api() { curl -s -b "$J" -c "$J" -H 'content-type: application/json' "$@"; }
login() { rm -f "$J"; api -X POST "$B/api/auth/login" -d "{\"email\":\"$1\",\"password\":\"$2\"}" | grep -q '"id"'; }
export NAVIRACK_ALLOW_NO_DOMAIN=1  # test machines: no DNS
install() { sh "$ROOT/deploy/install.sh" --port $PORT --yes "$@" > "$T/install.out" 2>&1; }
# Administrator password of the last install: shown as is (older versions), or chosen here through the one-time
# link the installer prints (cached per install output, since the link works once).
pw_from_output() {
  p=$(sed -n 's/.*Mot de passe   : \([A-Za-z0-9]*\)   (affiché.*/\1/p' "$T/install.out")
  [ -n "$p" ] && { printf '%s' "$p"; return 0; }
  tok=$(sed -n 's/.*\/setup#\([A-Z0-9-]*\).*/\1/p' "$T/install.out" | head -n 1)
  if [ -n "$tok" ]; then # first-run assistant: the code gives the account, once
    cache="$T/pw-$tok"; [ -f "$cache" ] && { cat "$cache"; return 0; }
    p="Choisi-$tok"
    mail=$(curl -s -H 'content-type: application/json' -X POST "$B/api/auth/setup/check" -d "{\"code\":\"$tok\"}" | sed -n 's/.*"email":"\([^"]*\)".*/\1/p')
    curl -s -H 'content-type: application/json' -X POST "$B/api/auth/setup" -d "{\"code\":\"$tok\",\"name\":\"Admin\",\"email\":\"${mail:-admin@exemple.ci}\",\"password\":\"$p\"}" | grep -q '"ok":true' && printf '%s' "$p" > "$cache" && printf '%s' "$p"
    return 0
  fi
  tok=$(sed -n 's/.*\/set-password#\([A-Za-z0-9_-]*\).*/\1/p' "$T/install.out" | head -n 1)
  [ -n "$tok" ] || return 0
  cache="$T/pw-$tok"; [ -f "$cache" ] && { cat "$cache"; return 0; }
  p="Choisi-$(printf '%s' "$tok" | cut -c1-12)"
  curl -s -H 'content-type: application/json' -X POST "$B/api/auth/password-link" -d "{\"token\":\"$tok\",\"password\":\"$p\"}" | grep -q '"ok":true' && printf '%s' "$p" > "$cache" && printf '%s' "$p"
}
cleanup() { [ -d "$T" ] && cp "$T"/*.out /tmp/keep/ 2>/dev/null; [ -f "$NAVIRACK_HOME/stack.env" ] && navirack uninstall --purge --yes-delete-all-data --no-final-backup >/dev/null 2>&1; pkill -f "apps/api/dist/server.js" 2>/dev/null; su postgres -s /bin/sh -c "/usr/lib/postgresql/16/bin/pg_ctl -D $NAVIRACK_DATA/postgres -m fast stop" >/dev/null 2>&1; rm -rf "$T"; mkdir -p "$T/bin" "$T/final"; }
cleanup; [ -n "${STOP_AFTER:-}" ] || true
# Host agent: real Go binary (built here when Go is available), installed into the test tree.
export NAVIRACK_AGENT_BIN=$T/agent/navirack-agent NAVIRACK_SYSTEMD_DIR=$T/systemd
if command -v go >/dev/null 2>&1; then (cd "$ROOT/agent" && CGO_ENABLED=0 go build -o /tmp/navirack-agent-test . ) && export FAKE_AGENT_BIN=/tmp/navirack-agent-test; fi

step "1. Installation neuve (version 0.1.0, Coolify présent)"
mkdir -p $T/etc && printf 'ID=debian\nVERSION_ID="13"\n' > $T/etc/os-release
printf '#!/bin/sh\necho "$@" >> %s/apt-calls\n' "$T" > $T/bin/apt-get && chmod +x $T/bin/apt-get
NAVIRACK_ETC=$T/etc FAKE_COOLIFY=1 install --version 0.1.0 --admin-email ops@exemple.ci --security-updates --with-dns --nameservers ns1.exemple.ci,ns2.exemple.ci --dns-ip 203.0.113.10; rc=$?
check "install.sh se termine sans erreur" "[ $rc = 0 ]"
check "agent serveur extrait de l'image : binaire, réglages privés (600) avec le jeton du panneau, service systemd" "[ -x $NAVIRACK_AGENT_BIN ] && $NAVIRACK_AGENT_BIN -version | grep -q '^[0-9]' && [ \"\$(stat -c %a $NAVIRACK_DATA/agent.env)\" = 600 ] && grep -q \"^AGENT_TOKEN=\$(sed -n 's/^AGENT_TOKEN=//p' $NAVIRACK_DATA/secrets.env)\$\" $NAVIRACK_DATA/agent.env && grep -q 'ExecStart=$NAVIRACK_AGENT_BIN' $NAVIRACK_SYSTEMD_DIR/navirack-agent.service"
check "agent non démarré (pas de systemd ici) : le panneau reste en simulation" "! grep -q '^AGENT_SOCKET=' $NAVIRACK_HOME/navirack.env && grep -q '\"agent\": false' $NAVIRACK_DATA/install.json"
check "base MariaDB partagée prévue pour les sites" "grep -q 'stack.mariadb.yml' $FAKE_STATE/calls && grep -q 'NAVIRACK_MARIADB=1' $NAVIRACK_HOME/stack.env && grep -q '^MARIADB_ROOT_PASSWORD=' $NAVIRACK_DATA/secrets.env"
check "lancé depuis le dépôt : image construite sur le serveur, source retenue pour les mises à jour" "grep -q 'docker build.* -t navirack-local:0.1.0' $FAKE_STATE/calls && grep -q 'NAVIRACK_IMAGE=navirack-local' $NAVIRACK_HOME/stack.env && grep -q 'NAVIRACK_SOURCE_DIR=$ROOT' $NAVIRACK_HOME/stack.env"
check "DNS du serveur : PowerDNS publié sur l'adresse publique seulement, clé d'API secrète, serveurs de noms transmis au panneau" "grep -q 'stack.dns.yml' $FAKE_STATE/calls && grep -q 'NAVIRACK_DNS_IP=203.0.113.10' $NAVIRACK_HOME/stack.env && grep -q '^PDNS_API_KEY=' $NAVIRACK_DATA/secrets.env && grep -q 'NAVIRACK_NAMESERVERS=ns1.exemple.ci,ns2.exemple.ci' $NAVIRACK_HOME/navirack.env && grep -q 'DNS_TARGET=203.0.113.10' $NAVIRACK_HOME/navirack.env && grep -q '\"dns\": true' $NAVIRACK_DATA/install.json"
check "système Debian détecté" "grep -q 'famille Debian' $T/install.out"
check "mises à jour de sécurité automatiques activées (option)" "grep -q 'install -y unattended-upgrades' $T/apt-calls && grep -q 'Unattended-Upgrade \"1\"' $T/etc/apt/apt.conf.d/20auto-upgrades"
check "Coolify détecté, cohabitation annoncée" "grep -q 'Coolify détecté' $T/install.out"
check "moteur natif par défaut (sans Coolify), plus de mode simulation annoncé pour lui" "grep -q '^ORCHESTRATOR=native' $NAVIRACK_HOME/navirack.env && grep -q 'NAVIRACK_ENGINE=native' $NAVIRACK_HOME/stack.env && ! grep -q 'aucun site n.est réellement déployé' $T/install.out"
check "80/443 libres : proxy Navirack démarré (réseau des sites, configuration Traefik limitée aux sites gérés), choix noté" "grep -q 'docker network inspect navirack-edge' $FAKE_STATE/calls && grep -q 'docker run -d --name navirack-proxy' $FAKE_STATE/calls && grep -q 'navirack.managed' $NAVIRACK_DATA/proxy/traefik.yml && ! grep -qi gsm $NAVIRACK_DATA/proxy/traefik.yml $NAVIRACK_DATA/proxy/run.sh && grep -q 'AGENT_PROXY_MODE=navirack' $NAVIRACK_DATA/agent.env && grep -q '\"proxy\": \"navirack\"' $NAVIRACK_DATA/install.json"
check "panneau en ligne" "curl -fs $B/healthz >/dev/null"
check "premier démarrage : l'assistant attend le code d'installation, un code perdu se remplace" "curl -s $B/api/auth/setup | grep -q '\"pending\":true' && grep -q \"code d'installation : [2-9A-Z-]\{14\}\" $T/install.out"
OLDCODE=$(sed -n 's/.*\/setup#\([A-Z0-9-]*\).*/\1/p' "$T/install.out" | head -n 1)
navirack setup-code > $T/code.out 2>&1; NEWCODE=$(sed -n 's/.*\/setup#\([A-Z0-9-]*\).*/\1/p' $T/code.out)
check "navirack setup-code : nouveau code, l'ancien est refusé" "[ -n \"$NEWCODE\" ] && [ \"$NEWCODE\" != \"$OLDCODE\" ] && curl -s -H 'content-type: application/json' -X POST $B/api/auth/setup/check -d '{\"code\":\"$OLDCODE\"}' | grep -q error"
sed -i "s/$OLDCODE/$NEWCODE/g" $T/install.out
PW=$(pw_from_output)
check "assistant refermé après la création du compte" "curl -s $B/api/auth/setup | grep -q '\"pending\":false' && ! navirack setup-code >/dev/null 2>&1"
check "mot de passe administrateur affiché une fois (ou lien pour le choisir)" "[ -n \"$PW\" ]"
check "connexion de l'administrateur" "login ops@exemple.ci $PW"
check "commande navirack installée, plus aucune commande gsm" "[ -x $NAVIRACK_BIN ] && [ ! -e $T/bin/gsm ]"
check "plus aucun ancien nom : projet navirack, réglages navirack.env, image navirack-local" "grep -q 'docker compose -p navirack ' $FAKE_STATE/calls && ! grep -q 'compose -p gsm ' $FAKE_STATE/calls && [ -f $NAVIRACK_HOME/navirack.env ] && [ ! -e $NAVIRACK_HOME/gsm.env ] && ! grep -q '^GSM_' $NAVIRACK_HOME/stack.env $NAVIRACK_HOME/navirack.env $NAVIRACK_DATA/agent.env && grep -q 'AGENT_SOCKET=/run/navirack/\\|^NAVIRACK_DATA=' $NAVIRACK_DATA/agent.env"
check "secrets à part, lisibles par root seul" "[ \"\$(stat -c %a $NAVIRACK_DATA/secrets.env)\" = 600 ] && grep -q '^APP_KEY=' $NAVIRACK_DATA/secrets.env"
$NAVIRACK_BIN validate > $T/validate.out 2>&1; R=$(ls $NAVIRACK_DATA/validation-*.txt 2>/dev/null | head -1)
check "navirack validate : rapport privé (600), sections et résumé, aucun secret" "[ -n \"$R\" ] && [ \"\$(stat -c %a $R)\" = 600 ] && grep -q '== Panneau et agent' $R && grep -q '^\[OK\] Panneau' $R && grep -q '^Résumé : ' $R && ! grep -qF \"\$(sed -n 's/^AGENT_TOKEN=//p' $NAVIRACK_DATA/secrets.env)\" $R && ! grep -qF \"\$(sed -n 's/^APP_KEY=//p' $NAVIRACK_DATA/secrets.env)\" $R"
check "Coolify non touché (aucun appel sur ses conteneurs ni son réseau)" "! grep -E 'coolify' $FAKE_STATE/calls | grep -vq 'ps --format\|ps -a --format\|label coolify.managed='"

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
check "navirack backup produit une sauvegarde" "ls $NAVIRACK_DATA/backups/navirack-*.sql.gz >/dev/null 2>&1"

step "3. Désinstallation : refus puis conservation des données"
echo n | navirack uninstall > $T/u0.out 2>&1; rc=$?
check "réponse « non » : rien n'est fait" "[ $rc != 0 ] && [ -f $NAVIRACK_HOME/stack.env ] && curl -fs $B/healthz >/dev/null"
echo o | navirack uninstall > $T/u1.out 2>&1; rc=$?
check "réponse « oui » : désinstallé" "[ $rc = 0 ]"
check "programmes et commande navirack retirés" "[ ! -d $NAVIRACK_HOME ] && [ ! -e $NAVIRACK_BIN ] && [ ! -e $T/bin/gsm ]"
check "agent retiré (binaire, service), ses réglages gardés avec les données" "[ ! -e $NAVIRACK_AGENT_BIN ] && [ ! -e $NAVIRACK_SYSTEMD_DIR/navirack-agent.service ] && [ -f $NAVIRACK_DATA/agent.env ]"
check "panneau arrêté" "! curl -fs $B/healthz >/dev/null"
check "données conservées (base, secrets, sauvegardes)" "[ -f $NAVIRACK_DATA/postgres/PG_VERSION ] && [ -f $NAVIRACK_DATA/secrets.env ] && ls $NAVIRACK_DATA/backups/*.sql.gz >/dev/null"
KEY_BEFORE=$(grep APP_KEY $NAVIRACK_DATA/secrets.env)

step "4. Réinstallation avec une version plus récente (0.2.0) : reprise directe"
FAKE_COOLIFY=1 install --version 0.2.0; rc=$?
check "install.sh se termine sans erreur" "[ $rc = 0 ]"
check "reprise annoncée, aucun nouvel administrateur" "grep -q 'reprise' $T/install.out && ! grep -q 'Mot de passe   :' $T/install.out"
check "même port retrouvé sans le redonner" "grep -q 'NAVIRACK_PORT=$PORT' $NAVIRACK_HOME/stack.env"
check "version 0.2.0, schéma migré ($SCHEMA)" "curl -fs $B/healthz | grep -q '\"version\":\"0.2.0\",\"schema\":$SCHEMA'"
check "ancien mot de passe administrateur toujours valable" "login ops@exemple.ci $PW"
check "client et site retrouvés" "api $B/api/clients | grep -q 'Imprimerie Koné' && api $B/api/sites | grep -q Catalogue"

check "secrets identiques, données chiffrées toujours lisibles" "[ \"\$(grep APP_KEY $NAVIRACK_DATA/secrets.env)\" = \"$KEY_BEFORE\" ] && api $B/api/environments/$EID/webhook | grep -q \"$SECRET1\""

step "4b. Serveur secondaire (--join) : agent seul, relié au panneau"
SRV=$(api -X POST "$B/api/servers" -d '{"name":"VPS secondaire"}')
STOK=$(printf '%s' "$SRV" | sed -n 's/.*"token":"\(nvk_srv_[^"]*\)".*/\1/p')
NAVIRACK_JOIN_TOKEN=bad sh "$ROOT/deploy/install.sh" --join "$B" > $T/join-bad.out 2>&1; rc=$?
check "jeton invalide : refus clair" "[ $rc != 0 ] && grep -q 'jeton absent' $T/join-bad.out"
NAVIRACK_DATA=$T/sec NAVIRACK_AGENT_BIN=$T/sec-bin/navirack-agent NAVIRACK_SYSTEMD_DIR=$T/sec-systemd NAVIRACK_JOIN_TOKEN="$STOK" sh "$ROOT/deploy/install.sh" --join "$B" --no-mariadb > $T/join.out 2>&1; rc=$?
check "agent téléchargé depuis le panneau avec le jeton du serveur, réglages privés (600), jeton absent de la ligne de commande" "[ $rc = 0 ] && [ -x $T/sec-bin/navirack-agent ] && [ \"\$(stat -c %a $T/sec/agent.env)\" = 600 ] && grep -q '^AGENT_PANEL_TOKEN=$STOK' $T/sec/agent.env && grep -q 'AGENT_PANEL_URL=$B' $T/sec/agent.env && ! grep -q '$STOK' $T/sec-systemd/navirack-agent.service"
check "clé du panneau épinglée : l'agent n'exécute que les ordres signés" "grep -q '^AGENT_PANEL_KEY=[A-Za-z0-9_-]\\{43\\}$' $T/sec/agent.env"
check "serveur secondaire décrit, sans panneau ni base locale" "grep -q '\"role\": \"secondary\"' $T/sec/install.json && [ ! -f $T/sec/stack.env ]"

check "journal du serveur : reprise schéma $OLD_SCHEMA → $SCHEMA" "grep -q 'Reprise des données existantes : schéma $OLD_SCHEMA → $SCHEMA' $FAKE_STATE/panel.log"
check "installation déjà présente : seconde installation refusée" "! sh $ROOT/deploy/install.sh --yes --port 8096 >/dev/null 2>&1"

step "5. Mise à jour vers une version défaillante : retour automatique"
export FAKE_APP_9_9_9=$T/broken-app; mkdir -p $T/broken-app/apps/api/dist; echo 'process.exit(1)' > $T/broken-app/apps/api/dist/server.js
NAVIRACK_PROGRESS=$T/progress-fail.jsonl navirack update 9.9.9 > $T/update.out 2>&1; rc=$?
check "mise à jour refusée (échec signalé)" "[ $rc != 0 ] && grep -q 'retour à 0.2.0' $T/update.out"
check "progression pour le panneau : plan, étapes, retour automatique, fin en échec avec le message" "head -n 1 $T/progress-fail.jsonl | grep -q '\"event\":\"plan\".*\"key\":\"backup\"' && grep -q '\"key\":\"revert\"' $T/progress-fail.jsonl && tail -n 1 $T/progress-fail.jsonl | grep -q '\"event\":\"done\",\"ok\":false.*la version 9.9.9 ne démarrait pas'"
check "version 0.2.0 rétablie et en ligne, données intactes" "curl -fs $B/healthz | grep -q '0.2.0' && login ops@exemple.ci $PW && api $B/api/clients | grep -q 'Imprimerie Koné'"

check "sauvegarde d'avant mise à jour gardée à part, programmes remis, aucun retour en attente" "ls $NAVIRACK_DATA/backups/pre-update/navirack-0.2.0-*.sql.gz >/dev/null 2>&1 && grep -q '^NAVIRACK_VERSION=0.2.0' $NAVIRACK_HOME/stack.env && grep -q '^NAVIRACK_PREVIOUS_VERSION=$' $NAVIRACK_HOME/stack.env && cmp -s $NAVIRACK_DATA/backups/pre-update/programs/stack.yml $NAVIRACK_HOME/stack.yml"

step "5b. Mise à jour réussie pendant une opération, puis retour arrière (navirack rollback)"
export FAKE_APP_0_2_1=$FAKE_APP_0_2_0
psql -q -h localhost -p 5440 -U navirack -d navirack -c "insert into operations (kind, status, started_at) values ('platform-backup', 'running', now())" >/dev/null
# Waiting when the export is made: brought back by the rollback, it must not run on sites that have lived since.
psql -q -h localhost -p 5440 -U navirack -d navirack -c "insert into operations (kind, status, not_before) values ('backup-integrity', 'queued', now() + interval '1 day')" >/dev/null
NAVIRACK_UPDATE_WAIT=0 NAVIRACK_PROGRESS=$T/progress-ok.jsonl navirack update 0.2.1 > $T/update2.out 2>&1; rc=$?
check "progression pour le panneau : versions, étape agent, fin réussie" "grep -q '\"event\":\"version\",\"from\":\"0.2.0\",\"to\":\"0.2.1\"' $T/progress-ok.jsonl && grep -q '\"key\":\"agent\"' $T/progress-ok.jsonl && tail -n 1 $T/progress-ok.jsonl | grep -q '\"ok\":true'"
check "opération en cours signalée avant l'arrêt du panneau" "grep -q 'opération(s) en cours' $T/update2.out"
check "mise à jour 0.2.0 → 0.2.1 réussie, retour possible annoncé" "[ $rc = 0 ] && curl -fs $B/healthz | grep -q '\"version\":\"0.2.1\"' && grep -q '^NAVIRACK_PREVIOUS_VERSION=0.2.0' $NAVIRACK_HOME/stack.env && grep -q 'navirack rollback' $T/update2.out"
sleep 2
check "opération coupée par la mise à jour close comme interrompue (la file n'est plus bloquée)" "psql -h localhost -p 5440 -U navirack -d navirack -tAc \"select status from operations where kind='platform-backup' and error like 'Interr%'\" | grep -q failed"
login ops@exemple.ci $PW
api -X POST "$B/api/clients" -d "{\"name\":\"Client après mise à jour\",\"plan_id\":$PLAN,\"owner\":{\"name\":\"Ali\",\"email\":\"ali@apres.ci\"}}" >/dev/null
# Objects added by a newer version that point at existing tables must not block the restore.
psql -q -h localhost -p 5440 -U navirack -d navirack -c "create table newer_feature (client_id int references clients(id)); create view newer_view as select id from clients" >/dev/null
navirack rollback < /dev/null > $T/rb0.out 2>&1; rc=$?
check "navirack rollback sans confirmation : refus, rien ne change" "[ $rc != 0 ] && curl -fs $B/healthz | grep -q '0.2.1'"
echo o | navirack rollback > $T/rb.out 2>&1; rc=$?
check "retour à 0.2.0 avec les données d'avant la mise à jour" "[ $rc = 0 ] && curl -fs $B/healthz | grep -q '\"version\":\"0.2.0\"' && login ops@exemple.ci $PW && api $B/api/clients | grep -q 'Imprimerie Koné' && ! api $B/api/clients | grep -q 'Client après mise à jour'"
check "opération en attente dans l'export : retirée, jamais rejouée" "psql -h localhost -p 5440 -U navirack -d navirack -tAc \"select status from operations where kind='backup-integrity' and not_before is not null\" | grep -qx cancelled"
check "objets de la version plus récente retirés, données du jour exportées avant le retour" "! psql -h localhost -p 5440 -U navirack -d navirack -tAc \"select 1 from pg_tables where tablename='newer_feature'\" | grep -q 1 && gunzip -c \$(ls -1t $NAVIRACK_DATA/backups/navirack-*.sql.gz | head -1) | grep -q 'Client après mise à jour'"
navirack rollback > $T/rb2.out 2>&1; rc=$?
check "un seul retour possible" "[ $rc != 0 ] && grep -q 'aucune mise à jour à annuler' $T/rb2.out"

step "6. Protection contre le retour à une version plus ancienne"
psql -q -h localhost -p 5440 -U navirack -d navirack -c "update navirack_meta set value='99' where key='schema_version'" >/dev/null
navirack restart > $T/r.out 2>&1; rc=$?
check "démarrage refusé sur des données plus récentes" "[ $rc != 0 ] && grep -q 'version plus récente' $FAKE_STATE/panel.log"
psql -q -h localhost -p 5440 -U navirack -d navirack -c "update navirack_meta set value='$SCHEMA' where key='schema_version'" >/dev/null
navirack start > /dev/null 2>&1
check "redémarre une fois les données compatibles" "curl -fs $B/healthz >/dev/null"

step "7. Suppression totale : confirmation obligatoire"
navirack uninstall --purge < /dev/null > $T/p0.out 2>&1; rc=$?
check "sans confirmation : refus, rien supprimé" "[ $rc != 0 ] && [ -d $NAVIRACK_DATA/postgres ] && curl -fs $B/healthz >/dev/null"
if command -v script >/dev/null; then
  printf 'supprimer\n' | script -qec "navirack uninstall --purge --no-final-backup" /dev/null > $T/p1.out 2>&1
  check "mot de confirmation erroné (terminal) : refus" "[ -d $NAVIRACK_DATA/postgres ] && grep -q 'Annulé' $T/p1.out"
fi
navirack uninstall --purge --yes-delete-all-data > $T/p2.out 2>&1; rc=$?
check "confirmation explicite : suppression faite" "[ $rc = 0 ]"
check "données, programmes, commandes et anciens liens supprimés" "[ ! -d $NAVIRACK_DATA ] && [ ! -d $NAVIRACK_HOME ] && [ ! -e $NAVIRACK_BIN ] && [ ! -e $T/bin/gsm ] && [ ! -L $NAVIRACK_LEGACY_HOME ] && [ ! -L $NAVIRACK_DATA_LINK ]"
check "dernier export conservé hors du dossier supprimé" "ls $NAVIRACK_FINAL_BACKUP_DIR/navirack-final-*.sql.gz >/dev/null 2>&1 && gunzip -c $NAVIRACK_FINAL_BACKUP_DIR/navirack-final-*.sql.gz | grep -q 'Imprimerie Koné'"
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
check "port occupé détecté avant toute installation" "[ $rc != 0 ] && grep -q 'déjà utilisé' $T/busy.out && [ ! -d $NAVIRACK_HOME ]"
kill $HP
: > $FAKE_STATE/calls
NAVIRACK_TEST_BUSY_PORTS="80 443" FAKE_COOLIFY=1 install --version 0.2.0 --domain panel.exemple.ci; rc=$?
check "avec un domaine : publié par le proxy Coolify, port local seulement" "[ $rc = 0 ] && grep -q 'NAVIRACK_BIND=127.0.0.1' $NAVIRACK_HOME/stack.env && grep -q 'stack.coolify.yml' $FAKE_STATE/calls"
check "80/443 tenus par le proxy de Coolify : interconnexion, pas de navirack-proxy" "grep -q 'NAVIRACK_PROXY=coolify' $NAVIRACK_HOME/stack.env && grep -q 'AGENT_PROXY_MODE=coolify' $NAVIRACK_DATA/agent.env && ! grep -q 'name navirack-proxy' $FAKE_STATE/calls"

check "base du panneau jointe par un nom que Coolify n'utilise pas" "grep -q '@navirack-postgres:5432/' $NAVIRACK_HOME/stack.yml && grep -q 'aliases: \\[navirack-postgres\\]' $NAVIRACK_HOME/stack.yml"
check "image du panneau gardée par le nettoyage de Coolify" "grep -q 'docker build.*--label coolify.managed=true' $FAKE_STATE/calls"
navirack uninstall --purge --yes-delete-all-data --no-final-backup >/dev/null 2>&1
: > $FAKE_STATE/calls
FAKE_COOLIFY=1 FAKE_COOLIFY_PROXY_IMAGE=caddy:2 NAVIRACK_TEST_BUSY_PORTS="80 443" install --version 0.2.0 --domain panel.exemple.ci; rc=$?
check "proxy Caddy de Coolify : refus expliqué, rien d'installé" "[ $rc != 0 ] && grep -q 'proxy de Coolify est Caddy' $T/install.out && [ ! -f $NAVIRACK_HOME/stack.env ]"
FAKE_COOLIFY=1 FAKE_COOLIFY_PROXY=stopped install --version 0.2.0 --domain panel.exemple.ci; rc=$?
check "proxy de Coolify arrêté : 80/443 lui sont laissés" "[ $rc = 0 ] && grep -q 'NAVIRACK_PROXY=coolify' $NAVIRACK_HOME/stack.env && ! grep -q 'name navirack-proxy' $FAKE_STATE/calls"

step "9b. Changer l'adresse du panneau (navirack domain)"
# https://<nom>/healthz is answered by the local panel for the names listed in $T/https-names (no real certificate here).
CURL=$(command -v curl)
cat > $T/bin/curl <<EOT
#!/bin/sh
for a; do case "\$a" in https://*/healthz) h=\${a#https://}; h=\${h%/healthz}; grep -qxF "\$h" $T/https-names 2>/dev/null && exec $CURL -fsS $B/healthz; exit 6 ;; esac; done
exec $CURL "\$@"
EOT
chmod +x $T/bin/curl; : > $T/https-names
URL() { sed -n 's/^PUBLIC_URL=//p' $NAVIRACK_HOME/navirack.env; }
SENV=$NAVIRACK_HOME/stack.env
export NAVIRACK_DOMAIN_WAIT=5
navirack domain rate.exemple.ci > $T/d1.out 2>&1; rc=$?
check "nouvelle adresse sans HTTPS : échec expliqué, ancienne remise en place, panneau en ligne" "[ $rc != 0 ] && grep -q 'rien n.a changé' $T/d1.out && grep -q '^NAVIRACK_DOMAIN=panel.exemple.ci$' $SENV && grep -q '^NAVIRACK_FORMER_DOMAINS=$' $SENV && [ \"$(URL)\" = https://panel.exemple.ci ] && [ ! -f $NAVIRACK_HOME/stack.former.yml ] && curl -fs $B/healthz >/dev/null"
echo neuf.exemple.ci > $T/https-names; : > $FAKE_STATE/calls
NAVIRACK_PROGRESS=$T/d2.jsonl navirack domain https://Neuf.exemple.ci/ > $T/d2.out 2>&1; rc=$?
check "nouvelle adresse réglée partout, suivi complet pour le panneau" "[ $rc = 0 ] && grep -q '^NAVIRACK_DOMAIN=neuf.exemple.ci$' $SENV && [ \"$(URL)\" = https://neuf.exemple.ci ] && grep -q '\"domain\": \"neuf.exemple.ci\"' $NAVIRACK_DATA/install.json && tail -n 1 $T/d2.jsonl | grep -q '\"event\":\"done\",\"ok\":true'"
check "ancienne adresse gardée sur le proxy de Coolify" "grep -q 'Host(.panel.exemple.ci.)' $NAVIRACK_HOME/stack.former.yml && grep -q 'stack.coolify.yml.*stack.former.yml.* up .*--force-recreate' $FAKE_STATE/calls"
check "nom invalide ou identique refusé" "! navirack domain 'a b.ci' >/dev/null 2>&1 && ! navirack domain sanspointe >/dev/null 2>&1 && ! navirack domain neuf.exemple.ci >/dev/null 2>&1"
navirack domain --forget panel.exemple.ci > $T/d3.out 2>&1; rc=$?
check "ancienne adresse retirée" "[ $rc = 0 ] && grep -q '^NAVIRACK_FORMER_DOMAINS=$' $SENV && [ ! -f $NAVIRACK_HOME/stack.former.yml ] && curl -fs $B/healthz >/dev/null"
navirack uninstall --purge --yes-delete-all-data --no-final-backup >/dev/null 2>&1
install --version 0.2.0 --domain panel.exemple.ci; navirack domain neuf.exemple.ci > $T/d4.out 2>&1; rc=$?; DYN=$NAVIRACK_DATA/proxy/dynamic
check "proxy Navirack : route de la nouvelle adresse et de l'ancienne, YAML valide" "[ $rc = 0 ] && grep -q 'Host(.neuf.exemple.ci.)' $DYN/navirack-panel.yml && grep -q 'Host(.panel.exemple.ci.)' $DYN/navirack-panel-former.yml && python3 -c 'import yaml,sys; [yaml.safe_load(open(f)) for f in sys.argv[1:]]' $DYN/navirack-panel.yml $DYN/navirack-panel-former.yml"
rm -f $T/bin/curl; unset NAVIRACK_DOMAIN_WAIT

step "10. Messagerie complète (--with-mail)"
navirack uninstall --purge --yes-delete-all-data --no-final-backup >/dev/null 2>&1
sh "$ROOT/deploy/install.sh" --port $PORT --version 0.2.0 --yes --with-mail > $T/mail0.out 2>&1; rc=$?
check "nom du serveur de messagerie exigé" "[ $rc != 0 ] && grep -q 'mail-hostname' $T/mail0.out"
install --version 0.2.0 --with-mail --mail-hostname mail.exemple.ci; rc=$?
check "installation avec messagerie, avertissements IP et port 25" "[ $rc = 0 ] && grep -q 'Cloudflare' $T/install.out && grep -q 'port 25 sortant' $T/install.out"
check "pile de messagerie ajoutée" "grep -q 'stack.mail.yml' $FAKE_STATE/calls && grep -q 'NAVIRACK_MAIL=1' $NAVIRACK_HOME/stack.env"
check "rôle de lecture : lit les vues des boîtes" "psql -tA -h localhost -p 5440 -U navirack_mail_ro -d navirack -c 'select count(*) from navirack_mail_accounts' >/dev/null 2>&1"
check "rôle de lecture : aucun accès au reste (utilisateurs, secrets)" "! psql -tA -h localhost -p 5440 -U navirack_mail_ro -d navirack -c 'select * from users' >/dev/null 2>&1"
echo o | navirack uninstall >/dev/null 2>&1
install --version 0.2.0; rc=$?
check "réinstallation : messagerie et son nom retrouvés sans les redonner" "[ $rc = 0 ] && grep -q 'NAVIRACK_MAIL=1' $NAVIRACK_HOME/stack.env && grep -q 'MAIL_HOSTNAME=mail.exemple.ci' $NAVIRACK_HOME/stack.env"
navirack uninstall --purge --yes-delete-all-data --no-final-backup > $T/pm.out 2>&1
check "suppression totale : les boîtes mail sont annoncées dans l'avertissement" "grep -q 'boîtes mail' $T/pm.out"
step "11. Serveur perdu : reconstruction depuis le kit de reprise"
install --version 0.2.0 --admin-email ancien@exemple.ci; rc=$?
PWA=$(pw_from_output)
login ancien@exemple.ci "$PWA"
PLAN=$(api $B/api/plans | sed -n 's/^\[{"id":\([0-9]*\).*/\1/p')
api -X POST "$B/api/clients" -d "{\"name\":\"Garage Bamba\",\"plan_id\":$PLAN,\"owner\":{\"name\":\"Moussa\",\"email\":\"moussa@bamba.ci\"}}" >/dev/null
# Stub restic: the "repository" is a directory holding what the agent's panel snapshot contains.
mkdir -p $T/repo && pg_dump -Fc -h localhost -p 5440 -U navirack navirack > $T/repo/navirack.dump && cp $NAVIRACK_DATA/secrets.env $T/repo/secrets.env
cat > $T/bin/restic <<EOS
#!/bin/sh
[ "\$RESTIC_PASSWORD" = mot-de-passe-du-depot ] || { echo "wrong password" >&2; exit 1; }
case "\$1" in snapshots) case "\$*" in *navirack-panel*) [ -s "\$RESTIC_REPOSITORY/navirack.dump" ] && echo '[{"id":"1"}]' ;; esac; exit 0 ;; dump) for a; do f=\$a; done; cat "\$RESTIC_REPOSITORY\$f" ;; *) exit 1 ;; esac
EOS
chmod +x $T/bin/restic
printf 'Navirack — kit de reprise\nRESTIC_REPOSITORY=%s\nRESTIC_PASSWORD=mot-de-passe-du-depot\n' "$T/repo" > $T/kit.txt
OLDKEY=$(grep '^APP_KEY=' $NAVIRACK_DATA/secrets.env)
navirack uninstall --purge --yes-delete-all-data --no-final-backup >/dev/null 2>&1
install --version 0.2.0 --admin-email nouveau@exemple.ci; rc=$?
check "nouveau serveur installé (autres secrets, sans les données)" "[ $rc = 0 ] && ! grep -q \"$OLDKEY\" $NAVIRACK_DATA/secrets.env && ! login ancien@exemple.ci \"$PWA\""
navirack restore-platform --kit $T/kit.txt < /dev/null > $T/rp0.out 2>&1; rc=$?
check "sans confirmation : refus, rien remplacé" "[ $rc != 0 ] && login nouveau@exemple.ci \"$(pw_from_output)\""
printf 'RESTIC_REPOSITORY=%s\nRESTIC_PASSWORD=faux\n' "$T/repo" > $T/badkit.txt
navirack restore-platform --kit $T/badkit.txt --yes > $T/rp1.out 2>&1; rc=$?
check "kit incorrect : refus clair" "[ $rc != 0 ] && grep -q 'aucune sauvegarde du panneau' $T/rp1.out"
navirack restore-platform --kit $T/kit.txt --yes > $T/rp2.out 2>&1; rc=$?
check "reprise : panneau en ligne avec les anciens comptes, clients et clés" "[ $rc = 0 ] && curl -fs $B/healthz >/dev/null && grep -q \"$OLDKEY\" $NAVIRACK_DATA/secrets.env && login ancien@exemple.ci \"$PWA\" && api $B/api/clients | grep -q 'Garage Bamba'"
check "reprise : secrets remplacés gardés à côté, restauration des sites tentée" "[ -f $NAVIRACK_DATA/secrets.env.avant-reprise ] && grep -q 'Sites non restaurés\\|Restauration des sites lancée' $T/rp2.out"

step "12. Installation antérieure au nom Navirack (noms gsm) : navirack update migre sans perte"
navirack uninstall --purge --yes-delete-all-data --no-final-backup >/dev/null 2>&1
OLD=$FAKE_APP_0_1_0
# Installed by the install.sh of before the rename, which only knows the GSM_* settings.
env GSM_HOME=$NAVIRACK_HOME GSM_DATA=$NAVIRACK_DATA GSM_BIN=$NAVIRACK_BIN GSM_AGENT_BIN=$NAVIRACK_AGENT_BIN GSM_SYSTEMD_DIR=$NAVIRACK_SYSTEMD_DIR \
  GSM_TEST=1 GSM_ALLOW_NO_DOMAIN=1 GSM_FINAL_BACKUP_DIR=$NAVIRACK_FINAL_BACKUP_DIR \
  sh "$OLD/deploy/install.sh" --port $PORT --yes --version 0.1.0 --admin-email legacy@exemple.ci --with-mail --mail-hostname mail.exemple.ci > $T/install.out 2>&1; rc=$?
PWL=$(pw_from_output)
check "ancienne installation en place (réglages GSM_*, base gsm, commande gsm)" "[ $rc = 0 ] && grep -q '^GSM_VERSION=0.1.0' $NAVIRACK_HOME/stack.env && [ -f $NAVIRACK_HOME/gsm.env ] && [ -L $T/bin/gsm ] && login legacy@exemple.ci $PWL"
PLAN=$(api "$B/api/plans" | sed -n 's/^\[{"id":\([0-9]*\).*/\1/p')
api -X POST "$B/api/clients" -d "{\"name\":\"Pharmacie Yao\",\"plan_id\":$PLAN,\"owner\":{\"name\":\"Koffi\",\"email\":\"koffi@yao.ci\"}}" >/dev/null
KEYL=$(grep '^APP_KEY=' $NAVIRACK_DATA/secrets.env)
# What the site's install.sh does on an installed server: the sources are fetched, their command runs the update.
sed -i "s|^GSM_SOURCE_DIR=.*|GSM_SOURCE_DIR=$ROOT|" $NAVIRACK_HOME/stack.env
cp "$ROOT/deploy/navirack" "$NAVIRACK_BIN" && chmod 755 "$NAVIRACK_BIN"
navirack status > $T/lg0.out 2>&1; rc=$?
check "nouvelle commande sur l'ancienne installation : panneau piloté sous ses anciens noms" "[ $rc = 0 ] && grep -q 'gsm-postgres-1' $T/lg0.out"
navirack update 0.2.0 > $T/lg1.out 2>&1; rc=$?
check "navirack update : passage aux noms Navirack annoncé, mise à jour réussie" "[ $rc = 0 ] && grep -q 'noms Navirack' $T/lg1.out && curl -fs $B/healthz | grep -q '\"version\":\"0.2.0\",\"schema\":$SCHEMA'"
check "réglages traduits : NAVIRACK_* seulement, navirack.env, image navirack-local, ancien gsm.env retiré" "! grep -q '^GSM_' $NAVIRACK_HOME/stack.env && grep -q '^NAVIRACK_IMAGE=navirack-local' $NAVIRACK_HOME/stack.env && [ -f $NAVIRACK_HOME/navirack.env ] && [ ! -e $NAVIRACK_HOME/gsm.env ] && ! grep -q '^GSM_' $NAVIRACK_HOME/navirack.env $NAVIRACK_DATA/agent.env"
check "base et rôle renommés en place (navirack), table navirack_meta, plus de base gsm" "psql -h localhost -p 5440 -U navirack -d navirack -tAc \"select value from navirack_meta where key='schema_version'\" | grep -qx $SCHEMA && ! psql -h localhost -p 5440 -U navirack -d postgres -tAc \"select 1 from pg_database where datname='gsm'\" | grep -q 1 && ! psql -h localhost -p 5440 -U navirack -d postgres -tAc \"select 1 from pg_roles where rolname in ('gsm','navirack_rename')\" | grep -q 1"
check "projet Compose navirack, plus de commande gsm, sauvegarde d'avant mise à jour renommée" "grep -q 'compose -p navirack ' $FAKE_STATE/calls && [ ! -e $T/bin/gsm ] && ls $NAVIRACK_DATA/backups/pre-update/navirack-0.1.0-*.sql.gz >/dev/null 2>&1 && ! ls $NAVIRACK_DATA/backups/pre-update/gsm-* >/dev/null 2>&1"
check "comptes, clients et secrets intacts" "login legacy@exemple.ci $PWL && api $B/api/clients | grep -q 'Pharmacie Yao' && grep -qx \"$KEYL\" $NAVIRACK_DATA/secrets.env"
check "messagerie : rôle navirack_mail_ro sur les vues navirack_mail_*, consigne pour Stalwart" "psql -tA -h localhost -p 5440 -U navirack_mail_ro -d navirack -c 'select count(*) from navirack_mail_accounts' >/dev/null 2>&1 && grep -q 'mail-finish-rename' $T/lg1.out"
navirack mail-finish-rename > $T/lg2.out 2>&1; rc=$?
check "navirack mail-finish-rename : ancien rôle et anciennes vues retirés" "[ $rc = 0 ] && ! psql -h localhost -p 5440 -U navirack -d navirack -tAc \"select 1 from pg_roles where rolname='gsm_mail_ro' union all select 1 from pg_views where viewname like 'gsm_mail_%'\" | grep -q 1"
echo o | navirack rollback > $T/lg3.out 2>&1; rc=$?
check "navirack rollback vers la version d'avant le renommage : anciens noms remis, données d'avant la mise à jour" "[ $rc = 0 ] && grep -q '^GSM_VERSION=0.1.0' $NAVIRACK_HOME/stack.env && [ -f $NAVIRACK_HOME/gsm.env ] && psql -h localhost -p 5440 -U gsm -d gsm -tAc 'select 1' | grep -q 1 && curl -fs $B/healthz | grep -q '\"version\":\"0.1.0\"' && login legacy@exemple.ci $PWL && api $B/api/clients | grep -q 'Pharmacie Yao'"
navirack update 0.2.0 > $T/lg4.out 2>&1; rc=$?
check "nouvelle mise à jour après le retour : de nouveau aux noms Navirack" "[ $rc = 0 ] && ! grep -q '^GSM_' $NAVIRACK_HOME/stack.env && curl -fs $B/healthz | grep -q '\"version\":\"0.2.0\"' && login legacy@exemple.ci $PWL && api $B/api/clients | grep -q 'Pharmacie Yao'"
grep -iH gsm $NAVIRACK_HOME/stack.env $NAVIRACK_HOME/navirack.env $NAVIRACK_DATA/agent.env | grep -v -e gsm-master | sed "s/^/    reste : /"
check "aucune trace de gsm dans les réglages du panneau et de l'agent (hors compte de messagerie créé dans Stalwart)" "! grep -ih gsm $NAVIRACK_HOME/stack.env $NAVIRACK_HOME/navirack.env $NAVIRACK_DATA/agent.env | grep -v -e gsm-master | grep -q ."

[ -n "${KEEP:-}" ] || cleanup; [ -n "${STOP_AFTER:-}" ] || true

printf '\n%s réussis, %s en échec\n' "$pass" "$fail"
[ "$fail" = 0 ]
