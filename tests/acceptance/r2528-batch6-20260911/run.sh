#!/usr/bin/env bash
# r2528-batch6-20260911 一键断网沙箱运行脚本（R217-7）：
#   bash tests/acceptance/r2528-batch6-20260911/run.sh --collect             # 只检查用例收集（不起后端）
#   bash tests/acceptance/r2528-batch6-20260911/run.sh                       # 全量隔离运行（自动起假上游 + 断网沙箱后端）
#   bash tests/acceptance/r2528-batch6-20260911/run.sh -g 'R25-05|R25-25'    # 额外参数原样转给 playwright test
#
# 安全与隔离保证：
# 1. 硬拒用户装机与常驻代理端口 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799，启动前探测端口空闲，绝不抢占；
# 2. 数据根严格落在 tests/acceptance/r2528-batch6-20260911/.artifacts/runtime-data（满足 r2528-runtime.mjs 边界检查），
#    临时夹具清单落在 .artifacts/fixture-manifest.run.json（不污染仓库根目录或 fixture-manifest.local.json）；
# 3. 剥离宿主机 ANTHROPIC_* / CLAUDE_CODE_* / 代理环境变量；macOS 下以 sandbox-exec 封锁出站网络（仅放行回环测试端口）
#    并禁止访问 /usr/bin/security；
# 4. 退出时只按记录的 pid 停止自己拉起的后端、假上游及 cwd 落在本套件 fixture-workspace-r2528 下的残留 claude 进程。
set -uo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ART="$SUITE/.artifacts"
NODE="${NODE:-$(command -v node)}"

is_protected_port() {
  case " 6677 6689 6710 8788 8789 8798 8799 " in
    *" $1 "*) return 0 ;;
    *) return 1 ;;
  esac
}

pick_free_port() {
  local requested="${1:-}" start="${2:-6771}" end="${3:-6799}" exclude="${4:-}"
  if [ -n "$requested" ]; then
    if is_protected_port "$requested"; then
      echo "拒绝受保护端口 $requested" >&2
      return 1
    fi
    "$NODE" -e '
      const net = require("node:net");
      const banned = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
      const raw = String(process.argv[1] || "").trim();
      if (!/^\+?[0-9]+$/.test(raw)) {
        process.stderr.write(`非法端口 ${process.argv[1]}\n`);
        process.exit(2);
      }
      const p = Number.parseInt(raw, 10);
      if (!Number.isSafeInteger(p) || p < 1024 || p > 65535) {
        process.stderr.write(`非法端口 ${process.argv[1]}\n`);
        process.exit(2);
      }
      if (banned.has(p)) {
        process.stderr.write(`拒绝受保护端口 ${p}\n`);
        process.exit(3);
      }
      const s = net.createServer();
      s.once("error", () => {
        process.stderr.write(`端口 ${p} 不可用或已被占用，不抢占，退出\n`);
        process.exit(1);
      });
      s.listen(p, "127.0.0.1", () => s.close(() => {
        process.stdout.write(String(p));
        process.exit(0);
      }));
    ' "$requested"
    return $?
  fi
  "$NODE" -e '
    const net = require("node:net");
    const banned = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
    const start = Number(process.argv[1]), end = Number(process.argv[2]);
    const excluded = new Set(
      String(process.argv[3] || "")
        .split(",")
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isSafeInteger(n))
    );
    (async () => {
      for (let p = start; p <= end; p++) {
        if (banned.has(p) || excluded.has(p)) continue;
        const ok = await new Promise((res) => {
          const s = net.createServer();
          s.once("error", () => res(false));
          s.listen(p, "127.0.0.1", () => s.close(() => res(true)));
        });
        if (ok) { process.stdout.write(String(p)); process.exit(0); }
      }
      process.exit(1);
    })();
  ' "$start" "$end" "$exclude"
}

