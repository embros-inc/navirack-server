#!/bin/sh
# Moving a server set up before the rename to Navirack, against a real Docker daemon: a site (nginx) with its
# PostgreSQL database and Navirack's proxy (Traefik) are created under the former names (gsm-*), then the current agent
# starts and must move everything to the new names without losing a file or a row, the site staying reachable through
# the proxy. Needs Docker and the images nginx:alpine, postgres:17-alpine, traefik:v3, alpine:3.21 (pulled if absent).
# Run from the repository root: sh e2e/rename/test-rename.sh   (uses port 18080 and Docker objects named gsm-*/navirack-*)
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d /tmp/navirack-rename.XXXXXX)
D=$T/data
PASS=0 FAIL=0
check() { if sh -c "$2" >/dev/null 2>&1; then PASS=$((PASS + 1)); printf '  \033[32m✓\033[0m %s\n' "$1"; else FAIL=$((FAIL + 1)); printf '  \033[31m✗ %s\033[0m\n' "$1"; fi; }
cleanup() {
  [ -n "${AGENT_PID:-}" ] && kill "$AGENT_PID" 2>/dev/null
  [ -n "${PROBE_PID:-}" ] && kill "$PROBE_PID" 2>/dev/null
  docker rm -f gsm-proxy navirack-proxy gsm-shop navirack-shop gsmdb-postgresql-shop navirackdb-postgresql-shop >/dev/null 2>&1
  docker volume rm gsm_vol_shop navirack_vol_shop gsmdb_postgresql_shop navirackdb_postgresql_shop >/dev/null 2>&1
  docker network rm gsm_net_shop navirack_net_shop gsm-edge navirack-edge >/dev/null 2>&1
  docker image rm gsm-site/shop:j1764400001-aaaaaa navirack-site/shop:j1764400001-aaaaaa >/dev/null 2>&1
}
cleanup
trap 'cleanup; rm -rf "$T"' EXIT
for i in nginx:alpine postgres:17-alpine traefik:v3 alpine:3.21; do docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null; done
(cd "$ROOT/agent" && go build -o "$T/navirack-agent" .) || exit 1

echo "1. Server as an agent older than the rename left it"
L="--label gsm.managed=true --label gsm.env=shop"
docker network create --label gsm.managed=true gsm-edge >/dev/null
docker network create $L gsm_net_shop >/dev/null
docker volume create $L gsm_vol_shop >/dev/null
docker volume create $L gsmdb_postgresql_shop >/dev/null
docker run --rm -v gsm_vol_shop:/v alpine:3.21 sh -c 'echo "boutique en ligne" > /v/index.html; mkdir -p /v/uploads/2026; head -c 3000000 /dev/urandom > /v/uploads/2026/photo.jpg; ln -s index.html /v/accueil.html; chown -R 101:101 /v/uploads'
mkdir -p "$D/engine/shop" "$D/proxy/dynamic" "$D/proxy/acme"
printf 'POSTGRES_USER=app\nPOSTGRES_DB=app\nPOSTGRES_PASSWORD=Secret1234567890\n' > "$D/engine/shop/db-postgresql.env"
docker run -d --name gsmdb-postgresql-shop $L --label gsm.role=db --label gsm.db=postgresql --env-file "$D/engine/shop/db-postgresql.env" \
  --network gsm_net_shop --network-alias gsmdb-postgresql-shop --memory 256m --mount type=volume,src=gsmdb_postgresql_shop,dst=/var/lib/postgresql/data postgres:17-alpine >/dev/null
