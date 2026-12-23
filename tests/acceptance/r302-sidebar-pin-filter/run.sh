#!/usr/bin/env bash
# r302-sidebar-pin-filter 纯黑盒隔离验收套件入口
# 用法：
#   bash tests/acceptance/r302-sidebar-pin-filter/run.sh             # 全量（API 7 条 + UI 17 条 = 24 条）
#   bash tests/acceptance/r302-sidebar-pin-filter/run.sh --api-only  # 仅跑后端 HTTP/WS 黑盒（T01–T07）
#   bash tests/acceptance/r302-sidebar-pin-filter/run.sh --ui-only   # 仅跑前端 WebKit 黑盒（T08–T24，可透传 Playwright 参数）
set -uo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
OUT_BASE="${R302_OUTPUT_DIR:-/private/var/tmp/pw-results-r302-sidebar-pin-filter}"
RUN_DIR="/private/var/tmp/cgui-r302-runtime-$$"
ROOT="$RUN_DIR/runtime-data"
WS_ROOT="/private/var/tmp/cgui-r302-ws-$$"
PIDFILE="$RUN_DIR/pids"
VITE_CACHE="$RUN_DIR/vite-cache"
FAKEBIN="$RUN_DIR/fakebin"

MODE="all"
PW_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --api-only) MODE="api" ;;
    --ui-only) MODE="ui" ;;
    *) PW_ARGS+=("$arg") ;;
  esac
done

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
is_port_denied() { case "$PROTECTED_PORTS" in *" $1 "*) return 0;; esac; return 1; }
is_port_free() { [ -z "$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true)" ]; }
pick_port() {
  local used="$1" start="$2" p
  for p in $(seq "$start" 6999); do
    is_port_denied "$p" && continue
    case " $used " in *" $p "*) continue;; esac
    if is_port_free "$p"; then echo "$p"; return 0; fi
  done
  echo "6700-6999 范围内未找到空闲端口" >&2
  return 1
}

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY="127.0.0.1,localhost"
export no_proxy="127.0.0.1,localhost"

mkdir -p "$RUN_DIR" "$ROOT/home/.claude/projects" "$ROOT/home/.claude-gui" "$ROOT/home/fake-claude" "$WS_ROOT" "$OUT_BASE" "$VITE_CACHE" "$FAKEBIN"
: > "$PIDFILE"

NODE_BIN="$(command -v node)"
cat > "$FAKEBIN/claude" <<EOF
#!/bin/sh
exec "$NODE_BIN" "$SUITE/helpers/fake-claude.mjs" "\$@"
EOF
chmod 0755 "$FAKEBIN/claude" "$SUITE/helpers/fake-claude.mjs"

SBPROFILE="$RUN_DIR/deny-ports.sb"
{
  echo '(version 1)'
  echo '(allow default)'
  for p in 6677 6689 6710 8788 8789 8798 8799; do
    echo "(deny network-outbound (remote ip \"*:$p\"))"
    echo "(deny network-bind (local ip \"*:$p\"))"
    echo "(deny network-inbound (local ip \"*:$p\"))"
  done
} > "$SBPROFILE"

USE_SANDBOX=0
if command -v sandbox-exec >/dev/null 2>&1 && sandbox-exec -f "$SBPROFILE" /usr/bin/true 2>/dev/null; then
  USE_SANDBOX=1
fi

CUPRE_URL=""
NOOUT_URL=""
if [ -f "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" ]; then
  CUPRE_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"
fi
if [ -f "$WORKTREE/tests/unit/q8-helpers/no-outbound.mjs" ]; then
  NOOUT_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/no-outbound.mjs")"
fi

