#!/usr/bin/env bash
# Removes the local cluster and everything in it (spec 012 quickstart). deploy/k3d/local.env is kept.
set -euo pipefail
k3d cluster delete vaticeno
