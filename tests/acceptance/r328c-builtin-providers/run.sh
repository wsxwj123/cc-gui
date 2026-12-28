#!/usr/bin/env bash
set -euo pipefail
SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
cd "$WORKTREE"
exec node --test "$@" "$SUITE/builtin-providers.test.mjs"