cleanup() {
  # 恢复测试中可能改为 000 的权限位，确保清理成功
  chmod -R u+rwx "$RUN_DIR" "$WS_ROOT" 2>/dev/null || true
  if [ -f "$PIDFILE" ]; then
    while read -r _ pid; do
      [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    sleep 0.5
    while read -r _ pid; do
      [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true
    done < "$PIDFILE"
  fi
  node -e 'for (const p of process.argv.slice(1)) { try { require("fs").rmSync(p, { recursive: true, force: true }); } catch {} }' "$WS_ROOT" "$RUN_DIR" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

API_RC=0
UI_RC=0

# ───────── 第一段：后端 HTTP / WS 黑盒验收（T01–T07）─────────
if [ "$MODE" = "all" ] || [ "$MODE" = "api" ]; then
  echo "=== [r302-sidebar-pin-filter] 第一段：后端 API/WS 黑盒验收（T01–T07） ==="
  R302_RUN_DIR="$RUN_DIR" \
  R302_WS_ROOT="$WS_ROOT" \
  R302_FAKEBIN="$FAKEBIN" \
  R302_SBPROFILE="$SBPROFILE" \
  R302_USE_SANDBOX="$USE_SANDBOX" \
  R302_CUPRE_URL="$CUPRE_URL" \
  R302_NOOUT_URL="$NOOUT_URL" \
  R302_PIDFILE="$PIDFILE" \
  node "$SUITE/check-api.mjs"
  API_RC=$?
  echo "=== [r302-sidebar-pin-filter] 第一段退出码: $API_RC ==="
fi

# ───────── 第二段：前端 WebKit 黑盒验收（T08–T24）─────────
if [ "$MODE" = "all" ] || [ "$MODE" = "ui" ]; then
  echo "=== [r302-sidebar-pin-filter] 第二段：前端 WebKit 黑盒验收（T08–T24） ==="
  BPORT="$(pick_port "" 6860)" || exit 1
  VPORT="$(pick_port "$BPORT" "$((BPORT + 1))")" || exit 1

  UI_HOME="$ROOT/home"
  UI_CTL="$UI_HOME/fake-claude"
  MANIFEST_FILE="$RUN_DIR/ui-fixtures.json"

  APP_VER="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$WORKTREE/package.json")"
  printf '{"releaseNotesSeen":"%s"}\n' "$APP_VER" > "$UI_HOME/.claude-gui/prefs.json"
  printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$UI_HOME/.claude-gui/permission-guide-shown.flag"
  printf '{"model":"claude-sonnet-4-6"}\n' > "$UI_HOME/.claude/settings.json"

  # 构造受信任工作区、真实 Git Worktree 与多时间档/归档种子会话，输出清单供 spec 读取
  node - "$UI_HOME" "$WS_ROOT" "$MANIFEST_FILE" <<'JS'
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const [home, wsRootRaw, manifestFile] = process.argv.slice(2);
const wsRoot = fs.realpathSync(wsRootRaw);
const encodeHash = (p) => p.replace(/[^a-zA-Z0-9-]/g, '-');
const now = Date.now();
const DAY = 86_400_000;

const gitEnv = {
  PATH: process.env.PATH || '',
  HOME: '/nonexistent',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'R302 Test',
  GIT_AUTHOR_EMAIL: 'r302@example.com',
  GIT_COMMITTER_NAME: 'R302 Test',
  GIT_COMMITTER_EMAIL: 'r302@example.com',
};

function ensureProject(dirPath, addedAt = now) {
  fs.mkdirSync(dirPath, { recursive: true });
  const real = fs.realpathSync(dirPath);
  const hash = encodeHash(real);
  const pDir = path.join(home, '.claude', 'projects', hash);
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: real, addedAt }));
  return { name: path.basename(real), path: real, hash, pDir };
}