i=0; until docker exec gsmdb-postgresql-shop pg_isready -U app -q 2>/dev/null; do i=$((i + 1)); [ $i -gt 60 ] && break; sleep 1; done
sleep 2
docker exec gsmdb-postgresql-shop psql -U app -d app -qc "CREATE TABLE orders (id int primary key, item text); INSERT INTO orders SELECT g, 'article ' || g FROM generate_series(1, 5000) g;" >/dev/null
docker tag nginx:alpine gsm-site/shop:j1764400001-aaaaaa
printf 'DATABASE_URL=postgres://app:Secret1234567890@gsmdb-postgresql-shop:5432/app\n' > "$D/engine/shop/env"
cat > "$D/engine/shop/labels" <<EOL
gsm.managed=true
gsm.env=shop
gsm.role=site
managed-by=gsm
traefik.enable=true
traefik.docker.network=gsm-edge
traefik.http.services.gsm-shop.loadbalancer.server.port=80
traefik.http.routers.gsm-shop-idle.rule=ClientIP(\`0.0.0.0/32\`)
traefik.http.routers.gsm-shop-idle.entrypoints=web
traefik.http.routers.gsm-shop-idle.service=gsm-shop
EOL
docker create --name gsm-shop --label-file "$D/engine/shop/labels" --env-file "$D/engine/shop/env" --restart unless-stopped \
  --mount type=volume,src=gsm_vol_shop,dst=/usr/share/nginx/html --network gsm_net_shop --network-alias site gsm-site/shop:j1764400001-aaaaaa >/dev/null
docker network connect gsm-edge gsm-shop && docker start gsm-shop >/dev/null
cat > "$D/engine/shop/spec.json" <<'EOJ'
{"image":"gsm-site/shop:j1764400001-aaaaaa","domains":["shop.test"],"cpu":0.5,"memoryMb":128,"port":80,"volumePath":"/usr/share/nginx/html","healthPath":"/","middlewares":{"labels":{"traefik.http.middlewares.gsm-shop-hdr.headers.customresponseheaders.X-Shop":"oui"},"chain":["gsm-shop-hdr"]}}
EOJ
cat > "$D/proxy/traefik.yml" <<'EOT'
# Managed by Navirack (install.sh, navirack proxy). Static configuration of gsm-proxy.
entryPoints:
  web:
    address: ":80"
providers:
  docker:
    exposedByDefault: false
    network: gsm-edge
    constraints: "Label(`gsm.managed`,`true`)"
  file:
    directory: /etc/traefik/dynamic
    watch: true
certificatesResolvers:
  gsmle:
    acme:
      email: "ops@example.com"
      storage: /acme/acme.json
      httpChallenge:
        entryPoint: web
log:
  level: WARN
EOT
cat > "$D/proxy/dynamic/site-shop.yml" <<'EOY'
# Managed by the Navirack agent: routes of gsm-shop.
"http":
  "middlewares":
    "gsm-shop-hdr":
      "headers":
        "customResponseHeaders":
          "X-Shop": "oui"
  "routers":
    "gsm-shop-http":
      "entryPoints": ["web"]
      "middlewares": ["gsm-shop-hdr"]
      "rule": "Host(`shop.test`)"
      "service": "gsm-shop@docker"
EOY
printf '{"gsmle":{"Account":{"Email":"ops@example.com"},"Certificates":[{"domain":{"main":"shop.test"},"certificate":"Y2VydA==","key":"a2V5"}]}}' > "$D/proxy/acme/acme.json"
chmod 600 "$D/proxy/acme/acme.json"
cat > "$D/proxy/run.sh" <<EOR
#!/bin/sh
# Managed by Navirack (install.sh): (re)starts Navirack's reverse proxy. Only a gsm-proxy created by Navirack is ever replaced.
set -eu
if docker inspect gsm-proxy >/dev/null 2>&1; then
  [ "\$(docker inspect -f '{{index .Config.Labels "gsm.role"}}' gsm-proxy)" = proxy ] || { echo "gsm-proxy existe sans avoir été créé par Navirack : non touché" >&2; exit 1; }
  docker rm -f gsm-proxy >/dev/null
fi
docker run -d --name gsm-proxy --restart unless-stopped \\
  --label gsm.managed=true --label gsm.role=proxy --label managed-by=gsm \\
  --network "gsm-edge" -p 18080:80 \\
  -v /var/run/docker.sock:/var/run/docker.sock:ro \\
  -v "$D/proxy/traefik.yml:/etc/traefik/traefik.yml:ro" \\
  -v "$D/proxy/dynamic:/etc/traefik/dynamic:ro" \\
  -v "$D/proxy/acme:/acme" \\
  traefik:v3 >/dev/null
EOR
sh "$D/proxy/run.sh"
printf 'AGENT_PROXY_MODE=navirack\nAGENT_EDGE_NETWORK=gsm-edge\nAGENT_BUILDER=\n' > "$D/agent.env"
get() { curl -s -m 3 -H 'Host: shop.test' http://127.0.0.1:18080/ 2>/dev/null; }
i=0; until get | grep -q boutique; do i=$((i + 1)); [ $i -gt 30 ] && break; sleep 1; done
check "ancien site servi par gsm-proxy" "curl -s -m 3 -H 'Host: shop.test' http://127.0.0.1:18080/ | grep -q 'boutique en ligne'"
SUM_BEFORE=$(docker run --rm -v gsm_vol_shop:/v alpine:3.21 sh -c 'cd /v && find . -exec stat -c "%n %s %u %a %F" {} \; | sort | md5sum; md5sum uploads/2026/photo.jpg')

echo "2. The current agent starts and moves the server"
# Availability during the move: one request every 0.2 s.
(while :; do if get | grep -q boutique; then echo up; else echo down; fi; sleep 0.2; done) > "$T/probe" 2>/dev/null &
PROBE_PID=$!
( set -a; . "$D/agent.env"; NAVIRACK_DATA=$D AGENT_SOCKET=$T/agent.sock AGENT_TOKEN=test-token-0123456789abcdef AGENT_MARIADB_CONTAINER=none \
  exec "$T/navirack-agent" ) > "$T/agent.log" 2>&1 &
AGENT_PID=$!
i=0; until grep -q '"pending":\[\]' "$D/engine/rename-status.json" 2>/dev/null && ! docker network inspect gsm-edge >/dev/null 2>&1; do
  i=$((i + 1)); [ $i -gt 180 ] && break; sleep 1; done
sleep 2; kill "$PROBE_PID" 2>/dev/null; PROBE_PID=
sed 's/^/    agent: /' "$T/agent.log"
check "plus aucun conteneur, volume ni réseau gsm" "! docker ps -a --format '{{.Names}}' | grep -q '^gsm' && ! docker volume ls -q | grep -q '^gsm' && ! docker network ls --format '{{.Name}}' | grep -q '^gsm'"
check "site navirack-shop en marche, étiquettes navirack" "[ \"\$(docker inspect -f '{{.State.Running}} {{index .Config.Labels \"navirack.managed\"}} {{index .Config.Labels \"navirack.env\"}}' navirack-shop)\" = 'true true shop' ]"
check "site servi par navirack-proxy (routes et middleware renommés)" "curl -s -m 3 -i -H 'Host: shop.test' http://127.0.0.1:18080/ | grep -q 'X-Shop: oui' && docker inspect navirack-proxy >/dev/null"
SUM_AFTER=$(docker run --rm -v navirack_vol_shop:/v alpine:3.21 sh -c 'cd /v && find . -exec stat -c "%n %s %u %a %F" {} \; | sort | md5sum; md5sum uploads/2026/photo.jpg')
check "fichiers du site identiques (noms, tailles, propriétaires, droits, liens, contenu)" "[ \"$SUM_BEFORE\" = \"$SUM_AFTER\" ]"
check "base PostgreSQL déplacée : 5000 commandes" "docker exec navirackdb-postgresql-shop psql -U app -d app -tAc 'select count(*) from orders' | grep -qx 5000"
check "variables du site : hôte de la base renommé" "grep -q '@navirackdb-postgresql-shop:5432' $D/engine/shop/env"
check "image du site renommée (navirack-site/), ancien nom retiré" "docker image inspect navirack-site/shop:j1764400001-aaaaaa >/dev/null && ! docker image inspect gsm-site/shop:j1764400001-aaaaaa >/dev/null"
check "configuration du proxy : nouveaux noms seulement" "! grep -qi gsm $D/proxy/traefik.yml $D/proxy/run.sh $D/proxy/dynamic/site-shop.yml $D/agent.env && grep -q navirackle $D/proxy/traefik.yml"
check "certificats gardés sous le résolveur renommé" "grep -q '\"navirackle\":' $D/proxy/acme/acme.json && grep -q shop.test $D/proxy/acme/acme.json"
down=$(grep -c down "$T/probe"); total=$(wc -l < "$T/probe")
echo "    disponibilité pendant le passage : $down requête(s) sans réponse sur $total (0,2 s chacune)"
check "coupure courte pendant le passage (moins de 15 s)" "[ $down -lt 75 ]"

echo "3. Restart: nothing left to move"
kill "$AGENT_PID"; wait "$AGENT_PID" 2>/dev/null
( set -a; . "$D/agent.env"; NAVIRACK_DATA=$D AGENT_SOCKET=$T/agent.sock AGENT_TOKEN=test-token-0123456789abcdef AGENT_MARIADB_CONTAINER=none \
  exec "$T/navirack-agent" ) > "$T/agent2.log" 2>&1 &
AGENT_PID=$!
sleep 3
sed "s/^/    agent: /" "$T/agent2.log"
check "second démarrage : rien à déplacer, site toujours servi" "! grep -q 'rename:' $T/agent2.log && curl -s -m 3 -H 'Host: shop.test' http://127.0.0.1:18080/ | grep -q 'boutique en ligne'"
echo
echo "$PASS réussi(s), $FAIL échec(s)"
[ "$FAIL" = 0 ]
