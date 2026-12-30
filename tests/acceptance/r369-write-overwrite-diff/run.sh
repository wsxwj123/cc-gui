#!/usr/bin/env bash
# r369-write-overwrite-diff 纯黑盒 HTTP API 验收入口（T01–T04）
set -euo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
cd "$WORKTREE"

node --test "$SUITE/write-overwrite-diff.test.mjs" "$@"
