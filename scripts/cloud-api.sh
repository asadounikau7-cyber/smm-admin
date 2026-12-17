#!/usr/bin/env bash
# Admin API from the Claude cloud (no browser, no keys): pushes a request to the cloud-req branch,
# GitHub Actions calls the admin with its OIDC token and commits response.json back.
# Usage: scripts/cloud-api.sh '[{"method":"GET","path":"/api/v1/report"}]' > out.json
#   Each call: {method, path (/api/...), body?}. Prints response.json: {id, at, results:[{path,status,body}]}.
set -euo pipefail
CALLS="${1:?calls JSON array}"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
W="${CLOUD_API_DIR:-${TMPDIR:-/tmp}/smm-cloud-req}"
if [ ! -d "$W/.git" ] && [ ! -f "$W/.git" ]; then
  git -C "$REPO_DIR" fetch -q origin cloud-req
  git -C "$REPO_DIR" worktree add -q --detach "$W" origin/cloud-req >/dev/null 2>&1 || git clone -q -b cloud-req "$(git -C "$REPO_DIR" remote get-url origin)" "$W"
fi
cd "$W"
ID="r$(date +%s)$RANDOM"
for try in 1 2 3 4; do
  git fetch -q origin cloud-req && git checkout -q --detach origin/cloud-req
  node -e 'const fs=require("fs");fs.writeFileSync("request.json",JSON.stringify({id:process.argv[1],calls:JSON.parse(process.argv[2])}))' "$ID" "$CALLS"
  git add request.json
  git -c user.name=claude-cloud -c user.email=claude-cloud@users.noreply.github.com commit -qm "request $ID"
  if git push -q origin HEAD:cloud-req 2>/dev/null; then break; fi
  sleep $((try * 3))
done
for i in $(seq 1 60); do
  sleep 8
  git fetch -q origin cloud-req 2>/dev/null || continue
  if git show origin/cloud-req:response.json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.exit(JSON.parse(s).id===process.argv[1]?0:1))' "$ID"; then
    git show origin/cloud-req:response.json
    exit 0
  fi
done
echo "no response for $ID after 8 min (GitHub Actions run failed or queued)" >&2
exit 1
