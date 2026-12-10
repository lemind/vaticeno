#!/usr/bin/env bash
# The local cluster (spec 012 quickstart step 1): images, Secrets, keda and monitoring, infra, the app, 200 claims.
# Nothing here touches production or X; a rerun upgrades in place.
set -euo pipefail
cd "$(dirname "$0")/../.."

CLUSTER=vaticeno
NS=vaticeno
# Installed on a fresh k3d cluster on 2026-12-09 (T1236a).
KEDA_CHART_VERSION=2.17.2
PROMETHEUS_CHART_VERSION=75.15.1

for tool in docker k3d kubectl helm forge jq; do
  command -v "$tool" >/dev/null || { echo "$tool is not installed (quickstart, Prerequisites)" >&2; exit 1; }
done

# 1. The cluster; its load balancer serves the ingress on localhost:$PORT (K3D_PORT when 8080 is taken).
PORT="${K3D_PORT:-8080}"
if ! k3d cluster list "$CLUSTER" >/dev/null 2>&1; then
  # The API on loopback: reachable from this machine alone, and past any HTTP proxy that honours NO_PROXY.
  k3d cluster create "$CLUSTER" --api-port 127.0.0.1:6550 --port "$PORT:80@loadbalancer" --wait
fi
kubectl config use-context "k3d-$CLUSTER" >/dev/null

# 2. Both images, tagged with the commit (and the time when the tree has changes), so an upgrade replaces the pods.
COMMIT="$(git rev-parse HEAD)"
TAG="$(git rev-parse --short HEAD)"
git diff --quiet HEAD || TAG="$TAG-$(date -u +%Y%m%d%H%M%S)"
for name in node python; do
  docker build -q -f "deploy/docker/$name.Dockerfile" --build-arg COMMIT="$COMMIT" \
    --build-arg BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)" -t "vaticeno-$name:$TAG" . >/dev/null
  deploy/docker/check-image.sh "vaticeno-$name:$TAG"
done
k3d image import -c "$CLUSTER" "vaticeno-node:$TAG" "vaticeno-python:$TAG"

# 3. Local secrets, written once, never committed (.gitignore). The hash is quoted: it holds $. The oracle key is
# anvil's public test account 1, as files/deploy-escrow.sh names it.
ENV_FILE=deploy/k3d/local.env
if [ ! -f "$ENV_FILE" ]; then
  status_password="$(openssl rand -hex 12)"
  (umask 077 && cat > "$ENV_FILE") <<LOCAL
DB_PASSWORD=$(openssl rand -hex 16)
X_TOKEN_KEY=$(openssl rand -base64 32)
STATUS_PASSWORD=$status_password
STATUS_PASSWORD_HASH='$(docker run --rm "vaticeno-python:$TAG" python -c \
  "from status.auth import hash_password; print(hash_password('$status_password'))")'
STATUS_SECRET=$(openssl rand -hex 32)
ORACLE_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
LOCAL
  echo "wrote $ENV_FILE: the status page's password is in it"
fi
# shellcheck disable=SC1090
source "$ENV_FILE"

kubectl get namespace "$NS" >/dev/null 2>&1 || kubectl create namespace "$NS"
apply_secret() { kubectl -n "$NS" create secret generic "$@" --dry-run=client -o yaml | kubectl apply -f - >/dev/null; }
DB="postgres://postgres:$DB_PASSWORD"
apply_secret vaticeno-db --from-literal=password="$DB_PASSWORD"
# Stub credentials for X and the model: every call goes to the stub (values.yaml env), never the real services.
apply_secret vaticeno-secrets \
  --from-literal=DATABASE_URL="$DB@postgres:5432/vaticeno" \
  --from-literal=DATABASE_URL_TRANSACTION="$DB@pgbouncer:5432/vaticeno" \
  --from-literal=DATABASE_URL_RO="$DB@postgres:5432/vaticeno" \
  --from-literal=DATABASE_URL_SETTLE="$DB@postgres:5432/vaticeno" \
  --from-literal=DATABASE_URL_STATS="$DB@postgres:5432/vaticeno" \
  --from-literal=RABBITMQ_URL="amqp://vaticeno:dev@rabbitmq.$NS.svc:5672" \
  --from-literal=X_TOKEN_KEY="$X_TOKEN_KEY" \
  --from-literal=X_BEARER_TOKEN=stub --from-literal=X_API_KEY=stub --from-literal=X_API_KEY_SECRET=stub \
  --from-literal=X_ACCESS_TOKEN=stub --from-literal=X_ACCESS_TOKEN_SECRET=stub \
  --from-literal=X_BOT_USER_ID=1 --from-literal=X_OAUTH2_CLIENT_ID=stub --from-literal=X_OAUTH2_CLIENT_SECRET=stub \
  --from-literal=GEMINI_API_KEY=stub \
  --from-literal=STATUS_PASSWORD_HASH="$STATUS_PASSWORD_HASH" \
  --from-literal=STATUS_SECRET="$STATUS_SECRET"
