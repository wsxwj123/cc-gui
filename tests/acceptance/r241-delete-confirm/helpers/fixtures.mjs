// r241 夹具:临时 HOME(在系统临时目录的物理路径下,不碰真实的 ~/.claude、~/.claude-gui、~/.claude.json)、claude 垫片、工作区、会话记录。
// 所有工作区目录名都以 real- 开头:垫片一律走本机真 claude CLI,模型请求只到本地假接口。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WORKTREE = path.resolve(suiteDir, '..', '..', '..');
export const dataRoot = () => process.env.R241_DATA_ROOT || path.join(fs.realpathSync(os.tmpdir()), 'r241-manual');
export const homeDir = () => path.join(dataRoot(), 'home');
export const claudeDir = () => path.join(homeDir(), '.claude');
export const fakebinDir = () => path.join(dataRoot(), 'fakebin');
export const mockDir = () => path.join(dataRoot(), 'mock');
export const wsRoot = () => path.join(dataRoot(), 'ws');
export const encodeProjectDir = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-');
export const REAL_CLI = process.env.R241_REAL_CLAUDE
  || path.join(os.userInfo().homedir, '.npm-global', 'lib', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');

export function buildHome() {
  const home = homeDir();
  const gui = path.join(home, '.claude-gui');
  for (const d of [gui, claudeDir(), path.join(claudeDir(), 'projects')]) fs.mkdirSync(d, { recursive: true });
  const version = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(gui, 'prefs.json'), JSON.stringify({ releaseNotesSeen: version }, null, 2));
  fs.writeFileSync(path.join(gui, 'permission-guide-shown.flag'), '2026-09-15T00:00:00.000Z');
  fs.writeFileSync(path.join(gui, 'network.json'), JSON.stringify({ host: '127.0.0.1' }));
  fs.writeFileSync(path.join(claudeDir(), 'settings.json'), JSON.stringify({ env: {} }, null, 2));
}

export function writeShim() {
  const mock = process.env.R241_MOCK_BASE || 'http://127.0.0.1:0';
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const sh = `#!/bin/sh
# r241 claude 垫片:一律走本机真 CLI;模型请求只到本地假接口;配置目录 = 临时 HOME 下的 .claude。
[ -x ${q(REAL_CLI)} ] || { echo "[r241 shim] 本机没有真 claude CLI" >&2; exit 98; }
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY HTTPS_PROXY HTTP_PROXY https_proxy http_proxy ALL_PROXY all_proxy
export CLAUDE_CONFIG_DIR="$HOME/.claude" ANTHROPIC_BASE_URL=${q(`${mock}/lane/real`)} ANTHROPIC_AUTH_TOKEN=dummy-r241 \\
  CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 DISABLE_TELEMETRY=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 DISABLE_ERROR_REPORTING=1 NO_PROXY='*'
exec ${q(REAL_CLI)} "$@"
`;
  fs.mkdirSync(fakebinDir(), { recursive: true });
  const shim = path.join(fakebinDir(), 'claude');
  fs.writeFileSync(shim, sh);
  fs.chmodSync(shim, 0o755);
}

export function buildFixtures() {
  for (const d of [mockDir(), wsRoot()]) fs.mkdirSync(d, { recursive: true });
  buildHome();
  writeShim();
}

/** 建工作区目录(名字加 real- 前缀),返回物理路径。 */
export function makeWorkspace(name) {
  const dir = path.join(wsRoot(), `real-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const real = fs.realpathSync(dir);
  trustDir(real);
  return real;
}
/** 工作区外的目录(与工作区同级(名字不以 real- 开头),不在任何工作区之内)。 */
export function makeOutside(name) {
  const dir = path.join(wsRoot(), `out-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}
/** 预置「工作区已信任」:claude --bg 要求(否则报 Workspace not trusted)。两处 .claude.json 都写,配置目录是 HOME/.claude 时读后者。 */
export function trustDir(dir) {
  for (const f of [path.join(homeDir(), '.claude.json'), path.join(claudeDir(), '.claude.json')]) {
    let j = {}; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { j = {}; }
    j.projects = { ...(j.projects || {}), [dir]: { ...((j.projects || {})[dir] || {}), hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } };
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(j, null, 2));
  }
}
export const uniq = (tag) => `${tag}${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;

/** 落一条已落盘的会话记录(标题 = 唯一标记,供侧栏搜索定位)。返回 { sid, cwd, title, reply }。 */
export function seedSession(name, opts = {}) {
  const sid = crypto.randomUUID();
  const cwd = opts.cwd || makeWorkspace(name);
  const proj = path.join(claudeDir(), 'projects', encodeProjectDir(cwd));
  fs.mkdirSync(proj, { recursive: true });
  const title = uniq('R241T');
  const reply = `${title} 这是已有的旧回复。`;
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.296', gitBranch: '' };
  const lines = [
    { type: 'summary', summary: title, leafUuid: `${sid}-a1` },
    { ...base, type: 'user', uuid: `${sid}-u0`, parentUuid: null, timestamp: '2026-10-01T08:00:00.000Z', message: { role: 'user', content: title } },
    { ...base, type: 'assistant', uuid: `${sid}-a1`, parentUuid: `${sid}-u0`, timestamp: '2026-10-01T08:00:01.000Z', requestId: `req_${sid.slice(0, 8)}`,
      message: { id: `msg_${sid.slice(0, 8)}`, type: 'message', role: 'assistant', model: 'r241-chat', content: [{ type: 'text', text: reply }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
  fs.writeFileSync(path.join(proj, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { sid, cwd, title, reply };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildFixtures();
  console.log(`[r241] 夹具就绪:HOME=${homeDir()};真 CLI:${REAL_CLI}`);
}
