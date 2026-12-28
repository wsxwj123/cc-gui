import { Router } from 'express';
import { randomBytes } from 'crypto';
import { unlinkSync } from 'fs';
import { stat, lstat, mkdir, open, chmod, unlink } from 'fs/promises';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { checkWorkspacePath } from '../utils/safe-path.js';
import { trustOf, notTrustedBody } from '../services/workspace-trust.js';
import { assertCliCwd } from '../services/launch-gate.js';
import { claudeCommand } from '../utils/claude-resolver.js';
import { getAvailableModels } from '../services/model-resolver.js';
import { registerShutdownTask } from '../utils/shutdown.js';
import { mcpjsonLaunch } from '../services/mcpjson-approval.js';
import { emptyMcpConfigSpec, writeBgHookSettings } from '../utils/bg-hook-settings.js';
import { stripShellRuntimeEnv } from '../utils/child-env.js';

// node-pty 是本 server 唯一的原生模块,其 .node 二进制按「构建时的 Node ABI」编译。
// 打包发布时(CI Node 20)编译进 bundle,但 app 运行时 spawn 的是用户机器上「任意版本」
// 的系统 node;大版本不一致时 require 会抛 NODE_MODULE_VERSION 不匹配。它只服务「手机
// 远程控制」这一个可选功能,绝不该让整个后端在启动(顶层静态 import)就被它带崩——这正是
// 「另一台 Windows 上后端起不来 / did not accept connections」的根因。改惰性加载:首次用到
// 才 import,失败只让本功能返回错误,server 照常启动。
let _ptyPromise;
// export:内置终端(server/routes/terminal.js)与远程控制共用同一个惰性加载器 ——
// 模块级单例,失败不缓存可重试;两处各起一份会出现"一边能用一边报错"的分裂。
export function loadPty() {
  if (!_ptyPromise) {
    _ptyPromise = import('node-pty').then((m) => m.default?.spawn ? m.default : m).catch((e) => {
      _ptyPromise = undefined; // 不缓存失败,允许后续重试
      throw new Error(`node-pty 加载失败,手机远程控制不可用(其余功能正常):${e.message}`);
    });
  }
  return _ptyPromise;
}

const router = Router();
const HOME = homedir();
const RC_EMPTY_MCP_DIR = join(HOME, '.claude-gui');
const RC_MCP_SETTINGS_DIR = join(RC_EMPTY_MCP_DIR, 'rc-mcp');
// Claude session ids are UUIDs.
const UUID_RE = /^[0-9a-fA-F-]{36}$/;