function seedSession(proj, { sid, title, reply, ageMs = 60_000, archived = false }) {
  const tEnd = now - ageMs;
  const tsUser = new Date(tEnd - 1000).toISOString();
  const tsAsst = new Date(tEnd).toISOString();
  const lines = [
    { type: 'summary', summary: title, leafUuid: `${sid}-a1` },
    {
      isSidechain: false, userType: 'external', entrypoint: 'cli',
      cwd: proj.path, sessionId: sid, version: '2.1.345', gitBranch: '',
      type: 'user', uuid: `${sid}-u0`, parentUuid: null, timestamp: tsUser,
      message: { role: 'user', content: title },
    },
    {
      isSidechain: false, userType: 'external', entrypoint: 'cli',
      cwd: proj.path, sessionId: sid, version: '2.1.345', gitBranch: '',
      type: 'assistant', uuid: `${sid}-a1`, parentUuid: `${sid}-u0`, timestamp: tsAsst,
      message: {
        id: `msg_${sid.slice(0, 8)}`, type: 'message', role: 'assistant',
        model: 'claude-sonnet-4-6', content: [{ type: 'text', text: reply || `回复正文 ${title}` }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 8 },
      },
    },
  ];
  const file = path.join(proj.pDir, `${sid}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const sec = tEnd / 1000;
  fs.utimesSync(file, sec, sec);
  if (archived) {
    const af = path.join(proj.pDir, `${sid}.jsonl.archived`);
    fs.writeFileSync(af, '');
    fs.utimesSync(af, sec, sec);
  }
  return { sid, title, reply: reply || `回复正文 ${title}`, file, archived };
}

// 1. Alpha 工作区（真实 Git 仓，支持创建 Worktree 与多时间档/归档测试）
const alphaDir = path.join(wsRoot, 'r302-ws-alpha');
fs.mkdirSync(alphaDir, { recursive: true });
spawnSync('git', ['-C', alphaDir, 'init', '-b', 'main'], { env: gitEnv });
spawnSync('git', ['-C', alphaDir, 'config', 'user.name', 'R302 Test'], { env: gitEnv });
spawnSync('git', ['-C', alphaDir, 'config', 'user.email', 'r302@example.com'], { env: gitEnv });
fs.writeFileSync(path.join(alphaDir, 'README.md'), '# alpha\n');
spawnSync('git', ['-C', alphaDir, 'add', 'README.md'], { env: gitEnv });
spawnSync('git', ['-C', alphaDir, 'commit', '-m', 'init'], { env: gitEnv });
const alpha = ensureProject(alphaDir, now - 10_000);

const alphaSessions = {
  today: seedSession(alpha, { sid: '00000000-0000-4000-8000-000000302001', title: 'R302-ALPHA-TODAY 今日焦点会话', reply: 'ALPHA_TODAY_BODY_MARKER', ageMs: 5 * 60_000 }),
  d3: seedSession(alpha, { sid: '00000000-0000-4000-8000-000000302002', title: 'R302-ALPHA-3D 三天前会话', ageMs: 3 * DAY }),
  d15: seedSession(alpha, { sid: '00000000-0000-4000-8000-000000302003', title: 'R302-ALPHA-15D 十五天前会话', ageMs: 15 * DAY }),
  d60: seedSession(alpha, { sid: '00000000-0000-4000-8000-000000302004', title: 'R302-ALPHA-60D 六十天前会话', ageMs: 60 * DAY }),
  archived: seedSession(alpha, { sid: '00000000-0000-4000-8000-000000302005', title: 'R302-ALPHA-ARCH 已归档历史会话', ageMs: 2 * 60_000, archived: true }),
};

// 2. 真实 Git Worktree 工作区 W（位于 alpha/.claude/worktrees/r302-wt-branch）
const wtDir = path.join(alpha.path, '.claude', 'worktrees', 'r302-wt-branch');
fs.mkdirSync(path.dirname(wtDir), { recursive: true });
spawnSync('git', ['-C', alpha.path, 'worktree', 'add', '-b', 'r302-wt-branch', wtDir, 'main'], { env: gitEnv });
const wt = ensureProject(wtDir, now - 15_000);
const wtSessions = {
  s1: seedSession(wt, { sid: '00000000-0000-4000-8000-000000302091', title: 'R302-WT-S1 工作树会话', ageMs: 4 * 60_000 }),
};

// 3. Beta 工作区（初始无归档会话，适合 B02 / B10 / B11 / B13）
const beta = ensureProject(path.join(wsRoot, 'r302-ws-beta'), now - 20_000);
const betaSessions = {
  s1: seedSession(beta, { sid: '00000000-0000-4000-8000-000000302011', title: 'R302-BETA-S1 置顶直达测试', reply: 'BETA_S1_LOADED_MARKER_981', ageMs: 3 * 60_000 }),
  s2: seedSession(beta, { sid: '00000000-0000-4000-8000-000000302012', title: 'R302-BETA-S2 归档同步测试', reply: 'BETA_S2_BODY', ageMs: 6 * 60_000 }),
  s3: seedSession(beta, { sid: '00000000-0000-4000-8000-000000302013', title: 'R302-BETA-S3 删除撤销测试A', reply: 'BETA_S3_BODY', ageMs: 7 * 60_000 }),
  s4: seedSession(beta, { sid: '00000000-0000-4000-8000-000000302014', title: 'R302-BETA-S4 删除撤销测试B', reply: 'BETA_S4_BODY', ageMs: 8 * 60_000 }),
  s5: seedSession(beta, { sid: '00000000-0000-4000-8000-000000302015', title: 'R302-BETA-S5 批量去重测试', reply: 'BETA_S5_BODY', ageMs: 9 * 60_000 }),
};

// 4. Gamma 工作区（专门用于运行中/待审批授权状态测试，避免污染其他工作区）
const gamma = ensureProject(path.join(wsRoot, 'r302-ws-gamma'), now - 30_000);
const gammaSessions = {
  run: seedSession(gamma, { sid: '00000000-0000-4000-8000-000000302021', title: 'R302-GAMMA-RUN 运行中测试会话', ageMs: 10 * 60_000 }),
  perm: seedSession(gamma, { sid: '00000000-0000-4000-8000-000000302022', title: 'R302-GAMMA-PERM 授权审批测试会话', ageMs: 11 * 60_000 }),
  unread: seedSession(gamma, { sid: '00000000-0000-4000-8000-000000302023', title: 'R302-GAMMA-UNREAD 刚完成未读会话', ageMs: 12 * 60_000 }),
};

// 5. PermDenied 工作区（专门用于 B06 权限受限置顶行 & B23 403 拒访优先级测试）
const denied = ensureProject(path.join(wsRoot, 'r302-ws-denied'), now - 40_000);
const deniedSessions = {
  s1: seedSession(denied, { sid: '00000000-0000-4000-8000-000000302031', title: 'R302-DENIED-S1 权限受限测试会话', ageMs: 13 * 60_000 }),
};

// 6. AutoOnly 工作区（专门用于 B19 仅含自动化会话空态提示测试，初始无人工会话）
const autoOnly = ensureProject(path.join(wsRoot, 'r302-ws-auto-only'), now - 45_000);

// 7. 14 个轻量填充工作区（确保侧栏必然溢出可滚动，服务于 B14 顶栏定位测试）
const pads = [];
for (let i = 1; i <= 14; i += 1) {
  const num = String(i).padStart(2, '0');
  const p = ensureProject(path.join(wsRoot, `r302-ws-pad-${num}`), now - (50 + i) * 60_000);
  const s = seedSession(p, {
    sid: `00000000-0000-4000-8000-0000003021${num}`,
    title: `R302-PAD-${num} 填充工作区会话`,
    ageMs: (40 + i) * DAY,
  });
  pads.push({ ...p, s1: s });
}

const allProjects = [alpha, wt, beta, gamma, denied, autoOnly, ...pads];
const trustedList = allProjects.map((p) => p.path);
const claudeProjects = {};
for (const p of trustedList) {
  claudeProjects[p] = { hasTrustDialogAccepted: true };
}
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: claudeProjects }, null, 2));
fs.writeFileSync(path.join(home, '.claude-gui', 'workspace-trust.json'), JSON.stringify({ trusted: trustedList }, null, 2));

fs.writeFileSync(manifestFile, JSON.stringify({
  home,
  wsRoot,
  alpha: { ...alpha, sessions: alphaSessions },
  wt: { ...wt, sessions: wtSessions },
  beta: { ...beta, sessions: betaSessions },
  gamma: { ...gamma, sessions: gammaSessions },
  denied: { ...denied, sessions: deniedSessions },
  autoOnly,
  pads,
}, null, 2));
JS

  NODE_OPTS_LIST=""
  [ -n "$NOOUT_URL" ] && NODE_OPTS_LIST="$NODE_OPTS_LIST --import=$NOOUT_URL"
  [ -n "$CUPRE_URL" ] && NODE_OPTS_LIST="$NODE_OPTS_LIST --import=$CUPRE_URL"

  if [ "$USE_SANDBOX" = 1 ]; then
    HOME="$UI_HOME" USERPROFILE="$UI_HOME" CU_TEST_HOME="$UI_HOME" PORT="$BPORT" \
      PATH="$FAKEBIN:$PATH" CGUI_FAKE_CLAUDE_DIR="$UI_CTL" \
      CGUI_DISABLE_FILE_WATCHER=1 \
      NODE_OPTIONS="$NODE_OPTS_LIST" \
      sandbox-exec -f "$SBPROFILE" node "$WORKTREE/server/index.js" > "$RUN_DIR/ui-server.log" 2>&1 &
  else
    HOME="$UI_HOME" USERPROFILE="$UI_HOME" CU_TEST_HOME="$UI_HOME" PORT="$BPORT" \
      PATH="$FAKEBIN:$PATH" CGUI_FAKE_CLAUDE_DIR="$UI_CTL" \
      CGUI_DISABLE_FILE_WATCHER=1 \
      NODE_OPTIONS="$NODE_OPTS_LIST" \
      node "$WORKTREE/server/index.js" > "$RUN_DIR/ui-server.log" 2>&1 &
  fi
  echo "ui-backend $!" >> "$PIDFILE"

  for _ in $(seq 1 60); do
    curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
    sleep 0.25
  done
  if ! curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null; then
    echo "前端验收隔离后端启动失败，日志如下：" >&2
    tail -n 40 "$RUN_DIR/ui-server.log" >&2 || true
    exit 1
  fi

  (
    cd "$WORKTREE/client"
    ISO_VITE_CACHE="$VITE_CACHE" ISO_BACKEND_PORT="$BPORT" \
      node node_modules/vite/bin/vite.js --config "$SUITE/vite.isolated.config.mjs" \
      --host 127.0.0.1 --port "$VPORT" --strictPort > "$RUN_DIR/vite.log" 2>&1
  ) &
  echo "vite $!" >> "$PIDFILE"

  for _ in $(seq 1 80); do
    curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$VPORT/" >/dev/null && break
    sleep 0.25
  done
  if ! curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$VPORT/" >/dev/null; then
    echo "隔离 Vite 启动失败，日志如下：" >&2
    tail -n 40 "$RUN_DIR/vite.log" >&2 || true
    exit 1
  fi

  if [ "${#PW_ARGS[@]}" -gt 0 ]; then
    (
      cd "$WORKTREE"
      R302_BASE_URL="http://127.0.0.1:$VPORT" \
      R302_BACKEND_URL="http://127.0.0.1:$BPORT" \
      R302_UI_HOME="$UI_HOME" \
      R302_UI_CTL="$UI_CTL" \
      R302_MANIFEST="$MANIFEST_FILE" \
      R302_OUTPUT_DIR="$OUT_BASE" \
      npx playwright test --config="$SUITE/playwright.config.mjs" "${PW_ARGS[@]}"
    )
  else
    (
      cd "$WORKTREE"
      R302_BASE_URL="http://127.0.0.1:$VPORT" \
      R302_BACKEND_URL="http://127.0.0.1:$BPORT" \
      R302_UI_HOME="$UI_HOME" \
      R302_UI_CTL="$UI_CTL" \
      R302_MANIFEST="$MANIFEST_FILE" \
      R302_OUTPUT_DIR="$OUT_BASE" \
      npx playwright test --config="$SUITE/playwright.config.mjs"
    )
  fi
  UI_RC=$?
  echo "=== [r302-sidebar-pin-filter] 第二段退出码: $UI_RC ==="
fi

if [ "$API_RC" -ne 0 ] || [ "$UI_RC" -ne 0 ]; then
  echo "[r302-sidebar-pin-filter] 验收汇总：API_RC=$API_RC, UI_RC=$UI_RC" >&2
  exit 1
fi
echo "[r302-sidebar-pin-filter] 全量验收通过！"
exit 0