apply_secret vaticeno-oracle-base-local --from-literal=oracle.key="$ORACLE_KEY"

# The escrow's bytecode for the deploy Job, built here: the chart never carries build output.
(cd contracts && forge build -q)
bytecode="$(mktemp -d)"
trap 'rm -rf "$bytecode"' EXIT
for contract in TestUsdc EscrowV2; do
  jq -r .bytecode.object "contracts/out/$contract.sol/$contract.json" > "$bytecode/$contract.bin"
done
kubectl -n "$NS" create configmap escrow-bytecode --from-file="$bytecode" --dry-run=client -o yaml \
  | kubectl apply -f - >/dev/null

# 4. The upstream releases first: their CRDs must exist before anything uses them (research R4).
helm repo add kedacore https://kedacore.github.io/charts >/dev/null 2>&1 || true
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts >/dev/null 2>&1 || true
helm repo update kedacore prometheus-community >/dev/null
helm upgrade --install keda kedacore/keda -n keda --create-namespace --version "$KEDA_CHART_VERSION" --wait
helm upgrade --install monitoring prometheus-community/kube-prometheus-stack -n monitoring --create-namespace \
  --version "$PROMETHEUS_CHART_VERSION" --wait --timeout 10m \
  --set grafana.ingress.enabled=true --set "grafana.ingress.hosts={grafana.localhost}" \
  --set grafana.sidecar.dashboards.searchNamespace=ALL \
  --set prometheus.prometheusSpec.podMonitorSelectorNilUsesHelmValues=false

# 5. The infrastructure, ready before the application's migration hook looks for the database.
helm upgrade --install infra deploy/helm/vaticeno-infra -n "$NS" \
  -f deploy/helm/vaticeno-infra/values-local.yaml --wait --timeout 10m
helm upgrade --install vaticeno deploy/helm/vaticeno -n "$NS" \
  -f deploy/helm/vaticeno/values-local.yaml \
  --set images.node="vaticeno-node:$TAG" --set images.python="vaticeno-python:$TAG" \
  --set status.origin="http://status.localhost:$PORT" \
  --wait --timeout 10m

# The bot posts to the stub with a stub token, imported as production imports its real one (T1211f); kept if present.
kubectl -n "$NS" exec deploy/bot -- sh -c 'printf "%s" "{\"access_token\":\"stub\",\"refresh_token\":\"stub\",\"expires_at\":\"2099-01-01T00:00:00.000Z\"}" > .state/x-oauth.json && node --import tsx src/cli/state-import.ts'

# 6. 200 claims for the pages, once; their events backfilled so the log has them.
count="$(kubectl -n "$NS" exec statefulset/postgres -- psql -U postgres -d vaticeno -tAc 'select count(*) from claims')"
if [ "$count" -lt 200 ]; then
  kubectl -n "$NS" exec deploy/bot -- node --import tsx src/cli/seed-claims.ts --count $((200 - count))
  kubectl -n "$NS" exec deploy/bot -- node --import tsx src/cli/events-backfill.ts
fi

echo
echo "pages:   http://localhost:$PORT"
echo "status:  http://status.localhost:$PORT (password: STATUS_PASSWORD in $ENV_FILE)"
echo "grafana: http://grafana.localhost:$PORT"
