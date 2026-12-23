#!/usr/bin/env bash
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
RUN_DIR="/private/var/tmp/cgui-r305-runtime-$$"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "r305-darwin-media-fix 验收套件仅适用于 macOS (Darwin)，当前系统: $(uname -s)" >&2
  exit 1
fi

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI CGUI_MEDIA_KEY_HELPER_PATH http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy

mkdir -p "$RUN_DIR"

cleanup() {
  node -e 'for (const p of process.argv.slice(1)) { try { require("fs").rmSync(p, { recursive: true, force: true }); } catch {} }' "$RUN_DIR" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

R305_RUN_DIR="$RUN_DIR" node "$SUITE/check-api.mjs" "$@"