// r269(R249-17):POSIX shell 单引号转义,确保路径中的空格、单引号、$()、分号等不被解释。
export function shellQuotePosix(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

// r269(R249-17):按 mcpjsonLaunch 结果组装远程控制交互式 CLI 的 MCP 拦截参数。
export function buildRemoteControlMcpArgs({ noMcp = false, off = [], emptyMcpFile = '', settingsFile = '' } = {}) {
  if (noMcp === true && typeof emptyMcpFile === 'string' && emptyMcpFile) {
    return ['--mcp-config', emptyMcpFile, '--strict-mcp-config'];
  }
  if (!noMcp && Array.isArray(off) && off.length > 0 && typeof settingsFile === 'string' && settingsFile) {
    return ['--settings', settingsFile];
  }
  return [];
}

// r269(R249-17):为远程控制会话写出临时 disabledMcpjsonServers 设置文件(私有目录、句柄级独占 0600,退出/失败时同步清理)。
export async function writeRcDisabledMcpSettings(off, baseDir = RC_MCP_SETTINGS_DIR) {
  const list = Array.isArray(off) ? off.filter((x) => typeof x === 'string') : [];
  const dir = resolve(baseDir);
  const isDefaultDir = dir === resolve(RC_MCP_SETTINGS_DIR);
  if (isDefaultDir) {
    const parentSt = await lstat(RC_EMPTY_MCP_DIR).catch((e) => (e?.code === 'ENOENT' ? null : Promise.reject(e)));
    if (parentSt && (parentSt.isSymbolicLink() || !parentSt.isDirectory())) {
      throw new Error('远程控制 MCP 临时配置根目录不是安全目录');
    }
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dirSt = await lstat(dir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new Error('远程控制 MCP 临时配置目录不能是符号链接');
  }
  if (isDefaultDir && process.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => {});
  }
  const file = join(dir, `rc-mcp-${process.pid}-${randomBytes(8).toString('hex')}.settings.json`);
  const text = JSON.stringify({ disabledMcpjsonServers: list });
  let fh = null;
  try {
    fh = await open(file, 'wx', 0o600);
    await fh.writeFile(text, 'utf8');
    if (process.platform !== 'win32') {
      await fh.chmod(0o600).catch(() => {});
    }
    await fh.close();
    fh = null;
  } catch (e) {
    try { await fh?.close(); } catch {}
    if (e?.code !== 'EEXIST') await unlink(file).catch(() => {});
    throw e;
  }
  return file;
}

/**
 * Active remote-control sessions, keyed by sessionId.
 * Each entry: { term, startedAt, cwd }
 *
 * We host `claude --remote-control --resume <id>` on a hidden pseudo-terminal
 * (node-pty) — exactly how Claude Desktop does it: the process needs isatty()
 * to be true to enter interactive mode and register with Anthropic's relay, but
 * it does NOT need a visible terminal window. Control is relayed through
 * Anthropic (no tunnel/auth exposed from this machine); the GUI keeps showing
 * the session by watching the same on-disk jsonl.
 *
 * IMPORTANT: while an RC session is live, the GUI must NOT spawn `-p` turns for
 * the same sessionId (both would write the same jsonl → corruption). The client
 * locks the composer and shows a "reclaim control" banner.
 */
const active = new Map();

// Kill every hosted RC pty. Without this, a server restart (Ctrl+C / crash)
// leaves the `claude --remote-control` children orphaned — they keep writing
// the session jsonl, and since the in-memory Map is gone, re-activating the
// same sessionId spawns a SECOND writer → corruption. Registered once.
function killAll() {
  for (const e of active.values()) {
    try { e.term.kill(); } catch {}
    e.cleanup?.();
  }
  active.clear();
}
process.once('exit', killAll);
// r223(接口 3.5):SIGINT / SIGTERM 由 utils/shutdown.js 统一处理(先撤回各命令行进程排着的消息,再跑这里登记的任务,
// 然后以退出码 0 退出)。原来在这里同步 process.exit(0),别的异步处理来不及跑。
registerShutdownTask('remote-control-ptys', killAll, { phase: 'kill' });

// 自检发现「CLI 拒绝激活」时记下原话,供状态端点回话一次。读一次即清:客户端拿去提示
// 过就不再需要,也免得这张表随失败过的 sessionId 无限长。
const failures = new Map();

// CLI 侧拒绝 Remote Control 的提示只印在 pty 里 —— `--remote-control` 是 flag 形态,
// 被拒后照常进交互会话、进程不退出,所以既没有退出码也没有别的信号可用。
// 逐条锚定二进制里的原文(RESEARCH-r5-cli-native.md Q4 已把它们摘全),窄联合而不是
// 泛化成 /Remote Control/:误杀会把本来能用的远程控制掐掉,比漏判更糟,拿不准一律放行。
// 【覆盖】端点(BASE_URL 非 api.anthropic.com)、订阅、长期令牌(setup-token /
//   CLAUDE_CODE_OAUTH_TOKEN)、组织策略 disableRemoteControl、云会话、企业网关、
//   bridge 环境注册失败。
// 【不覆盖】① feature-flag 关闭(DISABLE_TELEMETRY / DO_NOT_TRACK /
//   CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC / DISABLE_GROWTHBOOK)—— CLI 不印任何文案;
//   ② 提示被终端折行截断在两行之间;③ 8KB 之后才出现的拒绝。这几类仍会停在"显示已激活"。
// 撇号在不同渲染下有 ' / ’ 两形,组织策略那条断在撇号之前。
// 输出带 ANSI 色码与提示框边框,先剥掉再匹配、再取那一行原话回给用户。
const RC_FAILURE_RE = new RegExp([
  'Remote Control is only available',                  // ANTHROPIC_BASE_URL 指向非官方主机
  'Remote Control requires a claude\\.ai subscription', // API key / 未登录订阅
  'Remote Control requires a full-scope login token',   // setup-token / OAUTH_TOKEN 只有推理权限
  'Remote Control is disabled by your organization',    // 管理策略 disableRemoteControl
  'Remote Control is not available inside a cloud session',
  'Remote Control environments are not available',      // bridge 环境注册被账号拒绝
  'connected through an enterprise cloud gateway',      // 唯一不以 Remote Control 开头的一条
].join('|'));
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// r249a:命令行信任框的字样(交互式第一次进文件夹时弹出)
const RC_TRUST_PROMPT_RE = /Do you trust the files in this folder|trust this folder|Yes, I trust/i;
export function rcFailureIn(output) {
  const clean = String(output || '').replace(ANSI_RE, '');
  if (!RC_FAILURE_RE.test(clean)) return null;
  const line = clean.split(/\r?\n/).find((l) => RC_FAILURE_RE.test(l)) || '';
  return line.replace(/[│|╭╮╯╰─\s]+/g, ' ').trim().slice(0, 200);
}
// 只扫开头这么多输出:失败提示在启动后不久就印出来,之后都是正常会话内容,扫全程既占
// 内存又抬高误杀概率。
const SCAN_LIMIT = 8 * 1024;

function statusOf(sessionId) {
  const e = active.get(sessionId);
  if (e) return { active: true, startedAt: e.startedAt, cwd: e.cwd };
  const failure = failures.get(sessionId);
  if (failure) {
    failures.delete(sessionId);
    return { active: false, failure };
  }
  return { active: false };
}

// POST /api/remote-control  { sessionId, cwd } — start (or return existing) RC session.
router.post('/remote-control', async (req, res) => {
  try {
    const { sessionId, cwd } = req.body || {};
    if (!UUID_RE.test(String(sessionId || ''))) throw new Error('invalid sessionId');
    // r249a:信任判定排在其他所有检查之前。家目录:命令行在家目录每次都弹信任框,不支持;命令行版本低于门槛:无从核实;
    // 只认命令行里的信任记录(「已用过」与 CC-GUI 自己的记录不算,命令行仍会弹框),否则 403 且 nativeRequired:true。
    {
      const rcDir = (typeof cwd === 'string' && cwd) ? cwd : HOME;
      const t = await trustOf(rcDir, { fresh: true }).catch(() => null);
      if (t?.isHome) return res.status(409).json({ ok: false, code: 'RC_HOME_UNSUPPORTED', error: '命令行在家目录每次启动都会询问是否信任，远程控制不支持家目录。请在具体的工作区里开启。' });
      if (t && t.nativeCheck === 'skipped') return res.status(409).json({ ok: false, code: 'RC_TRUST_UNVERIFIABLE', error: '命令行版本低于 2.1.341，无法核实信任记录，远程控制未开启。请升级命令行后重试。' });
      if (!t || t.source !== 'native') return res.status(403).json(notTrustedBody(t, { nativeRequired: true, directory: rcDir }));
    }

    if (active.has(sessionId)) {
      return res.json({ ok: true, sessionId, ...statusOf(sessionId), reused: true });
    }
    failures.delete(sessionId); // 新的一次尝试,旧结论作废

    // Remote Control 是 Anthropic 第一方能力:CLI 自 2.1.196 起,`ANTHROPIC_BASE_URL` 指向
    // api.anthropic.com 以外的主机即禁用它(二进制原文:"Remote Control is only available
    // when using Claude via api.anthropic.com."),而 GUI 切任何第三方 provider 都必写这个
    // 变量(中转与 openai 协议都落回环代理)。此前这里不判:pty 里那个 `--remote-control`
    // 交互进程照常起、不退出,失败提示又被 onData 丢掉 → 按钮恒绿「已激活」、输入框锁死,
    // 手机永远接不上。判据与 /api/slash-commands 的 isAnthropic 同源(getAvailableModels
    // 已把回环代理还原成真实 provider 名),顶栏按钮与手打 /rc 两个入口都经过这里。
    let provider = 'Anthropic';
    try { provider = (await getAvailableModels()).provider || 'Anthropic'; } catch {}
    if (provider !== 'Anthropic') {
      throw new Error(`远程控制要求 ANTHROPIC_BASE_URL 指向 api.anthropic.com。当前 provider 为「${provider}」，切回官方 Anthropic 后可开启。`);
    }

    let dir = HOME;
    if (cwd) {
      // r243:经路径门禁按真实路径判定(家目录内或已登记工作区,工作区里指向外部的链接不放行;Windows 网络形态在任何
      // 文件系统调用之前拒绝),与内置终端同口径;拒绝 400,取真实路径超时 504。进程开在真实路径上。
      const g = await checkWorkspacePath(cwd, { label: 'cwd' });
      if (!g.ok) {
        const text = g.code === 'INVALID' ? 'cwd 必须是绝对路径'
          : g.code === 'NOT_FOUND' ? 'cwd 不存在或不可访问'
            : g.code === 'OUTSIDE' ? 'cwd 不在家目录、也不在任何打开过的工作区目录内'
              : g.message;
        throw Object.assign(new Error(text), { status: g.code === 'TIMEOUT' ? 504 : 400 });
      }
      const st = await stat(g.real).catch(() => null);
      if (!st) throw Object.assign(new Error('cwd 不存在或不可访问'), { status: 400 });
      if (!st.isDirectory()) throw Object.assign(new Error('cwd 不是目录'), { status: 400 });
      dir = g.real;
    }

    // Same provider-routing hygiene as the chat spawn (see chat.js): strip
    // inherited official ANTHROPIC_* and shell runtime flags (CGUI_TAURI etc.)
    // so the resumed session talks to the provider in settings.json and never
    // inherits desktop-shell management markers.
    const rcEnv = stripShellRuntimeEnv(process.env);
    for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
      delete rcEnv[k];
    }
    assertCliCwd(dir); // r249a:起命令行的统一检查(上面已判定为原生信任)
    const pty = await loadPty();
    // r269(R249-17):工作区 .mcp.json 名单读不全时复用持久化空 MCP 配置禁用全部 MCP;
    // 有未批准/已拒绝名单时写临时 --settings 文件(disabledMcpjsonServers),退出或失败时清理。
    const mj = await mcpjsonLaunch(dir);
    let emptyMcpFile = '';
    let tmpSettingsFile = '';
    const cleanupTmpSettings = () => {
      if (!tmpSettingsFile) return;
      const f = tmpSettingsFile;
      tmpSettingsFile = '';
      try { unlinkSync(f); } catch {}
    };
    try {
      if (mj.noMcp) {
        emptyMcpFile = await writeBgHookSettings(emptyMcpConfigSpec(RC_EMPTY_MCP_DIR));
      } else if (mj.off.length > 0) {
        tmpSettingsFile = await writeRcDisabledMcpSettings(mj.off);
      }
    } catch (e) {
      cleanupTmpSettings();
      throw Object.assign(new Error(`无法写入远程控制 MCP 拦截配置:${e.message}`), { status: 500 });
    }
    const mcpArgs = buildRemoteControlMcpArgs({
      noMcp: mj.noMcp,
      off: mj.off,
      emptyMcpFile,
      settingsFile: tmpSettingsFile,
    });
    // 平台分支:此前恒用 `process.env.SHELL || '/bin/bash'` + `-lc`,Windows 上 SHELL 为空
    // → 落到不存在的 /bin/bash,pty.spawn 直接抛(ENOENT),手机远程控制在 Windows 主机上
    // 必坏(用户双端 dogfood 场景)。
    //  · POSIX:保持 login shell(-lc)——server 继承的 PATH 比登录 shell 窄,裸 spawn `claude`
    //    会 posix_spawnp 失败;login shell 补齐 Homebrew/版本管理器 shim。
    //  · Windows:无 login shell 概念。用 resolver 找到的 claude 绝对路径直接 spawn(ConPTY
    //    不靠 login shell 补 PATH);.cmd/.bat 经 cmd.exe /c(claudeCommand 已封装)。
    let term;
    try {
      if (process.platform === 'win32') {
        const { file, args, opts } = claudeCommand(['--remote-control', '--resume', sessionId, ...mcpArgs]);
        // r110:verbatim 形态(cmd.exe /d /s /c "整行")下 node-pty 会对 string[] 二次加引号,把 " 变成 \" 让 cmd 认不得;
        // node-pty 在 Windows 接受 string 作为原样命令行,故整条 join 后传字符串。.exe 形态仍传数组。
        const ptyArgs = opts?.windowsVerbatimArguments ? args.join(' ') : args;
        // node-pty 的 winpty 回退路径(Win10 build < 18309,无 ConPTY)把 file 当 lpApplicationName
        // 用,不搜 PATH → 裸 `cmd.exe` 起不来,必须给绝对路径。claudeCommand 给的 file 已是绝对路径:经 cmd.exe 时为
        // cmdExePath()(utils/win-cmd.js,r249a 起),.exe 形态为解析出的命令行路径。原先把裸名 cmd.exe 换成
        // %SystemRoot%\System32\cmd.exe 的分支因此不再命中,已删(r249a 安全复审建议 4)。
        term = pty.spawn(file, ptyArgs, { name: 'xterm-color', cols: 100, rows: 30, cwd: dir, env: rcEnv });
      } else {
        const shell = process.env.SHELL || '/bin/bash';
        // 参数统一经 shellQuotePosix 安全单引号转义后拼接进 -lc 命令行;cwd 走 pty option(不插值)。
        const cmd = ['claude', '--remote-control', '--resume', sessionId, ...mcpArgs].map(shellQuotePosix).join(' ');
        term = pty.spawn(shell, ['-lc', cmd], {
          name: 'xterm-color', cols: 100, rows: 30, cwd: dir, env: rcEnv,
        });
      }
    } catch (spawnErr) {
      cleanupTmpSettings();
      throw spawnErr;
    }

    const entry = { term, startedAt: Date.now(), cwd: dir, cleanup: cleanupTmpSettings };
    active.set(sessionId, entry);

    // Drain output so the pty buffer never blocks; we don't render it anywhere.
    // 但开头这段要看一眼:provider 门只堵住 base URL 那一条,CLI 还会因订阅 / 长期令牌 /
    // 组织策略 / 云会话 / 企业网关拒绝激活,同样是「印一行提示、进程继续跑」。命中即杀 pty
    // 并从 active 摘掉 —— 状态端点随之变回未激活并带上原话,前端据此解锁,不再谎称
    // 「已激活」。认哪几条、漏哪几类见 RC_FAILURE_RE 上方(feature-flag 那类 CLI 不印文案,
    // 检测不到)。
    let head = '';
    let scanning = true;
    term.onData((chunk) => {
      if (!scanning) return;
      head += chunk;
      if (head.length >= SCAN_LIMIT) scanning = false;
      // r249a:命令行仍弹信任框 → 结束进程,记为无法核实(RC_TRUST_UNVERIFIABLE),不卡在框上
      if (RC_TRUST_PROMPT_RE.test(head.replace(ANSI_RE, ''))) {
        scanning = false;
        failures.set(sessionId, 'RC_TRUST_UNVERIFIABLE:命令行仍在询问是否信任此文件夹，远程控制未开启。请先在终端里进入该文件夹运行 claude 并确认信任。');
        try { term.kill(); } catch {}
        active.delete(sessionId);
        cleanupTmpSettings();
        return;
      }
      const failure = rcFailureIn(head);
      if (!failure) return;
      scanning = false;
      failures.set(sessionId, failure);
      try { term.kill(); } catch {}
      active.delete(sessionId);
      cleanupTmpSettings();
    });
    term.onExit(() => {
      if (active.get(sessionId) === entry) active.delete(sessionId);
      cleanupTmpSettings();
    });

    res.json({ ok: true, sessionId, ...statusOf(sessionId) });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

// POST /api/remote-control/stop  { sessionId } — reclaim control (kill RC pty).
router.post('/remote-control/stop', (req, res) => {
  try {
    const { sessionId } = req.body || {};
    if (!UUID_RE.test(String(sessionId || ''))) throw new Error('invalid sessionId');
    const e = active.get(sessionId);
    if (e) {
      try { e.term.kill(); } catch {}
      active.delete(sessionId);
      e.cleanup?.();
    }
    res.json({ ok: true, sessionId, active: false });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// GET /api/remote-control?sessionId=...  — single status; or list all active ids.
router.get('/remote-control', (req, res) => {
  const { sessionId } = req.query || {};
  if (sessionId) return res.json({ sessionId, ...statusOf(String(sessionId)) });
  res.json({ active: [...active.keys()] });
});

export default router;