if [ "${1:-}" = "--collect" ]; then
  cd "$WORKTREE" || exit 1
  BASE_URL="http://127.0.0.1:6799" WORKTREE="$WORKTREE" \
    npx playwright test -c "$SUITE/playwright.config.mjs" --list
  exit $?
fi

BPORT="$(pick_free_port "${R2528_PORT:-}" 6771 6799 "")" || { echo "未能分配空闲后端端口" >&2; exit 1; }
UPORT="$(pick_free_port "${R2528_UPSTREAM_PORT:-}" 6771 6799 "$BPORT")" || { echo "未能分配空闲假上游端口" >&2; exit 1; }
STUB_PORT="$(pick_free_port "${R2528_STUB_PORT:-}" 6771 6799 "$BPORT,$UPORT")" || { echo "未能分配空闲 R28 stub 端口" >&2; exit 1; }

if [ "$BPORT" = "$UPORT" ] || [ "$BPORT" = "$STUB_PORT" ] || [ "$UPORT" = "$STUB_PORT" ]; then
  echo "后端/假上游/stub 端口不可重复: $BPORT / $UPORT / $STUB_PORT" >&2
  exit 1
fi

for v in $(env | grep -oE '^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_)[A-Za-z0-9_]*' || true); do unset "$v"; done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy CLAUDE_CONFIG_DIR
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

RUN_ID="run-$$-$(date +%s)"
ROOT="$ART/runtime-data/$RUN_ID"
WS="$ROOT/fixture-workspace-r2528"
HOME_DIR="$ROOT/home"
TMP_DIR="$ROOT/tmp"
MANIFEST="$ART/fixture-manifest.$RUN_ID.json"
PIDFILE="$ART/pids.$RUN_ID"
SB_FILE="$ART/sandbox.$RUN_ID.sb"

mkdir -p "$HOME_DIR/.claude/projects" "$HOME_DIR/.claude-gui" "$WS" "$TMP_DIR"
: > "$PIDFILE"

