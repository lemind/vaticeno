#!/usr/bin/env bash
# Fails when an image holds anything .dockerignore keeps out: secrets, state, git, installs from a laptop, recordings
# (spec 012 T1229). Usage: deploy/docker/check-image.sh <image>
set -euo pipefail
image="$1"
found="$(docker run --rm --entrypoint sh "$image" -c \
  'cd /app && ls -d .env* .state .git .venv fixtures/replay 2>/dev/null; true')"
# node_modules belongs in the Node image (installed inside it), never a copied one: a .package-lock.json from npm ci is
# the mark of an install made in the image.
if docker run --rm --entrypoint sh "$image" -c 'test -d /app/node_modules && ! test -f /app/node_modules/.package-lock.json'; then
  found="$found node_modules(copied)"
fi
if [ -n "${found// /}" ]; then
  echo "$image holds what it must not: $found" >&2
  exit 1
fi
echo "$image: no secrets, state or recordings"
