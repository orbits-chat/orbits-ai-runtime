#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu
cd "$(dirname "$0")/.."
stack() { docker compose -f test/stack.yml -p "orbits-runtime-test-$$" "$@"; }
trap 'stack down --volumes >/dev/null 2>&1' EXIT
stack run --rm e2e || { stack logs --tail 30 orbits; exit 1; }
