#!/usr/bin/env bash
# r329b-file-artifact-inline-comments 黑盒验收测试一键入口
# 端口段：6711-6739（硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799）
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
resolve_main_repo() {
  local common_dir
  common_dir="$(git -C "$WORKTREE" rev-parse --git-common-dir 2>/dev/null || true)"
  if [ -n "$common_dir" ]; then
    case "$common_dir" in
      /*|[A-Za-z]:/*|[A-Za-z]:\\*) ;;
      *) common_dir="$WORKTREE/$common_dir" ;;
    esac
    if [ -d "$common_dir" ]; then
      (cd "$common_dir" && cd .. && pwd)
      return 0
    fi
  fi
  case "$WORKTREE" in
    */.claude/worktrees/*) (cd "$WORKTREE/../../.." && pwd) ;;
    *) printf '%s\n' "$WORKTREE" ;;
  esac
}
MAIN_REPO="$(resolve_main_repo)"
OUT_BASE="${R329B_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r329b/test-output}"
RUN_DIR="/private/var/tmp/cgui-r329b-runtime-$$"
ROOT="$RUN_DIR/runtime-data"
HOME_DIR="$ROOT/home"
WS_DIR="$RUN_DIR/r329b-demo-workspace"
PIDFILE="$RUN_DIR/pids"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
is_port_denied() { case "$PROTECTED_PORTS" in *" $1 "*) return 0;; esac; return 1; }
is_port_free() { [ -z "$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true)" ]; }
pick_port() {
  local p
  for p in $(seq 6711 6739); do
    is_port_denied "$p" && continue
    if is_port_free "$p"; then echo "$p"; return 0; fi
  done
  echo "6711-6739 范围内未找到空闲端口" >&2
  return 1
}

if [ "${1:-}" = "--list" ]; then
  cd "$WORKTREE"
  exec npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
fi

if [ "${R329B_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R329B] 构建前端产物 (cd client && npx vite build)..."
  ( cd "$WORKTREE/client" && npx vite build )
fi
[ -f "$WORKTREE/client/dist/index.html" ] || { echo "client/dist/index.html 不存在" >&2; exit 1; }

BPORT="$(pick_port)"

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

mkdir -p "$HOME_DIR/.claude/projects" "$HOME_DIR/.claude-gui" "$WS_DIR/src" "$WS_DIR/docs" "$RUN_DIR" "$OUT_BASE"
: > "$PIDFILE"

node - "$WORKTREE" "$HOME_DIR" "$WS_DIR" <<'JS'
const fs = require('node:fs');
const path = require('node:path');

const worktree = process.argv[2];
const home = process.argv[3];
const wsPath = fs.realpathSync(process.argv[4]);
const pkgVer = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8')).version;

fs.writeFileSync(path.join(home, '.claude-gui', 'prefs.json'), JSON.stringify({ releaseNotesSeen: pkgVer }) + '\n');
fs.writeFileSync(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), new Date().toISOString() + '\n');
fs.writeFileSync(path.join(home, '.claude-gui', 'workspace-trust.json'), JSON.stringify({ trusted: [wsPath] }) + '\n');
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [wsPath]: { hasTrustDialogAccepted: true } } }, null, 2) + '\n');
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-opus-4-6' }) + '\n');

const sampleCodeFile = path.join(wsPath, 'src', 'pricing.js');
fs.writeFileSync(sampleCodeFile, [
  'export function applyDiscount(amount, rate) {',
  '  if (amount <= 0) return 0;',
  '  const discounted = amount * (1 - rate);',
  '  return Math.round(discounted * 100) / 100;',
  '}',
  '',
  'export function formatPrice(n) {',
  '  return `¥${Number(n || 0).toFixed(2)}`;',
  '}',
  '',
].join('\n'));

const sampleMdFile = path.join(wsPath, 'docs', 'guide.md');
fs.writeFileSync(sampleMdFile, [
  '# 计费说明文档',
  '',
  '所有折扣计算必须保留两位小数，并在边界输入时返回安全零值。',
  '',
  '```js',
  'const demo = applyDiscount(100, 0.15);',
  '```',
  '',
].join('\n'));

const artifactFile = path.join(wsPath, 'docs', 'design-spec.md');
const artifactMd = [
  '# 结算架构设计稿',
  '',
  '本模块负责订单金额汇总与优惠券分摊，要求在并发下保持幂等。',
  '',
  '## 关键步骤',
  '',
  '1. 校验商品价格与数量是否为非负有限数；',
  '2. 按比例分摊满减额度并修正尾差。',
  '',
].join('\n');
fs.writeFileSync(artifactFile, artifactMd);

const hash = wsPath.replace(/[^a-zA-Z0-9]/g, '-');
const pDir = path.join(home, '.claude', 'projects', hash);
fs.mkdirSync(pDir, { recursive: true });
fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }) + '\n');

function seedSession(sid, prompt, withArtifact, offsetMs) {
  const base = { parentUuid: null, isSidechain: false, userType: 'external', cwd: wsPath, sessionId: sid, version: '2.1.76', gitBranch: '' };
  const ts = Date.now() - offsetMs;
  const content = [];
  if (withArtifact) {
    content.push({
      type: 'tool_use',
      id: `toolu_write_${sid.slice(-4)}`,
      name: 'Write',
      input: {
        file_path: artifactFile,
        content: artifactMd,
      },
    });
    content.push({
      type: 'text',
      text: `已生成架构设计稿 ${path.basename(artifactFile)}。\n\n\`\`\`js\nexport function splitCoupon(total, parts) {\n  return parts.map((p) => Math.round((p / total) * 100));\n}\n\`\`\``,
    });
  } else {
    content.push({ type: 'text', text: '已确认工作区代码与文档说明。' });
  }
  const lines = [
    { type: 'summary', summary: prompt, leafUuid: `a-${sid}` },
    { ...base, type: 'user', isMeta: false, uuid: `u-${sid}`, timestamp: new Date(ts).toISOString(), message: { role: 'user', content: prompt } },
    {
      ...base,
      parentUuid: `u-${sid}`,
      type: 'assistant',
      uuid: `a-${sid}`,
      timestamp: new Date(ts + 1000).toISOString(),
      message: {
        id: `msg-${sid}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        stop_reason: 'end_turn',
        content,
        usage: { input_tokens: 200, output_tokens: 80 },
      },
    },
  ];
  fs.writeFileSync(path.join(pDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

seedSession('22222222-3333-4444-8555-666666663291', 'R329B_SESSION_A 计费文档与代码评审', true, 120_000);
seedSession('22222222-3333-4444-8555-666666663292', 'R329B_SESSION_B 独立对比会话', false, 60_000);
JS

SBPROFILE="$RUN_DIR/sandbox.sb"
cat > "$SBPROFILE" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:$BPORT"))
(deny process-exec (literal "/usr/bin/security"))
SBEOF

cleanup() {
  local _name pid i alive
  if [ -f "$PIDFILE" ]; then
    while read -r _name pid; do
      [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    for i in 1 2 3 4 5 6 7 8 9 10; do
      alive=0
      while read -r _name pid; do
        if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi
      done < "$PIDFILE"
      [ "$alive" = 0 ] && break
      perl -e 'select(undef,undef,undef,0.3)'
    done
    while read -r _name pid; do
      [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true
    done < "$PIDFILE"
  fi
  node -e 'for (const p of process.argv.slice(1)) { try { require("node:fs").rmSync(p, { recursive: true, force: true }); } catch {} }' "$RUN_DIR" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

CUPRE_URL="$(node -e 'console.log(require("node:url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"
USE_SANDBOX=0
if command -v sandbox-exec >/dev/null 2>&1 && sandbox-exec -f "$SBPROFILE" /usr/bin/true 2>/dev/null; then
  USE_SANDBOX=1
fi

if [ "$USE_SANDBOX" = 1 ]; then
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    sandbox-exec -f "$SBPROFILE" node --import "$CUPRE_URL" "$WORKTREE/server/index.js" > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
else
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    node --import "$CUPRE_URL" "$WORKTREE/server/index.js" > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
fi
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  perl -e 'select(undef,undef,undef,0.25)'
done
curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null || {
  echo "后端启动失败（端口 $BPORT）" >&2
  tail -n 30 "$RUN_DIR/server.stderr.log" >&2 || true
  exit 1
}

# 经公开接口关闭首启开箱向导，避免向导遮罩干扰文件与产物评论交互测试
curl -sf -m 2 -X POST "http://127.0.0.1:$BPORT/api/onboarding/dismiss" \
  -H 'Content-Type: application/json' -d '{"mode":"dismiss"}' >/dev/null || true

export R329B_BASE_URL="http://127.0.0.1:$BPORT"
export R329B_OUTPUT_DIR="$OUT_BASE"
echo "[R329B] 隔离实例就绪：$R329B_BASE_URL（browser=${R329B_BROWSER:-chromium}，output=$OUT_BASE）"

set +e
cd "$WORKTREE"
npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
rc=$?
echo "R329B-EXIT $rc"
exit "$rc"
