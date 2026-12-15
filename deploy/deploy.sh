#!/usr/bin/env bash
# Push code to the VPS and restart. Usage: deploy/deploy.sh root@HOST
# Secrets (.env*, .state/, /etc/vaticeno-settle) are NOT synced here: deploy/move.sh copies them (docs/server.md).
set -euo pipefail
HOST="${1:?usage: deploy/deploy.sh root@HOST}"
cd "$(dirname "$0")/.."

# One version per pull request, with its CHANGELOG.md entry; deploys while it is open keep it (owner, 2026-11-21).
# The site names the commit, so two deploys under one version stay told apart.
VERSION="$(node -p 'require("./package.json").version')"
COMMIT="$(git rev-parse HEAD)"
# rsync ships the working tree: only committed, pushed code, so the commit named on the site is what runs.
[[ -z "$(git status --porcelain)" ]] || { echo "uncommitted changes: commit them first" >&2; exit 1; }
[[ -n "$(git branch -r --contains "$COMMIT")" ]] || { echo "$COMMIT is not pushed: the site links its changelog" >&2; exit 1; }
grep -q "^## $VERSION " CHANGELOG.md || { echo "CHANGELOG.md has no entry for $VERSION" >&2; exit 1; }

# Nothing writes while the code and the history change under it: the bot, the feed timers and the settlement workers
# stop first, so an old process never changes a claim after its history is written, and no worker restarts into new
# code before the backfill (spec 012 data-model, review 2026-12-15). A deploy that stops partway leaves them stopped.
trap 'echo "deploy stopped partway: the bot and workers are stopped until a deploy finishes" >&2' ERR
ssh "$HOST" "systemctl stop vaticeno 'vaticeno-content-*.timer' 'vaticeno-settle' 'vaticeno-settle@*' 2>/dev/null || true"

# The server mirrors what git tracks: anything git ignores is neither sent nor kept there (3.3 GB of training
# files filled the droplet, 003 T387). Protected (P): what only the server makes — secrets, state, installs.
rsync -az --delete --delete-excluded \
  --filter 'P /.env*' --filter 'P /.state/' --filter 'P /.venv/' --filter 'P /node_modules/' \
  --filter 'P /.build-info.json' --filter 'P /*.egg-info/' \
  --exclude .git --filter ':- .gitignore' \
  ./ "$HOST:/opt/vaticeno/"
# What is running, written here and never inferred at runtime (003 FR-002). The node version is the
# server's, so it is read there; the commit and the time are this machine's.
DEPLOYED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
ssh "$HOST" "cd /opt/vaticeno && printf '{\"commit\":\"%s\",\"deployed_at\":\"%s\",\"node\":\"%s\",\"version\":\"%s\"}\n' \
  '$COMMIT' '$DEPLOYED_AT' \"\$(node --version)\" '$VERSION' > .build-info.json"
ssh "$HOST" 'cd /opt/vaticeno && chown -R vaticeno:vaticeno . && sudo -u vaticeno npm ci --no-audit --no-fund --omit=optional'
# Old claims get their events before new code adds any, so history comes first (spec 012 data-model). Stops the
# deploy while 0033 is not applied; a rerun writes nothing. The Kafka client is optional: the droplet runs no broker.
ssh "$HOST" 'cd /opt/vaticeno && sudo -u vaticeno node --env-file=.env --import tsx src/cli/events-backfill.ts'
ssh "$HOST" 'cd /opt/vaticeno && cp deploy/vaticeno.service /etc/systemd/system/ && systemctl daemon-reload \
  && systemctl restart vaticeno'
# The own feed runs from systemd timers, not from the bot (owner, 2026-11-09): copied and enabled on every deploy.
ssh "$HOST" 'cd /opt/vaticeno && cp deploy/vaticeno-content@.service deploy/vaticeno-content-*.timer /etc/systemd/system/ \
  && systemctl daemon-reload && systemctl enable --now vaticeno-content-{pool,original,record,event,race,verdict}.timer'
# The Monday digest was withdrawn (owner, 2026-12-07): its unit is switched off and removed where it is left over.
ssh "$HOST" 'systemctl disable --now vaticeno-content-digest.timer 2>/dev/null || true; \
  rm -f /etc/systemd/system/vaticeno-content-digest.timer && systemctl daemon-reload'

# The status page: its own virtualenv on the server, never rsynced, and localhost only (003 FR-004).
ssh "$HOST" 'cd /opt/vaticeno && test -x .venv/bin/pip || sudo -u vaticeno python3 -m venv --clear .venv; \
  sudo -u vaticeno .venv/bin/pip install -q --upgrade pip && sudo -u vaticeno .venv/bin/pip install -q ".[status,settle]" \
  && cp deploy/vaticeno-status.service /etc/systemd/system/ && systemctl daemon-reload \
  && systemctl enable --now vaticeno-status && systemctl restart vaticeno-status'

# The log cap in the repo is the one the server runs; journald restarts only when the cap changed.
ssh "$HOST" 'mkdir -p /etc/systemd/journald.conf.d && cd /etc/systemd/journald.conf.d \
  && { cmp -s /opt/vaticeno/deploy/journald-vaticeno.conf vaticeno.conf \
  || { cp /opt/vaticeno/deploy/journald-vaticeno.conf vaticeno.conf && systemctl restart systemd-journald; }; }'

# HTTPS: the Caddyfile in the repo is the one the server runs.
ssh "$HOST" 'cp /opt/vaticeno/deploy/Caddyfile /etc/caddy/Caddyfile && systemctl reload caddy'

# The settlement workers: the testnet one and one per market, each only where its env file is on the server.
# Stopped above, so each starts on this deploy's code; deploy/network-on.sh switches a market on or off.
ssh "$HOST" 'cd /opt/vaticeno && cp deploy/vaticeno-settle.service deploy/vaticeno-settle@.service /etc/systemd/system/ \
  && systemctl daemon-reload && { test ! -f /etc/vaticeno-settle/env || systemctl enable --now vaticeno-settle; } \
  && for f in /etc/vaticeno-settle/*/env; do test -f "$f" || continue; m=$(basename "$(dirname "$f")"); \
  systemctl enable --now "vaticeno-settle@$m"; done'
