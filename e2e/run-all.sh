#!/bin/sh
# Full browser regression: fresh server, main journey, second client, crawls (desktop + mobile), interactive flows.
cd "$(dirname "$0")"
./reset.sh
timeout 220 node ui.mjs > /tmp/ui-run.log 2>&1; tail -1 /tmp/ui-run.log
J='-H content-type:application/json'; C=$(mktemp)
curl -s -c $C $J -X POST localhost:3001/api/auth/login -d '{"email":"admin@navirack.local","password":"admin-password-123"}' >/dev/null
R=$(curl -s -b $C $J -X POST localhost:3001/api/clients -d '{"name":"Garage Bamba","plan_id":1,"owner":{"name":"Moussa Bamba","email":"moussa@bamba.ci"}}')
CID=$(echo "$R" | node -pe 'JSON.parse(require("fs").readFileSync(0)).client.id'); PW=$(echo "$R" | node -pe 'JSON.parse(require("fs").readFileSync(0)).initialPassword')
curl -s -b $C $J -X POST localhost:3001/api/sites -d "{\"client_id\":$CID,\"name\":\"API atelier\",\"runtime_pack\":\"node\",\"mode\":\"git\",\"git_repo\":\"https://github.com/exemple/atelier.git\",\"git_branch\":\"main\"}" >/dev/null
sleep 4
for a in "admin admin@navirack.local admin-password-123 x" "adminmobile admin@navirack.local admin-password-123 mobile" "owner moussa@bamba.ci $PW x" "ownermobile moussa@bamba.ci $PW mobile"; do
  set -- $a; timeout 300 node crawl.mjs $1 $2 $3 $4 2>&1 | tail -n +2
done
timeout 600 node flows.mjs
