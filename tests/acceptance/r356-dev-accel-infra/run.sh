#!/usr/bin/env bash
# r356-dev-accel-infra 纯黑盒验收一键入口（T01–T05）
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

cd "$WORKTREE"
node --test "$SUITE/01-accel-infra.test.mjs" "$@"