cleanup() {
  local name pid i alive
  # 1. 通过隔离后端枚举并停止落在本次 fixture-workspace 下的残留 claude 进程（复核 command 绝不误杀）
  if [ -n "${BPORT:-}" ]; then
    "$NODE" -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const { execFileSync } = require("node:child_process");
      const port = process.argv[1];
      const ws = process.argv[2];
      let realWs = ws;
      try { realWs = fs.realpathSync(ws); } catch {}
      const inWs = (cwd) =>
        cwd === ws || cwd.startsWith(ws + path.sep) ||
        cwd === realWs || cwd.startsWith(realWs + path.sep);
      (async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/processes`, { signal: AbortSignal.timeout(2000) });
          if (!r.ok) return;
          const d = await r.json();
          for (const p of (d.sessionProcesses || [])) {
            const pid = Number(p?.pid);
            if (!Number.isSafeInteger(pid) || pid <= 1) continue;
            if (typeof p?.cwd !== "string" || !inWs(p.cwd)) continue;
            let cmd = "";
            try { cmd = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }); } catch {}
            if (/claude/.test(cmd)) { try { process.kill(pid, "SIGTERM"); } catch {} }
          }
        } catch {}
      })();
    ' "$BPORT" "$WS" 2>/dev/null || true
  fi
  # 2. 按记录的 pid 优雅关闭自己拉起的后端与假上游
  if [ -f "$PIDFILE" ]; then
    while read -r name pid; do
      [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    for i in 1 2 3 4 5 6 7 8 9 10; do
      alive=0
      while read -r name pid; do
        if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi
      done < "$PIDFILE"
      [ "$alive" = 0 ] && break
      "$NODE" -e 'setTimeout(() => {}, 250)'
    done
    while read -r name pid; do
      if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
    done < "$PIDFILE"
    rm -f "$PIDFILE"
  fi
  rm -f "$MANIFEST" "$SB_FILE"
  if [ "${R2528_KEEP_ARTIFACTS:-0}" != "1" ]; then
    rm -rf "$ROOT"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 预置隔离 Claude 配置（指向本机假 Anthropic 上游，确保断网下零外网流量、秒级收尾）与可信工作区登记
cat > "$HOME_DIR/.claude/settings.json" <<JSONEOF
{
  "model": "claude-sonnet-4-6",
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:$UPORT",
    "ANTHROPIC_AUTH_TOKEN": "r2528-local-stub-key",
    "ANTHROPIC_API_KEY": "r2528-local-stub-key"
  }
}
JSONEOF

# 预置非官方 stubProvider（供 R28-01 / R28-15 使用；不写 openai-active.json，不触碰 8788）
STUB_PROVIDER_ID="r2528-stub-provider"
cat > "$HOME_DIR/.claude-gui/custom-providers.json" <<JSONEOF
[
  {
    "id": "$STUB_PROVIDER_ID",
    "name": "R28 Stub",
    "type": "openai",
    "baseURL": "http://127.0.0.1:$STUB_PORT",
    "apiKey": "r2528-stub-key",
    "models": ["r2528-stub-model"]
  }
]
JSONEOF

"$NODE" --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const m = await import(pathToFileURL(process.argv[1]).href);
  m.pretrustWorkspace(process.argv[2], process.argv[3]);
' "$SUITE/../pretrust.mjs" "$HOME_DIR" "$WS"

# 1. 启动极简本机假 Anthropic Messages 上游（只监听 127.0.0.1:$UPORT，秒返最小 SSE/JSON 响应）
"$NODE" -e '
  const http = require("node:http");
  const port = Number(process.argv[1]);
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {}
      if (req.url && req.url.includes("/messages/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 16 }));
        return;
      }
      if (req.url && req.url.includes("/messages")) {
        const model = body.model || "claude-sonnet-4-6";
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
          const emit = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
          emit("message_start", { type: "message_start", message: { id: "msg_r2528", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } });
          emit("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
          emit("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } });
          emit("content_block_stop", { type: "content_block_stop", index: 0 });
          emit("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
          emit("message_stop", { type: "message_stop" });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "msg_r2528", type: "message", role: "assistant", model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 2 } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  srv.listen(port, "127.0.0.1", () => {});
  process.on("SIGTERM", () => srv.close(() => process.exit(0)));
' "$UPORT" > "$ROOT/upstream.log" 2>&1 &
echo "upstream $!" >> "$PIDFILE"

# 2. 启动隔离后端（macOS 套 /usr/bin/sandbox-exec 封禁非回环出站及 Keychain 访问）
BACKEND_CMD=("$NODE" --import "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" "$WORKTREE/server/index.js")
if [ "$(uname -s)" = "Darwin" ] && [ -x /usr/bin/sandbox-exec ]; then
  cat > "$SB_FILE" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:$BPORT"))
(allow network-outbound (remote ip "localhost:$UPORT"))
(allow network-outbound (remote ip "localhost:$STUB_PORT"))
(deny process-exec (literal "/usr/bin/security"))
SBEOF
  if ! /usr/bin/sandbox-exec -f "$SB_FILE" /usr/bin/true; then
    echo "/usr/bin/sandbox-exec 预检失败（$SB_FILE），拒绝无沙箱启动" >&2
    exit 1
  fi
  BACKEND_CMD=(/usr/bin/sandbox-exec -f "$SB_FILE" "${BACKEND_CMD[@]}")
elif [ "${R2528_ALLOW_UNSANDBOXED:-0}" = "1" ]; then
  echo "[R2528] 警告：未启用 /usr/bin/sandbox-exec（已由 R2528_ALLOW_UNSANDBOXED=1 显式放行）" >&2
else
  echo "缺少 /usr/bin/sandbox-exec（非 macOS 或系统无该二进制），拒绝静默裸跑；如确认风险请显式设置 R2528_ALLOW_UNSANDBOXED=1" >&2
  exit 1
fi

(
  cd "$ROOT" || exit 1
  exec env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" DISABLE_AUTOUPDATER=1 \
    PORT="$BPORT" TMPDIR="$TMP_DIR/" CGUI_NO_OPEN=1 CGUI_DISABLE_FILE_WATCHER=1 \
    "${BACKEND_CMD[@]}" > "$ROOT/server.stdout.log" 2> "$ROOT/server.stderr.log"
) &
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  "$NODE" -e 'setTimeout(() => {}, 300)'
done
curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null \
  || { echo "隔离后端起不来（端口 $BPORT）：看 $ROOT/server.stderr.log" >&2; exit 1; }

# 3. 在隔离数据根写入合成历史会话夹具并生成临时夹具清单（不留根目录脏文件）
"$NODE" --input-type=module -e '
  import fs from "node:fs";
  import path from "node:path";
  import crypto from "node:crypto";
  import { pathToFileURL } from "node:url";
  const [homeDir, ws, rootDir, manifestPath, stubProviderId, stubPort, safePathFile] = process.argv.slice(1);
  const { projectDirNameOf } = await import(pathToFileURL(safePathFile).href);
  const realWs = fs.realpathSync(ws);
  const projHash = projectDirNameOf(realWs);
  const projDir = path.join(homeDir, ".claude", "projects", projHash);
  fs.mkdirSync(projDir, { recursive: true });
  const sid = crypto.randomUUID();
  const u1 = crypto.randomUUID(), a1 = crypto.randomUUID();
  const u2 = crypto.randomUUID(), a2 = crypto.randomUUID();
  const marker = "R2528_HISTORY_SEED_MARKER";
  const now = new Date().toISOString();
  const lines = [
    { type: "user", uuid: u1, parentUuid: null, sessionId: sid, cwd: realWs, timestamp: now, message: { role: "user", content: `${marker} turn 1` } },
    { type: "assistant", uuid: a1, parentUuid: u1, sessionId: sid, cwd: realWs, timestamp: now, message: { role: "assistant", content: [{ type: "text", text: "OK 1" }] } },
    { type: "user", uuid: u2, parentUuid: a1, sessionId: sid, cwd: realWs, timestamp: now, message: { role: "user", content: `${marker} turn 2` } },
    { type: "assistant", uuid: a2, parentUuid: u2, sessionId: sid, cwd: realWs, timestamp: now, message: { role: "assistant", content: [{ type: "text", text: "OK 2" }] } },
  ];
  fs.writeFileSync(path.join(projDir, ".cgui-meta.json"), JSON.stringify({ cwd: realWs, addedAt: Date.now() }));
  fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const manifest = {
    dataRoot: rootDir,
    buildLabel: "r2528-isolated-run",
    platform: process.platform === "darwin" ? "chromium" : process.platform,
    observedAt: now,
    historyWorkspace: { path: realWs },
    historySession: {
      sessionId: sid,
      projectHash: projHash,
      sessionSearchMarker: marker,
      projectName: path.basename(realWs),
    },
    stubProvider: {
      providerId: stubProviderId,
      baseURL: `http://127.0.0.1:${stubPort}`,
      model: "r2528-stub-model",
    },
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
' "$HOME_DIR" "$WS" "$ROOT" "$MANIFEST" "$STUB_PROVIDER_ID" "$STUB_PORT" "$WORKTREE/server/utils/safe-path.js"

echo "[R2528] 隔离后端 127.0.0.1:$BPORT | 假上游 127.0.0.1:$UPORT | stub 端口 $STUB_PORT | 数据根 $ROOT"

cd "$WORKTREE" || exit 1
BASE_URL="http://127.0.0.1:$BPORT" \
WORKTREE="$WORKTREE" \
R2528_FIXTURES="$MANIFEST" \
R2528_ALLOW_LIVE_CLI="${R2528_ALLOW_LIVE_CLI:-1}" \
R2528_STUB_PORT="$STUB_PORT" \
  npx playwright test -c "$SUITE/playwright.config.mjs" "$@"
rc=$?
echo "[R2528] EXIT $rc"
exit "$rc"
