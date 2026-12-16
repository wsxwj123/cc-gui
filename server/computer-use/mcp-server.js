#!/usr/bin/env node
// cc-gui computer use —— MCP stdio server(macOS v1 + Windows 阶梯输入,见 PLAN-r142)。
//
// 零依赖:协议就是换行分隔的 JSON-RPC 2.0,方法 initialize / tools/list / tools/call
// 手写即可,不拖 @modelcontextprotocol/sdk 的依赖树 —— 本文件会被 Claude CLI 从任意
// cwd 直接 spawn,零依赖 = 不存在 node_modules 解析风险。
//
// 执行层:Python 子进程(macOS `cu_helper.py` / Windows `cu_helper_windows.py`,venv 位于
// ~/.claude-gui/cu-runtime;Windows 用 venv-win)。
//
// 平台语义差异(方案 §2.3,写在这里免得下一个人以为两端一样):
//   * macOS:后台定向投递(CGEventPostToPid + AX 直写)真后台,覆盖好。
//   * Windows:后台 = UI Automation 元素级(真后台、可读回)→ 有明确 COM 失败信号才降级到
//     PostMessage 消息投递(只对传统 Win32 有效,截图 diff 只是**弱证据**:`unchanged`
//     不构成投递失败的证据)。两条都不通 → CU_BACKGROUND_UNSUPPORTED,绝不自动升级成
//     SendInput 全局投递;全局只在调用方显式 foreground:true 时可达。
//
// 契约要点(INTERFACE「桌面操控与Codex对齐」R14–R19):
//   * 副作用工具必须带 actionId(1–64 位字母/数字/_/-)、target{bundleId,pid,windowId}、
//     snapshotId、foreground;相同 actionId 同参数返回已有回执,异参 CU_ACTION_CONFLICT。
//   * 坐标 = 最近一次 screenshot 的像素坐标;先按原图整数范围判合法,再映射逻辑点。
//   * 目标必须来自当前已授权窗口;授权检查先于目标查找;后台找不到窗口就是失败,
//     绝不「后台失败再全局」。
//   * 未授权全屏时:主屏截图 CU_SCREEN_SCOPE_REQUIRED(零像素);window_list 只报已授权
//     应用的窗口;cursor_position 只报已授权目标范围内的局部坐标。
//   * 每实例最多保留 5 个已完成图片文件,只清本实例的、只清已释放的;别的实例的文件只在
//     超过 STALE_SHOT_MS(远大于任何 helper 超时,不可能在途)后才清,防已退出实例遗留无界增长。
import { createHash, randomBytes } from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { forEachLineNL } from '../utils/jsonl-parser.js';
import { platform } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import {
  GRANTS_FILE, RUNTIME_DIR, SHOT_DIR, STAMP_FILE, VENV_PY,
  appEntry, appGranted, effectiveAppEntries, effectiveGrants, ensureRuntime as ensureRuntimeImpl, findPython3, foregroundGranted, normalizeAppId, readGrants,
  sameAppId, screenScopeGranted,
} from './cu-common.js';
import { forbiddenActionDetail, forbiddenAppReason, forbiddenCategoryLabels } from './forbidden-apps.js';

const PLATFORM = platform();
const IS_MAC = PLATFORM === 'darwin';
const IS_WIN = PLATFORM === 'win32';
const SUPPORTED = IS_MAC || IS_WIN;
const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, IS_WIN ? 'cu_helper_windows.py' : 'cu_helper.py');
const HOLD_WATCHER = join(HERE, 'cu-hold-watcher.js');
// ⚠️ 测试契约行:tests/unit/q8-helpers/cu-harness.mjs:27 与 check-cu-uia-cache.mjs 用正则
// `/const PY_DEPS = \[([^\]]*)\]/` 从**本文件源码**抠这份依赖表算依赖戳。形态(字面量、名字、
// 等号两侧的空格)不许动;平台分派走下面的 ACTIVE_PY_DEPS,不要改写这一行。
const PY_DEPS = ['mss', 'pyautogui', 'pyobjc-framework-Cocoa', 'pyobjc-framework-Quartz', 'pyobjc-framework-ApplicationServices'];
// Windows 依赖表(§2.4 钉版本):pyobjc 在 Windows 上装不上也不用;comtypes 用来生成 UIA 接口。
// 与 cu-common.js 的 PY_DEPS_WIN / PY_DEPS_MAC 必须逐项一致(那边算 uia 缓存的 depsStamp)。
const PY_DEPS_WIN = ['mss', 'Pillow', 'comtypes>=1.4.0'];
const ACTIVE_PY_DEPS = IS_WIN ? PY_DEPS_WIN : PY_DEPS;
const DEPS_STAMP = createHash('sha256').update(ACTIVE_PY_DEPS.join('|')).digest('hex');
const SHOT_PREFIX = 'cu-';         // 截图文件名前缀(带实例短标识,便于按实例清理)
const MAX_SHOT_FILES = 5;          // 每实例最多保留的已完成图片文件数(合同第 21 段)
// 别的实例遗留文件的清理阈值:helper 最长超时 155 s,24 h 的文件不可能还在途;取 24 h 而非
// 1 h,是让长时间闲置的存活实例手里的最新截图也基本不被别人清掉(被清只会让它重截,不会误操作)。
const STALE_SHOT_MS = 24 * 60 * 60 * 1000;
const TEXT_MAX_CODE_POINTS = 5000;
const ACTION_KEEP_TERMINAL = 100;  // 最新 100 个终态
const ACTION_TERMINAL_TTL_MS = 60 * 60 * 1000;

// ── 实例身份 ────────────────────────────────────────────────────────────
// 每个 MCP 进程一个 instanceId;snapshotId 里嵌本实例短标识,别的实例一眼能认出
// 「不是我的快照」(合同:CU_STALE_SNAPSHOT 的「来自其他实例」一类)。
const INSTANCE_ID = `cu_${randomBytes(8).toString('hex')}`;
const INSTANCE_SHORT = createHash('sha1').update(INSTANCE_ID).digest('hex').slice(0, 6);
const SNAPSHOT_RE = /^cu_snap_([0-9a-f]{6})_(\d+)$/;

// ── 运行时引导(单飞) ───────────────────────────────────────────────────
let runtimePromise = null;
function ensureRuntime() {
  if (!runtimePromise) {
    runtimePromise = bootstrapRuntime().catch((e) => { runtimePromise = null; throw e; });
  }
  return runtimePromise;
}

async function bootstrapRuntime() {
  if (!SUPPORTED) throw new Error(`computer use 尚未支持当前平台(${PLATFORM});macOS 与 Windows 才有执行层`);
  // 建 venv + pip install 抽到 cu-common.ensureRuntime:GUI 侧 POST /prepare 要复用同一条路径,
  // 而本文件一被 import 就会开始读 process.stdin(文件末尾的 forEachLineNL),Express 里绝不能 import 它。
  // stamp 落盘仍在本文件(下面那行)完成 —— check-q8-atomic-write 的 Q8-09c allowlist 键是
  // 精确串 `server/computer-use/mcp-server.js::STAMP_FILE`,形态必须保留。
  await ensureRuntimeImpl({
    platformName: PLATFORM,
    deps: ACTIVE_PY_DEPS,
    stamp: DEPS_STAMP,
    findPython: findPython3,
    onReady: (s) => writeFileSync(STAMP_FILE, s + '\n'),
  });
}

// ── helper 调用 ────────────────────────────────────────────────────────
const activeHelpers = new Set(); // 在跑的 helper 子进程:server 被杀时逐个杀掉,别留孤儿
const HELPER_KILL_GRACE_MS = 2000; // 超时先 SIGTERM,留这么久让 helper 补发抬起事件,仍不退再 SIGKILL
async function runHelper(args, { timeoutMs = 20_000, input } = {}) {
  await ensureRuntime();
  // 文本/窗口标题只经 stdin(input → JSON,helper 侧 --stdin-json)传,绝不进 argv:
  // 进程表全机可读(ps 能看到明文),且 '-' 开头的值在 argv 里会被 argparse 当成选项
  const p = spawn(VENV_PY, [HELPER, ...args], {
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // R7:中文 Windows 的控制台上,Python 的 stdout 默认随控制台代码页(cp936)编码 ⇒ helper 的
    // JSON 会乱码成"输出不可解析"。helper 自己也 reconfigure 了 UTF-8,这里再加一道环境变量兜底
    // (只对 win32 注入,mac 侧的进程环境一字不改)。
    ...(IS_WIN ? { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } } : {}),
  });
  activeHelpers.add(p);
  if (input !== undefined) {
    p.stdin.on('error', () => { /* helper 没读完就退出(EPIPE):结果以 exit/stdout 为准 */ });
    p.stdin.end(JSON.stringify(input));
  }
  let stdout = '', stderr = '';
  let timedOut = false;
  let killTimer = null;
  // 不能一上来就 SIGKILL:它不可捕获,落在按下/抬起之间就会残留按住的修饰键/鼠标键
  // (合同 CU_TIMEOUT 承诺不留)。SIGTERM 让 helper 补发抬起后自退,宽限后仍在才强杀。
  // ⚠️ Windows 上 SIGTERM 就是 TerminateProcess(不可捕获),"让 helper 自己补发抬起"这条
  // 在 Windows 上不成立 ⇒ 走层 4(下面 exit 分支里先杀后释放;常驻 watcher 是层 2)。
  const timer = setTimeout(() => {
    timedOut = true;
    try { p.kill('SIGTERM'); } catch { /* 已退出 */ }
    killTimer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* 已退出 */ } }, HELPER_KILL_GRACE_MS);
  }, timeoutMs);
  const done = () => { clearTimeout(timer); clearTimeout(killTimer); activeHelpers.delete(p); };
  return new Promise((resolve, reject) => {
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('error', (e) => { done(); reject(e); });
    p.on('exit', (code) => {
      done();
      // 层 4 的触发条件(§3.2 B-2;0.2.412 审查 建议-1):**只要 helper 退出后 hold 文件还在**,
      // 就说明可能有按住的键没人抬 —— 不只是"超时"这一条路径。EDR/杀软终止 python.exe
      // (非超时、非零退出)时,层 2 的 watcher 只在 mcp-server 自己死掉时才醒,所以那时
      // 只有这里能收尾。mac 不走这条(它靠可捕获的 SIGTERM + up_on_abort)。
      if (IS_WIN) {
        if (timedOut) {
          // 超时:先 SIGKILL 所有**本进程的** helper(杀完不可能再有人按下,消除 TOCTOU),再释放。
          // deadPids = 刚触发 exit 的这个 + 马上要被杀的这些(见 shutdown 的两条硬约束):
          // 绝不能是"目录里所有凭据的属主" —— 那会把别的会话的拖拽一起抬掉。
          const mine = [p.pid, ...[...activeHelpers].map((x) => x.pid)];
          killAllHelpers();
          releaseHeldKeys('timeout', { onlyDeadOwners: true, deadPids: mine });
        } else if (hasOrphanHold()) {
          // 非超时异常退出(EDR 杀 python.exe 等):只抬"属主已经不在了"的那份 ——
          // 判据是"存在属主已死的凭据",而不是"存在任何 hold 文件":后者会让**另一个正在拖拽的
          // helper** 每退出一个无关 helper 就被 release-hold 扫一次(还会把它的左键松开)。
          releaseHeldKeys(`helper-exit(${code})`, { onlyDeadOwners: true, deadPids: [p.pid] });
        }
      }
      if (timedOut) {
        // 稳定错误码(helperFailure 认 code 不认文案);被终止后的 stdout 不可信,一律按超时报
        reject(Object.assign(new Error(`helper 超时(${timeoutMs}ms): ${args[0]}`), { code: 'CU_TIMEOUT' }));
        return;
      }
      const line = stdout.trim().split('\n').filter(Boolean).pop() || '';
      try {
        const j = JSON.parse(line);
        if (j.ok === false && !j.__soft) reject(new HelperError(j.error || 'helper 失败', j));
        else resolve(j);
      } catch {
        reject(new Error(`helper 输出不可解析: ${(line || stderr).slice(0, 200)}`));
      }
    });
  });
}

// ── 按键释放保证(§3.2 B-2,Windows) ─────────────────────────────────────
// hold-<pid>.json 由 helper 自己原子落盘(先写盘再按下、先抬起再清盘);helper 被
// TerminateProcess 后文件仍在 ⇒ 释放进程读得到。watcher(cu-hold-watcher.js,层 2)守的是
// "父进程猝死"这条路径;这里是层 4(超时 / 关停)。
function holdFiles() {
  try {
    return readdirSync(RUNTIME_DIR).filter((f) => /^hold-.*\.json$/.test(f));
  } catch { return []; }
}

/** 至少有一份"属主已经不在"的 hold 凭据吗(层 4 非超时路径的触发条件)。 */
function hasOrphanHold() {
  return holdEntries().some((e) => !holdOwnerAlive(e.pid));
}

/** hold 文件的属主进程还活着吗(Windows 上 pid 会被回收,但这里的窗口只有一次动作的时长)。 */
function holdOwnerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;                         // 存在(且我们有权限)
  } catch (err) {
    return Boolean(err) && err.code === 'EPERM';   // 存在但无权限查
  }
}

/** 读出所有 hold 文件:[{file, pid, keys}]。半截文件按"空 keys"处理(仍会被清掉)。 */
function holdEntries() {
  const out = [];
  for (const file of holdFiles()) {
    let body = null;
    try { body = JSON.parse(readFileSync(join(RUNTIME_DIR, file), 'utf8')); } catch { body = null; }
    const list = Array.isArray(body?.keys) ? body.keys : (Array.isArray(body?.held) ? body.held : []);
    out.push({
      file,
      pid: Number(body?.pid),
      keys: list.filter((k) => typeof k === 'string' && k),
    });
  }
  return out;
}

function sweepHoldTmp() {
  try {
    for (const f of readdirSync(RUNTIME_DIR)) {
      if (/^hold-.*\.json\.tmp$/.test(f)) { try { unlinkSync(join(RUNTIME_DIR, f)); } catch { /* 同上 */ } }
    }
  } catch { /* 目录不存在 */ }
}

/**
 * 同步补发抬起(spawnSync:process.on('exit') 里只能跑同步代码)。限定 Windows。
 *
 * `onlyDeadOwners` 决定"抬谁"(0.2.412 delta 审查 第 3 条):
 *   · false(超时 / 关停路径):这两条路径都是**先 killAllHelpers()** 再释放 —— 所有 helper
 *     都已被同步终止,释放全部是安全的、也是必须的(不能漏)。
 *   · true(helper 非超时异常退出,如 EDR 杀 python.exe):此时**可能还有别的 helper 正按着**
 *     (拖拽是唯一长时间持有的动作)。只释放"属主已不在"的那些,并把它们的 hold 文件一起删掉;
 *     活着的属主那份凭据**原样保留**(既不动它的键,也不删它的文件)。
 */
function releaseHeldKeys(reason, { onlyDeadOwners = false, deadPids = [] } = {}) {
  if (!IS_WIN) return false;
  const entries = holdEntries();
  const knownDead = new Set(deadPids.map(Number));
  // deadPids = 调用方**已经确定死亡**的 pid(比如刚刚触发 exit 事件的那个 helper:子进程刚退出时
  // 句柄可能还在回收,`kill(pid,0)` 会短暂地仍报存活 —— 那是唯一会漏掉自己那份凭据的窗口)
  const targets = onlyDeadOwners
    ? entries.filter((e) => knownDead.has(e.pid) || !holdOwnerAlive(e.pid))
    : entries;
  const keys = new Set();
  for (const entry of targets) for (const k of entry.keys) keys.add(k);
  try {
    spawnSync(VENV_PY, [HELPER, 'release-hold', ...(keys.size ? ['--keys', [...keys].join(',')] : [])],
      { timeout: 5000, windowsHide: true, stdio: 'ignore' });
  } catch { /* 释放尽力而为:绝不因为释放失败把收尾搞崩 */ }
  for (const entry of targets) {
    try { unlinkSync(join(RUNTIME_DIR, entry.file)); } catch { /* 已被并发清理 */ }
  }
  sweepHoldTmp();
  return true;
}

// 层 2:常驻守护进程。父进程以任何方式死掉(含任务管理器整树强杀)⇒ 管道 EOF ⇒ watcher 释放。
// 只挂 win32(mac 有可捕获的 SIGTERM,不需要多一个进程);stdin 与子进程都 unref:
// 不改变"stdin 关闭即自然退出"的既有生命周期。
function startHoldWatcher() {
  if (!IS_WIN) return;
  try {
    const child = spawn(process.execPath, [HOLD_WATCHER], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      env: { ...process.env, CU_WATCH_VENV_PY: VENV_PY, CU_WATCH_HELPER: HELPER, CU_WATCH_RUNTIME_DIR: RUNTIME_DIR },
    });
    child.on('error', () => { /* watcher 起不来只是少了层 2,不阻塞 MCP 本体 */ });
    child.stdin?.on?.('error', () => { /* 同上 */ });
    child.unref();
    child.stdin?.unref?.();
  } catch { /* 同上 */ }
}

class HelperError extends Error {
  constructor(message, payload) {
    super(message);
    this.payload = payload || {};
  }
}

function helperTimeoutMs(kind, extraMs = 0) {
  // 合同第 21 段:动作 20 秒;文字 30000+25×字符数,上限 155000ms;doctor 60 秒。
  if (kind === 'type') return Math.min(155_000, 30_000 + 25 * extraMs);
  if (kind === 'doctor') return 60_000;
  return 20_000 + extraMs;
}

// ── 错误码与信封 ────────────────────────────────────────────────────────
// 工具执行失败 -> MCP {isError:true, content:[文本], structuredContent:{ok:false,code,actionId?,state}}
export function fail(code, { actionId, state: st = 'failed', message, extra = {} } = {}) {
  const text = message || DEFAULT_MESSAGES[code] || code;
  const structuredContent = { ok: false, code, state: st, ...extra };
  if (actionId !== undefined) structuredContent.actionId = actionId;
  return { isError: true, content: [{ type: 'text', text }], structuredContent };
}

/** C2:前台授权缺失时给模型看的文案。只说事实与下一步,不教任何接口 / 文件路径。 */
function foregroundConsentMessage(name, bundleId) {
  const label = String(name || bundleId).slice(0, 200);
  return `目标应用「${label}」（${bundleId}）还没有获得前台操控授权，本次**零投递**：用户的前台窗口和真实鼠标都没有被触碰。`
    + '不要自己改用别的坐标、拆成多次点击或重复调用，也不要让用户自己操作。请**停下**，把下面这句原样告诉用户，然后等用户回复：\n'
    + `「后台操控这个应用打不动了。请在 CC-GUI 的『桌面操控 → 应用授权』里，为『${label}』开启『允许前台操控』（会移动真实鼠标，默认 60 分钟有效）。开启后告诉我，我用新的 actionId 重试。」\n`
    + '用户确认开启后，请用**新的 actionId** 重试同一个动作。';
}

/**
 * C2:前台授权闸门。args.foreground === true、应用已授权、却没有未过期的前台授权 → 返回拒绝回执;
 * 否则返回 null。应用没授权时不返回本码(交给 CU_APP_NOT_ALLOWED 路径,不把前台开关暴露给无权应用)。
 * 查两次(安全审计发现单查一次不够):入队前查,快速失败、不占 actionId;**开始执行前再查**
 * —— 动作可能在队列里等很久(队列最多 32 个、单个文字输入最长 155 秒),期间用户可能关掉前台授权、
 * 授权到期,或刚刚才授权这个应用,一律以动作真正开始执行那一刻的授权为准。复查到真正投递之间还隔着
 * 取窗口列表的几次调用(通常不到 1 秒),是已知残余(见 C2 方案第 11 节)。
 * 前提(第二次安全复审记录):应用未授权时本函数放行,靠随后的 resolveTarget 用它读到的授权表做应用授权检查兜底
 * (本函数返回到 resolveTarget 读授权表之间没有 await);往两者之间插入异步等待会在这里留下缝隙。
 */
function foregroundConsentGate(args, target, actionId) {
  if (args.foreground !== true) return null;
  const grants = readGrants();
  if (!appGranted(grants, target.bundleId) || foregroundGranted(grants, target.bundleId)) return null;
  const entry = appEntry(grants, target.bundleId);
  return fail('CU_FOREGROUND_CONSENT_REQUIRED', {
    actionId,
    message: foregroundConsentMessage(entry?.name || target.bundleId, target.bundleId),
    extra: { target: { bundleId: target.bundleId, name: entry?.name || target.bundleId } },
  });
}

const DEFAULT_MESSAGES = {
  CU_INVALID_ARGUMENT: '参数非法(见字段说明);未执行任何动作。',
  CU_INVALID_COORDINATE: '坐标不是原图内的合法整数像素;未投递。',
  CU_SCREENSHOT_REQUIRED: '没有可用的截图映射:请先对本实例调用 screenshot,或带上有效的 snapshotId。',
  CU_STALE_SNAPSHOT: 'snapshotId 已失效(被新截图取代、来自其他实例或文件已清理);请重新截图,不按新前台猜坐标。',
  // C2:前台操控必须由用户在面板里按应用、限时授权。文案只引导"停下、找用户开开关",
  // 不教任何接口 / 文件路径(防模型自己去给自己授权)。
  // (实际返回时都由 foregroundConsentGate 带上具体应用名的文案;这里是不含占位符的兜底说明。)
  CU_FOREGROUND_CONSENT_REQUIRED: '目标应用还没有获得前台操控授权，本次**零投递**。请**停下**，告诉用户在 CC-GUI 的『桌面操控 → 应用授权』里为该应用开启『允许前台操控』（会移动真实鼠标，默认 60 分钟有效），开启后用**新的 actionId** 重试。',
  // 不教接口(r154):旧文案写着授权接口,"想把任务做完"的模型读到会自己去调接口给自己授权。
  CU_APP_NOT_ALLOWED: `目标应用未被授权,或属于禁止操控的类别(${forbiddenCategoryLabels()})。请让用户在 CC-GUI 的「桌面操控」面板里授权;不要自行修改授权。`,
  CU_TARGET_NOT_FOUND: '找不到目标窗口(bundleId/pid/windowId 需来自 window_list 的已授权窗口)。',
  CU_TARGET_LOOKUP_FAILED: '窗口查询失败;未投递任何动作。',
  CU_PERMISSION_REQUIRED: '缺少系统权限(屏幕录制/辅助功能);未投递任何动作。',
  CU_DISPATCH_FAILED: '投递失败;未执行全局点击,真实指针/焦点/内容不变。',
  // Windows 专用码(§2.3)。文案里必须带「用新的 actionId 重试」:canonicalParams 把 foreground
  // 算进参数指纹,同一个 actionId 换成 foreground:true 会撞 CU_ACTION_CONFLICT(第二个困惑错误)。
  CU_INPUT_UNSUPPORTED: '本平台的后台输入通道不可用(执行层缺失或尚未声明);未投递任何动作,也没有改成全局点击。',
  CU_UIA_BLOCKED: 'UI Automation 元素级通道不可达(元素/pattern 不可用);未投递任何动作。',
  CU_UIPI_BLOCKED: '目标进程的完整性级别高于本进程(UIPI),输入被系统拦截;已投递的部分不会生效,请以管理员身份重试本工具。',
  CU_BACKGROUND_UNSUPPORTED: IS_WIN
    ? '该目标没有可用的后台通道(UI Automation 元素不可达,消息投递也拿不到可投递的窗口);本平台不会自动改成全局点击。'
      + '不要自己改用前台;若用户已在「桌面操控 → 应用授权」里为该应用开启「允许前台操控」,可用【新的 actionId】重试并显式 foreground:true'
      + '(会移动真实光标、把目标窗口切到前台,可能打断用户);否则请先停下,让用户去面板开启。'
    : '该目标当前不接受后台输入,且本调用未显式要求前台;未动用户前台。'
      + '不要自己改用前台;若用户已在「桌面操控 → 应用授权」里为该应用开启「允许前台操控」,可用新的 actionId 重试 foreground:true;否则请先停下,让用户去面板开启。',
  CU_TARGET_CHANGED: '目标与当前焦点不符;未动用户前台。',
  CU_SCREEN_SCOPE_REQUIRED: '需要用户独立勾选「允许主屏全部可见内容」;本次不返回任何屏幕像素。',
  CU_INSTANCE_CHANGED: 'instanceId 与本实例不符(旧进程/其他实例的请求);零投递。',
  CU_ACTION_CONFLICT: '相同 actionId 的已有请求参数不同;未登记、未投递。',
  CU_ACTION_NOT_FOUND: '该 actionId 在本实例从未登记过,不能推断它是否执行过。',
  CU_ACTION_EXPIRED: '该 actionId 的终态已超出本实例保留窗口(最新 100 个终态 / 最多 1 小时);不能自动重试。',
  CU_UNSUPPORTED_KEY: '不支持的键或键组合;整串在投递前拒绝,没有部分按键。',
  CU_BUSY: '等待队列已满(32);本次动作未登记、未投递。',
  CU_TIMEOUT: '动作超时;已结束相关 helper,不留按下的修饰键,也不自动重试。',
  CU_INTERRUPTED: '用户已停止操控或接管;未开始的动作不执行。',
  CU_RUNTIME_UNAVAILABLE: '计算机使用运行时尚未就绪(首次调用工具时自动准备);失败原因见文本。',
};

function ok(actionId, method, target, verification, text, extra = {}) {
  const structuredContent = {
    ok: true, actionId, method, target, verification, state: verification, ...extra,
  };
  const content = [];
  if (extra.image) {
    content.push({ type: 'image', data: extra.image.data, mimeType: extra.image.mimeType });
    delete structuredContent.image;
  }
  content.push({ type: 'text', text });
  return { isError: false, content, structuredContent };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function codePointLength(text) {
  return Array.from(text).length;
}

// ── 键名解析(合同第 19 段) ──────────────────────────────────────────────
const MODIFIER_ALIASES = {
  cmd: 'cmd', command: 'cmd',
  option: 'option', opt: 'option', alt: 'option',
  ctrl: 'ctrl', control: 'ctrl',
  shift: 'shift',
};
const MODIFIER_FLAGS = { shift: 1 << 17, ctrl: 1 << 18, option: 1 << 19, cmd: 1 << 20 };
const KEY_ALIASES = {
  up: 'arrow_up', down: 'arrow_down', left: 'arrow_left', right: 'arrow_right',
  arrow_up: 'arrow_up', arrow_down: 'arrow_down', arrow_left: 'arrow_left', arrow_right: 'arrow_right',
  escape: 'escape', esc: 'escape',
  return: 'return', enter: 'enter',
  tab: 'tab', space: 'space',
  backspace: 'backspace', delete: 'backspace', // 合同:delete 是 backspace 的别名(向后删)
};
const KEYCODES = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13,
  e: 14, r: 15, y: 16, t: 17, '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23,
  '=': 24, '9': 25, '7': 26, '-': 27, '8': 28, '0': 29, ']': 30, o: 31, u: 32, '[': 33,
  i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44,
  n: 45, m: 46, '.': 47, '`': 50,
  tab: 48, space: 49, backspace: 51, escape: 53, return: 36, enter: 76,
  arrow_left: 123, arrow_right: 124, arrow_down: 125, arrow_up: 126,
};

// ── Windows 虚拟键码(VK) ────────────────────────────────────────────────
// Windows 的修饰符集合是 ctrl/shift/alt(option 是 alt 的别名);**没有 cmd**(它是 macOS 专用键,
// 在 win32 上必须整串拒绝,不许"当作没看见修饰符"退化成普通按键)。
const WIN_MODIFIER_ALIASES = {
  ctrl: 'ctrl', control: 'ctrl',
  shift: 'shift',
  alt: 'alt', option: 'alt',
};
// 与 mac 的 KEY_ALIASES 同口径:delete 是 backspace 的别名(向后删,VK_BACK=0x08),
// enter 与 return 同义(VK_RETURN=0x0D)。
const WIN_VK = {
  a: 0x41, b: 0x42, c: 0x43, d: 0x44, e: 0x45, f: 0x46, g: 0x47, h: 0x48, i: 0x49, j: 0x4a,
  k: 0x4b, l: 0x4c, m: 0x4d, n: 0x4e, o: 0x4f, p: 0x50, q: 0x51, r: 0x52, s: 0x53, t: 0x54,
  u: 0x55, v: 0x56, w: 0x57, x: 0x58, y: 0x59, z: 0x5a,
  '0': 0x30, '1': 0x31, '2': 0x32, '3': 0x33, '4': 0x34,
  '5': 0x35, '6': 0x36, '7': 0x37, '8': 0x38, '9': 0x39,
  tab: 0x09, space: 0x20, backspace: 0x08, escape: 0x1b, return: 0x0d,
  arrow_left: 0x25, arrow_up: 0x26, arrow_right: 0x27, arrow_down: 0x28,
  // 真正的 Delete 键。契约里 `delete` 是 backspace 的别名(两端同义,check-cu-keys 锁死),
  // Windows 上想按标着 Delete 的那个键就用这两个名字 —— **描述里承诺过的键名必须在这里认**,
  // 否则模型照描述调用会拿到 CU_UNSUPPORTED_KEY(0.2.412 delta 审查 D-1)。
  vk_delete: 0x2e, del: 0x2e,
};

/** Windows 侧解析(VK 表);mac 侧走下面的老实现,两边互不影响。 */
function parseKeySpecWin(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return { ok: false };
  const parts = raw.split('+');
  if (parts.some((p) => p === '')) return { ok: false };
  const mods = [];
  for (let i = 0; i < parts.length - 1; i += 1) {
    const mod = WIN_MODIFIER_ALIASES[parts[i].toLowerCase()];
    if (!mod) return { ok: false };                       // "cmd+c"(macOS 修饰符)整串拒绝
    if (mods.includes(mod)) return { ok: false };          // "ctrl+ctrl+a"
    mods.push(mod);
  }
  if (mods.length !== parts.length - 1) return { ok: false };
  const rawKey = parts[parts.length - 1];
  const lower = rawKey.toLowerCase();
  let key = KEY_ALIASES[lower];                            // up/down/left/right/enter/escape/delete 等别名
  let unicode = null;
  if (!key && /^[a-z]$/.test(lower)) {
    key = lower;
    unicode = rawKey;
  } else if (!key && /^[0-9]$/.test(lower)) {
    key = lower;
    unicode = lower;
  }
  // 具名键(不是单字符也不是别名):先查 WIN_VK,再决定整串拒绝 —— `vk_delete`/`del` 就走这条
  if (!key && Object.prototype.hasOwnProperty.call(WIN_VK, lower)) key = lower;
  if (!key) return { ok: false };                          // "f13" / "unknown_key"
  if (key === 'enter') key = 'return';
  const vk = WIN_VK[key];
  if (vk === undefined) return { ok: false };
  const isChar = /^[a-z0-9]$/.test(key);
  // 带 ctrl/alt 的单字符键按"真实快捷键"投递(走 VK,不塞 WM_CHAR),否则按字符投递。
  const useChar = isChar && !mods.includes('ctrl') && !mods.includes('alt');
  if (!useChar) unicode = null;
  return { ok: true, mods, key, vk, keycode: vk, flags: 0, unicode, isChar };
}

/**
 * 解析按键串。整串先完整解析,任何一处不合法都拒绝(不产生部分按键)。
 * 返回 {ok:true, mods:[...], key, keycode, flags, unicode} 或 {ok:false};
 * Windows 上额外给 `vk`(虚拟键码)。第二参可选:省略 = 当前进程平台(既有调用方与 mac 语义不变)。
 */
export function parseKeySpec(raw, platformName = process.platform) {
  if (platformName === 'win32') return parseKeySpecWin(raw);
  if (typeof raw !== 'string' || raw.length === 0) return { ok: false };
  const parts = raw.split('+');
  if (parts.some((p) => p === '')) return { ok: false };        // "cmd+" / "+a"
  const mods = [];
  for (let i = 0; i < parts.length - 1; i += 1) {
    const mod = MODIFIER_ALIASES[parts[i].toLowerCase()];
    if (!mod) return { ok: false };                              // "a+b" / "meta+a"
    if (mods.includes(mod)) return { ok: false };                // "cmd+cmd+a"
    mods.push(mod);
  }
  if (mods.length !== parts.length - 1) return { ok: false };
  const rawKey = parts[parts.length - 1];
  const lower = rawKey.toLowerCase();
  let key = KEY_ALIASES[lower];
  let unicode = null;
  if (!key && /^[a-z]$/.test(lower)) {
    key = lower;
    if (/^[A-Z]$/.test(rawKey)) { if (!mods.includes('shift')) mods.push('shift'); }
    unicode = rawKey.length === 1 ? rawKey : lower;
  } else if (!key && /^[0-9]$/.test(lower)) {
    key = lower;
    unicode = lower;
  }
  if (!key) return { ok: false };                                // "f13" / "unknown_key"
  if (key === 'enter') key = 'return';                           // 数字键盘回车与回车同义(语义上都是换行)
  const keycode = KEYCODES[key];
  if (keycode === undefined) return { ok: false };
  let flags = 0;
  for (const mod of mods) flags |= MODIFIER_FLAGS[mod];
  // 单字符键:带 cmd/ctrl 时按"真实快捷键"投递(不塞 unicode,避免变成插入文字);
  // 其余情况用 unicode 直投,大小写/中文/emoji 都原样。
  const isChar = /^[a-z0-9]$/.test(key);
  if (isChar && (mods.includes('cmd') || mods.includes('ctrl'))) unicode = null;
  return { ok: true, mods, key, keycode, flags, unicode, isChar };
}

/** 期望的文本状态转移;返回 null 表示这个键的效果无法从文本状态预测。 */
export function expectedAfter(before, spec) {
  if (!before || !before.readable) return null;
  const text = before.text;
  const start = Number.isInteger(before.selStart) ? before.selStart : text.length;
  const end = Number.isInteger(before.selEnd) ? before.selEnd : start;
  const caret = start === end ? start : Math.min(start, end);
  const replace = (ins) => ({ text: text.slice(0, start) + ins + text.slice(end), selStart: start + ins.length, selEnd: start + ins.length });
  const move = (pos) => ({ text, selStart: Math.max(0, Math.min(text.length, pos)), selEnd: Math.max(0, Math.min(text.length, pos)) });
  const { mods, key, isChar } = spec;
  if (mods.includes('cmd') || mods.includes('ctrl')) {
    if (mods.length === 1 && mods[0] === 'cmd' && key === 'a') return { text, selStart: 0, selEnd: text.length };
    return null; // 拷贝/粘贴/自定义快捷键:文本状态不可预测
  }
  if (key === 'arrow_left') return move(caret - 1);
  if (key === 'arrow_right') return move(caret + 1);
  if (key === 'arrow_up' || key === 'arrow_down') return null;
  if (key === 'backspace') {
    if (start !== end) return { text: text.slice(0, start) + text.slice(end), selStart: start, selEnd: start };
    if (caret === 0) return { text, selStart: 0, selEnd: 0 };
    return { text: text.slice(0, caret - 1) + text.slice(caret), selStart: caret - 1, selEnd: caret - 1 };
  }
  if (key === 'return') return replace('\n');
  if (key === 'tab') return replace('\t');
  if (key === 'space') return replace(' ');
  if (key === 'escape') return null;
  if (isChar) return replace(spec.unicode || key);
  return null;
}

function sameState(a, b) {
  if (!a || !b) return false;
  if (a.readable !== b.readable) return false;
  if (!a.readable) return false;
  return a.text === b.text && a.selStart === b.selStart && a.selEnd === b.selEnd;
}

// ── 实例状态:动作登记表 + 快照表 ───────────────────────────────────────
const state = {
  actions: new Map(),      // actionId -> { paramsKey, status, receipt, at, done }
  terminalOrder: [],       // 终态 actionId 顺序(用于淘汰)
  expired: new Map(),      // actionId -> 过期时间(区分 EXPIRED 与 NOT_FOUND)
  snapshots: new Map(),    // snapshotId -> { imgW, imgH, logicalW, logicalH, bounds, displayId, file, at }
  lastSnapshotId: null,
  seq: 0,
  appInfo: new Map(),      // bundleId -> {installed, path, name}
  queueLen: 0,
  stopped: false,          // 用户停止操控(本实例)
};

function pruneActions(now = Date.now()) {
  while (state.terminalOrder.length > ACTION_KEEP_TERMINAL) {
    const id = state.terminalOrder.shift();
    const entry = state.actions.get(id);
    if (entry && entry.done) {
      state.actions.delete(id);
      state.expired.set(id, now);
    }
  }
  for (const [id, entry] of state.actions) {
    if (entry.done && now - entry.at > ACTION_TERMINAL_TTL_MS) {
      state.actions.delete(id);
      state.expired.set(id, now);
    }
  }
  // expired 标记本身也有上限,避免无限留 id
  if (state.expired.size > 500) {
    const cut = state.expired.size - 500;
    let i = 0;
    for (const key of state.expired.keys()) {
      state.expired.delete(key);
      i += 1;
      if (i >= cut) break;
    }
  }
}

function canonicalParams(name, args) {
  const norm = (value) => {
    if (Array.isArray(value)) return value.map(norm);
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).sort()) out[key] = norm(value[key]);
      return out;
    }
    return value;
  };
  return JSON.stringify({ tool: name, args: norm(args || {}) });
}

// ── 授权与目标 ──────────────────────────────────────────────────────────
async function appInstalled(bundleId) {
  if (state.appInfo.has(bundleId)) return state.appInfo.get(bundleId);
  let info = { installed: false, path: null, name: null };
  try {
    const r = await runHelper(['app-info', '--bundle-id', bundleId], { timeoutMs: 15_000 });
    info = { installed: Boolean(r.installed), path: r.path || null, name: r.name || null };
  } catch (e) {
    if (e instanceof HelperError) info = { installed: false, path: null, name: null };
    else throw e;
  }
  state.appInfo.set(bundleId, info);
  return info;
}

async function listWindows() {
  const r = await runHelper(['windows'], { timeoutMs: 15_000 });
  return { frontmost: r.frontmost || null, windows: r.windows || [] };
}

function findTargetWindow(windows, target) {
  // bundleId 的比较走平台口径(mac 精确;Windows 归一化大小写/分隔符)—— 授权表里存的可能是
  // 手填的另一种写法,窗口路径来自内核,不归一化就会"授权了却找不到窗口"(0.2.412 审查 必修-5)。
  return windows.find((w) => w.pid === target.pid && Number(w.id) === target.windowId
    && sameAppId(w.bundleId, target.bundleId)) || null;
}

/** 目标解析:①授权 ②窗口查找。返回 {ok:true, window} 或失败码。 */
async function resolveTarget(target) {
  // 底线先于授权表(r154):声明的目标属禁止类别就直接拒,不读授权表、不查窗口。
  const declared = forbiddenAppReason(target.bundleId);
  if (declared) return { ok: false, code: 'CU_APP_NOT_ALLOWED', detail: forbiddenActionDetail(declared) };
  const grants = readGrants();
  const info = await appInstalled(target.bundleId);
  if (info.installed && !appGranted(grants, target.bundleId)) {
    return { ok: false, code: 'CU_APP_NOT_ALLOWED' };
  }
  let listing;
  try {
    listing = await listWindows();
  } catch (e) {
    return { ok: false, code: 'CU_TARGET_LOOKUP_FAILED', detail: String(e.message || e).slice(0, 200) };
  }
  const win = findTargetWindow(listing.windows, target);
  if (!win) return { ok: false, code: 'CU_TARGET_NOT_FOUND' };
  // 再按窗口**真实** id 判一次(声明 id 与真实 id 由 findTargetWindow 要求相等,这里是纵深)
  const actual = forbiddenAppReason(win.bundleId);
  if (actual) return { ok: false, code: 'CU_APP_NOT_ALLOWED', detail: forbiddenActionDetail(actual) };
  if (!appGranted(grants, win.bundleId)) return { ok: false, code: 'CU_APP_NOT_ALLOWED' };
  return { ok: true, window: win };
}

// ── 快照 ────────────────────────────────────────────────────────────────
function nextSnapshotId() {
  state.seq += 1;
  return `cu_snap_${INSTANCE_SHORT}_${state.seq}`;
}

function snapshotUsable(snap) {
  return Boolean(snap && snap.file && existsSync(snap.file));
}

/**
 * 解析本次动作使用的截图映射。
 * 返回 {mapping} 或 {earlyError} (必须先报,不用再查目标) 或 {deferredError}
 * (snapshotId 本实例从未签发 -> 无法判定映射;如果目标本身就不存在,先报目标问题)。
 */
function resolveSnapshot(snapshotId) {
  if (snapshotId === undefined) {
    const snap = state.lastSnapshotId ? state.snapshots.get(state.lastSnapshotId) : null;
    if (!snapshotUsable(snap)) return { earlyError: 'CU_SCREENSHOT_REQUIRED' };
    return { mapping: snap };
  }
  const latest = state.lastSnapshotId ? state.snapshots.get(state.lastSnapshotId) : null;
  if (snapshotId === state.lastSnapshotId && snapshotUsable(latest)) return { mapping: latest };
  const owned = state.snapshots.get(snapshotId);
  if (owned || (SNAPSHOT_RE.test(snapshotId) && SNAPSHOT_RE.exec(snapshotId)[1] === INSTANCE_SHORT)
      || (SNAPSHOT_RE.test(snapshotId) && SNAPSHOT_RE.exec(snapshotId)[1] !== INSTANCE_SHORT)) {
    // 本实例签发过但不是最新 / 本实例签发的文件已被清理 / 其他实例的 snapshotId
    return { earlyError: 'CU_STALE_SNAPSHOT' };
  }
  return { deferredError: 'CU_STALE_SNAPSHOT' };
}

function mapPoint(snap, x, y) {
  const lx = Math.round(snap.bounds.x + (x * snap.logicalW) / snap.imgW);
  const ly = Math.round(snap.bounds.y + (y * snap.logicalH) / snap.imgH);
  return [lx, ly];
}

/** 坐标:JSON 类型不对 -> CU_INVALID_ARGUMENT;是数字但不合法 -> CU_INVALID_COORDINATE。 */
function checkCoordinateArg(value, name) {
  if (typeof value !== 'number') return { code: 'CU_INVALID_ARGUMENT', message: `${name} 必须是数字(JSON number)。` };
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    return { code: 'CU_INVALID_COORDINATE', message: `${name}=${JSON.stringify(value)} 不是合法像素整数(需 0≤v 的整数);未投递。` };
  }
  return null;
}

function checkCoordinateBounds(value, limit, name) {
  if (value >= limit) {
    return { code: 'CU_INVALID_COORDINATE', message: `${name}=${value} 超出原图范围(合法范围 0–${limit - 1});未投递。` };
  }
  return null;
}

// ── 工具 schema ─────────────────────────────────────────────────────────
const COORD_NOTE = '坐标一律使用【最近一次 screenshot 返回图像的像素坐标】,左上角为 (0,0);服务端自动映射为屏幕逻辑坐标。';
const TARGET_NOTE = 'target 必须是当前已授权窗口(window_list 只列已授权应用的窗口):bundleId/pid/windowId 三字段都要给。';
const ACTION_NOTE = 'actionId 由调用方提供(1–64 位字母/数字/_/-),相同 actionId 同参数重试返回已有回执,异参 CU_ACTION_CONFLICT。';

const targetSchema = {
  type: 'object',
  description: TARGET_NOTE,
  properties: {
    bundleId: { type: 'string', description: '目标应用 bundleId(如 com.apple.TextEdit)' },
    pid: { type: 'integer', description: '目标进程 pid' },
    windowId: { type: 'integer', description: '目标窗口 id(CGWindowID,来自 window_list)' },
  },
  required: ['bundleId', 'pid', 'windowId'],
};

const commonActionProps = () => ({
  actionId: { type: 'string', description: ACTION_NOTE },
  target: targetSchema,
  snapshotId: { type: 'string', description: '截图身份(来自 screenshot 回执)。省略 = 用本实例最近一次有效截图。' },
  foreground: { type: 'boolean', description: '只有显式 true 才允许全局事件(会影响用户前台);省略与 false 同义 = 后台定向投递。'
    + '只有用户已在「桌面操控 → 应用授权」面板为 target.bundleId 开启「允许前台操控」(限时)时才可能成功;'
    + '否则返回 CU_FOREGROUND_CONSENT_REQUIRED 且零投递。' },
  instanceId: { type: 'string', description: 'MCP 实例身份(initialize 回执的 instanceId)。' },
});

const xyProps = {
  x: { type: 'integer', description: '截图像素 X' },
  y: { type: 'integer', description: '截图像素 Y' },
};

const TOOLS = [
  {
    name: 'screenshot',
    description: '截取画面。不带 target 时截主屏,必须先由用户勾选「允许主屏全部可见内容」,否则 CU_SCREEN_SCOPE_REQUIRED 且不返回任何像素。'
      + '回执给出 snapshotId 与图像精确像素尺寸 imgW×imgH——后续坐标工具都以这张图的像素为准。' + COORD_NOTE,
    inputSchema: {
      type: 'object',
      properties: {
        max_width: { type: 'integer', description: '返回图像最大宽度像素(默认 1600,0=原始分辨率)。坐标始终按实际返回的图像尺寸计。' },
        target: targetSchema,
      },
    },
  },
  {
    name: 'window_list',
    description: '列出【已授权应用】的前台层窗口(id/pid/bundleId/标题/bounds/displayId,逻辑坐标)。未授权应用的窗口连标题也不返回。被动查询,不动焦点/鼠标。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'cursor_position',
    description: '查询鼠标光标位置。未授权全屏范围时只在已授权目标窗口内返回局部坐标,其他位置返回 CU_SCREEN_SCOPE_REQUIRED。被动查询,零干扰。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'doctor',
    description: '环境自检:屏幕录制/辅助功能/运行时/各应用授权的分别状态。被动,不激活窗口、不输入。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'action_status',
    description: '只读查询某个 actionId 在本实例的状态(queued/running/dispatched/verified/unknown/failed/cancelled)与已有回执。从未登记 CU_ACTION_NOT_FOUND,超出保留窗口 CU_ACTION_EXPIRED;都不代表"未执行"。',
    inputSchema: {
      type: 'object',
      properties: {
        actionId: { type: 'string', description: ACTION_NOTE },
        instanceId: { type: 'string', description: 'MCP 实例身份。' },
      },
      required: ['actionId'],
    },
  },
  {
    name: 'left_click',
    description: '在 (x,y) 单击左键。默认后台定向投递到 target 窗口(不抢前台、不动用户光标);找不到窗口就是 CU_TARGET_NOT_FOUND,绝不退化成全局点击。只有 foreground:true 且用户已在面板为该应用开启「允许前台操控」时才走全局事件(会打断用户前台)。'
      + COORD_NOTE + ACTION_NOTE,
    inputSchema: { type: 'object', properties: { ...commonActionProps(), ...xyProps }, required: ['actionId', 'target', 'x', 'y'] },
  },
  {
    name: 'double_click',
    description: '在 (x,y) 双击左键。前后台策略同 left_click。' + COORD_NOTE + ACTION_NOTE,
    inputSchema: { type: 'object', properties: { ...commonActionProps(), ...xyProps }, required: ['actionId', 'target', 'x', 'y'] },
  },
  {
    name: 'right_click',
    description: '在 (x,y) 单击右键(上下文菜单)。前后台策略同 left_click。' + COORD_NOTE + ACTION_NOTE,
    inputSchema: { type: 'object', properties: { ...commonActionProps(), ...xyProps }, required: ['actionId', 'target', 'x', 'y'] },
  },
  {
    name: 'drag',
    description: '从 (x1,y1) 按住左键拖到 (x2,y2)。默认后台定向投递到 target;foreground:true 且用户已在面板为该应用开启「允许前台操控」时才走全局(影响前台)。' + COORD_NOTE + ACTION_NOTE,
    inputSchema: {
      type: 'object',
      properties: {
        ...commonActionProps(),
        x1: { type: 'integer' }, y1: { type: 'integer' }, x2: { type: 'integer' }, y2: { type: 'integer' },
      },
      required: ['actionId', 'target', 'x1', 'y1', 'x2', 'y2'],
    },
  },
  {
    name: 'scroll',
    description: '在 (x,y) 滚轮滚动。direction: up/down(默认 down);amount: 行数(默认 3,正整数)。默认后台定向投递到 target。' + COORD_NOTE + ACTION_NOTE,
    inputSchema: {
      type: 'object',
      properties: {
        ...commonActionProps(),
        ...xyProps,
        direction: { type: 'string', enum: ['up', 'down'] },
        amount: { type: 'integer' },
      },
      required: ['actionId', 'target', 'x', 'y'],
    },
  },
  {
    name: 'type',
    description: '把文本输入 target 窗口的文本元素(后台直接写入目标自己,不抢前台、无全局事件),并用读回原文验证;读不回时回执 verification=unknown,不声称输入成功。上限 5000 个 Unicode 码点,空串成功且零动作。' + ACTION_NOTE,
    inputSchema: {
      type: 'object',
      properties: { ...commonActionProps(), text: { type: 'string' } },
      required: ['actionId', 'target', 'text'],
    },
  },
  {
    name: 'key',
    description: '按快捷键/单键,如 "cmd+c"、"return"、"escape"、"arrow_left"。支持字母/数字、return/enter、escape/esc、tab、space、backspace/delete、up/down/left/right(=arrow_*),修饰符 cmd/command、option/alt、ctrl/control、shift 用 + 连接(大小写忽略)。整串先校验再投递:非法键不产生部分按键。已投递的组合键以目标光标/选择/文本状态验证,读不回就报 unknown。' + ACTION_NOTE,
    inputSchema: {
      type: 'object',
      properties: { ...commonActionProps(), keys: { type: 'string' } },
      required: ['actionId', 'target', 'keys'],
    },
  },
];

const SIDE_EFFECT_TOOLS = new Set(['left_click', 'double_click', 'right_click', 'drag', 'scroll', 'type', 'key']);

// ── 工具描述的平台化(§A-2 #10) ─────────────────────────────────────────
// 模型只看得见描述:macOS 那句"后台定向投递不抢前台"照搬到 Windows 就是假话(Chromium/UWP
// 的后台通道盖不到),模型会据此以为一定成功。工具集合与 inputSchema 两个平台完全一致
// (check-cu-protocol 的"必须保留"断言 + schema 循环),**只有描述**按平台给。
const WIN_LADDER_NOTE = '【Windows 后台通道】先走 UI Automation 元素级操作(不抢前台、不动光标、可读回校验);'
  + '元素/pattern 不可达时才降级成窗口消息投递(PostMessage/直投,只对传统 Win32 控件有效,'
  + '浏览器/自绘界面覆盖不到,且没有可靠的失败信号)。两条都不通时明确报 CU_BACKGROUND_UNSUPPORTED,'
  + '**绝不自动改成全局点击**。全局投递(SendInput)只在你显式传 foreground:true、且用户已在 CC-GUI 的「桌面操控 → 应用授权」里'
  + '为该应用开启「允许前台操控」时才走(没开会返回 CU_FOREGROUND_CONSENT_REQUIRED,请停下让用户去开):'
  + '那会移动真实光标、把目标窗口切到前台。';

const WIN_TOOL_DESCRIPTIONS = {
  left_click: `在 (x,y) 单击左键。${WIN_LADDER_NOTE}${COORD_NOTE}${ACTION_NOTE}`,
  double_click: `在 (x,y) 双击左键。${WIN_LADDER_NOTE}${COORD_NOTE}${ACTION_NOTE}`,
  right_click: `在 (x,y) 单击右键(上下文菜单)。${WIN_LADDER_NOTE}${COORD_NOTE}${ACTION_NOTE}`,
  drag: `从 (x1,y1) 按住左键拖到 (x2,y2)。${WIN_LADDER_NOTE}${COORD_NOTE}${ACTION_NOTE}`,
  scroll: `在 (x,y) 滚轮滚动。direction: up/down(默认 down);amount: 行数(默认 3,正整数)。`
    + `Windows 上优先用 UI Automation 的 ScrollPattern(不需要光标与焦点),拿不到才降级成窗口消息。`
    + `${WIN_LADDER_NOTE}${COORD_NOTE}${ACTION_NOTE}`,
  type: '把文本输入 target 窗口的文本元素。'
    + 'Windows 上优先用 UI Automation 的 ValuePattern 直接写控件值(不抢前台、不经键盘、不经焦点),并读回 CurrentValue 校验;'
    + '没有 ValuePattern 时才降级成窗口消息逐字符投递(WM_CHAR,只对传统 Win32 编辑控件有效)。'
    + '读回校验成功时 verification=verified;**读不回或没有可读回的元素时 verification=unknown,不声称输入成功**。'
    + `${WIN_LADDER_NOTE}上限 5000 个 Unicode 码点,空串成功且零动作。${ACTION_NOTE}`,
  key: '按快捷键/单键,如 "ctrl+a"、"return"、"escape"、"arrow_left"。'
    + '支持字母/数字、return/enter、escape/esc、tab、space、backspace/delete、up/down/left/right(=arrow_*),'
    + '修饰符 ctrl/control、shift、alt/option 用 + 连接(大小写忽略;**cmd 是 macOS 专用修饰符,在 Windows 上整串拒绝**)。'
    + '整串先校验再投递:非法键不产生部分按键。**Windows 上 delete 与 backspace 同义(都是退格,契约与 macOS 一致);'
    + '标着 Delete 的那个键用 vk_delete 或 del(VK_DELETE 0x2E)**。Windows 上组合键没有对应的 UI Automation pattern,'
    + '后台按键以窗口消息投递执行且**读不回目标文本**(verification 恒为 unknown,不声称按下了)。'
    + `${WIN_LADDER_NOTE}${ACTION_NOTE}`,
};

/** 工具清单(纯函数:注入平台名即可测描述,不需要任何产品 env 钩子)。 */
export function buildTools(platformName = process.platform) {
  if (platformName !== 'win32') return TOOLS;
  return TOOLS.map((tool) => (WIN_TOOL_DESCRIPTIONS[tool.name]
    ? { ...tool, description: WIN_TOOL_DESCRIPTIONS[tool.name] }
    : tool));
}

// ── 动作登记 + 串行队列 ─────────────────────────────────────────────────
let toolQueue = Promise.resolve();
const MAX_WAITING = 32;

function actionStatusOf(receipt) {
  if (!receipt) return 'unknown';
  // 失败回执自己标了 unknown(可能已部分投递)时,action_status 与回执口径一致,不报 failed
  if (receipt.isError) return receipt.structuredContent?.state === 'unknown' ? 'unknown' : 'failed';
  const v = receipt.structuredContent?.verification;
  if (v === 'verified') return 'verified';
  if (v === 'unknown') return 'unknown';
  return 'dispatched';
}

function helperFailure(error, actionId) {
  const message = String(error?.message || error).slice(0, 300);
  if (error instanceof HelperError) {
    const payload = error.payload || {};
    if (payload.code === 'UNREADABLE' || payload.reason === 'permission') {
      return fail('CU_PERMISSION_REQUIRED', { actionId, message: `${DEFAULT_MESSAGES.CU_PERMISSION_REQUIRED} (${payload.code || payload.reason})` });
    }
    // Windows 的稳定码原样透传(§3.2 B-3 #4):CU_BACKGROUND_UNSUPPORTED 的文案里带
    // "用新的 actionId 重试"这条可行动指引,不能被改写成泛化的 CU_DISPATCH_FAILED。
    // 文本面 = 本仓的默认文案 + helper 的原始错误(默认文案是模型要读的指引)。
    if (PASSTHROUGH_CODES.has(payload.code)) {
      return fail(payload.code, {
        actionId,
        message: `${DEFAULT_MESSAGES[payload.code]}${message ? ` (helper: ${message})` : ''}`,
      });
    }
    return fail('CU_DISPATCH_FAILED', { actionId, message: `${message}` });
  }
  if (error?.code === 'CU_TIMEOUT' || /超时|timeout/i.test(message)) {
    return fail('CU_TIMEOUT', { actionId, message: `${DEFAULT_MESSAGES.CU_TIMEOUT} (${message})` });
  }
  return fail('CU_DISPATCH_FAILED', { actionId, message });
}

/** helper 回给 Node 侧、需要原样冒泡到回执的稳定码(其余一律归 CU_DISPATCH_FAILED)。 */
const PASSTHROUGH_CODES = new Set(['CU_INPUT_UNSUPPORTED', 'CU_UIA_BLOCKED', 'CU_UIPI_BLOCKED', 'CU_BACKGROUND_UNSUPPORTED']);

/** 副作用工具统一入口:参数校验 -> actionId 去重/冲突 -> 排队串行执行。 */
async function runAction(name, args, body) {
  const actionId = args.actionId;
  if (typeof actionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(actionId)) {
    return fail('CU_INVALID_ARGUMENT', {
      message: 'actionId 必须由调用方提供,1–64 位字母/数字/_/-;零投递。',
    });
  }
  if (args.instanceId !== undefined && args.instanceId !== INSTANCE_ID) {
    return fail('CU_INSTANCE_CHANGED', { actionId });
  }
  const target = args.target;
  const targetOk = isPlainObject(target)
    && typeof target.bundleId === 'string' && target.bundleId.length > 0
    && Number.isInteger(target.pid) && target.pid > 0
    && Number.isInteger(target.windowId) && target.windowId > 0;
  if (!targetOk) {
    return fail('CU_INVALID_ARGUMENT', {
      actionId,
      message: 'target 必须同时给出 bundleId(非空)、pid(正整数)、windowId(正整数);零投递。',
    });
  }
  if (args.foreground !== undefined && typeof args.foreground !== 'boolean') {
    return fail('CU_INVALID_ARGUMENT', { actionId, message: 'foreground 只能是布尔值(true 才允许全局事件);零投递。' });
  }
  if (args.snapshotId !== undefined && (typeof args.snapshotId !== 'string' || args.snapshotId.length === 0)) {
    return fail('CU_INVALID_ARGUMENT', { actionId, message: 'snapshotId 必须是非空字符串;零投递。' });
  }
  // C2:前台操控必须由用户在面板里按应用、限时授权。放在登记之前:拒绝零投递、不占 actionId,
  // 用户开启后用新 actionId 重试才能拿到新回执。开始执行前还会再查一次(见 foregroundConsentGate)。
  const refusedAtEnqueue = foregroundConsentGate(args, target, actionId);
  if (refusedAtEnqueue) return refusedAtEnqueue;
  // 阶段 A 的静态拒绝(§3.2 B-3 #1a):Windows 执行层不在位时,副作用工具在**登记之前**
  // 零投递地拒绝 —— 登记之后再拒会给模型一个"已登记但失败"的 actionId,重试还得换 id,
  // 而且降级链的结果依赖运行期(必须留在各 tool* body 内,见 #1b)。
  // 当前构建带着 cu_helper_windows.py ⇒ 生产里这条不触发;它是"执行层缺失时不许静默变成
  // 全局点击"的结构性保险,也是阶段 A 唯一残留的门。
  if (IS_WIN && SIDE_EFFECT_TOOLS.has(name) && !existsSync(HELPER)) {
    return fail('CU_INPUT_UNSUPPORTED', { actionId });
  }
  const paramsKey = canonicalParams(name, args);
  const existing = state.actions.get(actionId);
  if (existing) {
    if (existing.paramsKey !== paramsKey) return fail('CU_ACTION_CONFLICT', { actionId });
    if (existing.done) return existing.receipt;
    return existing.promise;
  }
  pruneActions();
  const waiting = [...state.actions.values()].filter((a) => !a.done).length;
  if (waiting >= MAX_WAITING) return fail('CU_BUSY', { actionId });

  const entry = { paramsKey, status: 'queued', at: Date.now(), done: false, receipt: null, promise: null };
  state.actions.set(actionId, entry);
  entry.promise = toolQueue
    .catch(() => { /* 前一个动作失败不断链 */ })
    .then(async () => {
      entry.status = 'running';
      let receipt;
      try {
        // 开始执行前复查前台授权:排队期间授权可能变了(关掉 / 到期 / 刚授权这个应用),以此刻为准。
        receipt = foregroundConsentGate(args, target, actionId)
          || await body({ target, foreground: args.foreground === true, actionId });
      } catch (error) {
        receipt = helperFailure(error, actionId);
      }
      entry.receipt = receipt;
      entry.status = actionStatusOf(receipt);
      entry.done = true;
      entry.at = Date.now();
      state.terminalOrder.push(actionId);
      pruneActions();
      return receipt;
    });
  toolQueue = entry.promise.catch(() => {});
  return entry.promise;
}

// ── 通用前置:坐标 + 快照 + 目标 ─────────────────────────────────────────
/** 坐标类动作的公共前置。返回 {lx, ly, window, mapping} 或 {receipt}。 */
async function prepareCoordAction(args, target, actionId, pairs) {
  for (const [name, value] of pairs) {
    const err = checkCoordinateArg(value, name);
    if (err) return { receipt: fail(err.code, { actionId, message: err.message }) };
  }
  const snap = resolveSnapshot(args.snapshotId);
  if (snap.earlyError) return { receipt: fail(snap.earlyError, { actionId }) };
  if (snap.mapping) {
    for (const [name, value] of pairs) {
      const err = checkCoordinateBounds(value, name.startsWith('x') ? snap.mapping.imgW : snap.mapping.imgH, name);
      if (err) return { receipt: fail(err.code, { actionId, message: err.message }) };
    }
  }
  const resolved = await resolveTarget(target);
  if (!resolved.ok) {
    return { receipt: fail(resolved.code, { actionId, extra: resolved.detail ? { detail: resolved.detail } : {} }) };
  }
  if (snap.deferredError) return { receipt: fail(snap.deferredError, { actionId }) };
  if (!snap.mapping) return { receipt: fail('CU_SCREENSHOT_REQUIRED', { actionId }) };
  return { snap: snap.mapping, window: resolved.window };
}

function targetDescriptor(window) {
  return { bundleId: window.bundleId, pid: window.pid, windowId: Number(window.id), title: window.title };
}

/** 显式前台动作前:目标必须就是当前前台应用,否则 CU_TARGET_CHANGED(未动用户前台)。 */
function focusMatches(window, frontmost) {
  return Boolean(frontmost) && frontmost.pid === window.pid;
}

// ── Windows 后台阶梯(§2.3;macOS 一律不走这里) ──────────────────────────
/**
 * UIA 不可达的**明确失败信号**才算降级依据(§2.1 阶梯 0 独有)。
 * 其余失败(超时/权限/参数)照原样冒泡 —— 降级链不许把"别的问题"吞成"消息投递试试"。
 */
function isUiaUnreachable(error) {
  const code = error instanceof HelperError ? error.payload?.code : null;
  return code === 'CU_UIA_BLOCKED' || code === 'CU_UIA_UNAVAILABLE' || code === 'CU_AX_UNSUPPORTED';
}

/** 回执里的 effect(§4.1 附加字段):helper 做了截图 diff 才有;observed 只允许 changed/unchanged。 */
function effectExtra(result) {
  const eff = result?.effect;
  if (!eff || typeof eff !== 'object') return {};
  return {
    effect: {
      observed: eff.observed === 'changed' ? 'changed' : 'unchanged',
      diffRatio: typeof eff.diffRatio === 'number' ? eff.diffRatio : 0,
    },
  };
}

/**
 * 消息投递的回执(§2.2 修订判据):截图 diff 是**弱证据** —— 目标被遮挡/最小化/在别的虚拟桌面时
 * 双向误判,所以 `unchanged` **不构成投递失败的证据**:一律回成功回执 + verification=unknown,
 * 只在文案里明说"未观察到变化 ≠ 失败"。
 */
function postMessageReceipt(actionId, descriptor, verb, result, extra = {}) {
  const eff = effectExtra(result);
  const note = eff.effect && eff.effect.observed === 'unchanged'
    ? '截图未观察到变化——目标窗口可能被遮挡、最小化或在别的虚拟桌面,无法据此判定投递失败'
    : '截图显示目标区域有变化(弱证据:只说明画面变了,不证明目标应用消费了这次输入)';
  return ok(actionId, 'post-message', descriptor, 'unknown',
    `${verb}(窗口消息直投);已投递,${note}。`,
    { ...extra, ...eff });
}

/**
 * 阶梯 0(UI Automation 元素级)→ 阶梯 1(消息投递)的两跳。
 * 只有**明确的 COM 失败信号**才降级(§2.1:阶梯 0 是唯一有硬失败信号的通道);
 * 别的失败(超时/权限/参数)照原样冒泡 —— 阶梯 1 永远不产生硬失败,它的结论只能是 unknown。
 */
async function winLadder({ actionId, descriptor, uiaArgs, postArgs, timeoutMs, input, uiaVerb, postVerb, extra = {} }) {
  try {
    const r = await runHelper(uiaArgs, { timeoutMs, ...(input === undefined ? {} : { input }) });
    const verified = r?.verified === true;
    return ok(actionId, 'uia', descriptor, verified ? 'verified' : 'unknown',
      `${uiaVerb}(UI Automation 元素级操作:不抢前台、不动光标);`
      + (verified ? '已读回校验。' : '未读回校验,效果未验证(verification=unknown)。'),
      { ...extra, ...effectExtra(r) });
  } catch (error) {
    if (!isUiaUnreachable(error)) throw error;
    const r = await runHelper(postArgs, { timeoutMs, ...(input === undefined ? {} : { input }) });
    return postMessageReceipt(actionId, descriptor, postVerb, r, extra);
  }
}

/**
 * 显式前台(阶梯 2)前的目标校验。macOS 保持严格(必须有 frontmost 且 pid 相符);
 * Windows 上 helper 可能**报不出前台窗口**(EnumWindows 权限、安全桌面、UWP 边界),
 * 拿不到时不阻塞用户已经显式同意的全局投递,拿得到就必须匹配 —— 否则就是"点错窗口"。
 */
function foregroundTargetOk(window, frontmost) {
  if (IS_WIN && !frontmost) return true;
  return focusMatches(window, frontmost);
}

/**
 * 全局投递回执里"前台核验"那一句 —— **按事实分叉,不许把没核验的事写成结论**:
 * 拿不到 frontmost 时(上面的放宽生效),回执必须明说"未能核验",而不是"目标窗口被切到前台"
 * 这种确定性措辞;拿得到时明说已核验(mac 走不到这里,mac 的前台判据严格且回执一字不改)。
 */
function foregroundFocusNote(frontmost) {
  return frontmost
    ? '已核验:目标就是当前前台窗口'
    : '未能核验目标是否为当前前台(全局投递已按你的显式同意执行)';
}

// ── Windows 工具实现(§2.3 的降级链;macOS 走各自的老实现,互不影响) ──────
function hwndArgs(window) {
  return ['--hwnd', String(window.id)];
}

async function winClick(name, args, ctx) {
  const kinds = { left_click: { clicks: 1, button: 'left' }, double_click: { clicks: 2, button: 'left' }, right_click: { clicks: 1, button: 'right' } };
  const { clicks, button } = kinds[name];
  const prep = await prepareCoordAction(args, ctx.target, ctx.actionId, [['x', args.x], ['y', args.y]]);
  if (prep.receipt) return prep.receipt;
  const { snap, window } = prep;
  const [lx, ly] = mapPoint(snap, args.x, args.y);
  const descriptor = targetDescriptor(window);
  const point = { point: [lx, ly] };
  if (ctx.foreground) {
    const listing = await listWindows();
    if (!foregroundTargetOk(window, listing.frontmost)) {
      return fail('CU_TARGET_CHANGED', { actionId: ctx.actionId, extra: { target: descriptor } });
    }
    await runHelper(['click', '--method', 'global', ...hwndArgs(window), '--x', String(lx), '--y', String(ly),
      '--button', button, '--clicks', String(clicks)], { timeoutMs: helperTimeoutMs('click') });
    return ok(ctx.actionId, 'foreground', descriptor, 'dispatched',
      `已用全局投递(SendInput,你已显式同意)把真实光标移到 (${lx},${ly}) 并投递${labelOf(name)};`
      + `${foregroundFocusNote(listing.frontmost)};效果需重新截图确认。`, point);
  }
  const tail = [...hwndArgs(window), '--x', String(lx), '--y', String(ly), '--button', button, '--clicks', String(clicks)];
  return winLadder({
    actionId: ctx.actionId, descriptor, timeoutMs: helperTimeoutMs('click'), extra: point,
    uiaArgs: ['click', '--method', 'uia', ...tail],
    postArgs: ['click', '--method', 'post', ...tail],
    uiaVerb: `已在 (${lx},${ly}) 触发 ${window.title || window.bundleId} 的${labelOf(name)}`,
    postVerb: `已向 ${window.title || window.bundleId}(pid ${window.pid})直投${labelOf(name)},坐标 (${lx},${ly})`,
  });
}

async function winDrag(args, ctx) {
  const pairs = [['x1', args.x1], ['y1', args.y1], ['x2', args.x2], ['y2', args.y2]];
  for (const [name, value] of pairs) {
    if (value === undefined) {
      return fail('CU_INVALID_ARGUMENT', { actionId: ctx.actionId, message: `drag 需要完整的 ${pairs.map(([n]) => n).join('/')};零投递。` });
    }
  }
  const prep = await prepareCoordAction(args, ctx.target, ctx.actionId, pairs);
  if (prep.receipt) return prep.receipt;
  const { snap, window } = prep;
  const [lx1, ly1] = mapPoint(snap, args.x1, args.y1);
  const [lx2, ly2] = mapPoint(snap, args.x2, args.y2);
  const descriptor = targetDescriptor(window);
  const extra = { from: [lx1, ly1], to: [lx2, ly2] };
  if (ctx.foreground) {
    const listing = await listWindows();
    if (!foregroundTargetOk(window, listing.frontmost)) {
      return fail('CU_TARGET_CHANGED', { actionId: ctx.actionId, extra: { target: descriptor } });
    }
    await runHelper(['drag', '--method', 'global', ...hwndArgs(window), '--x1', String(lx1), '--y1', String(ly1),
      '--x2', String(lx2), '--y2', String(ly2)], { timeoutMs: helperTimeoutMs('drag', 10_000) });
    return ok(ctx.actionId, 'foreground', descriptor, 'dispatched',
      `已用全局投递(SendInput,你已显式同意)把真实光标从 (${lx1},${ly1}) 拖到 (${lx2},${ly2});`
      + `${foregroundFocusNote(listing.frontmost)};效果需重新观察。`, extra);
  }
  const tail = [...hwndArgs(window), '--x1', String(lx1), '--y1', String(ly1), '--x2', String(lx2), '--y2', String(ly2)];
  return winLadder({
    actionId: ctx.actionId, descriptor, timeoutMs: helperTimeoutMs('drag', 10_000), extra,
    uiaArgs: ['drag', '--method', 'uia', ...tail],
    postArgs: ['drag', '--method', 'post', ...tail],
    uiaVerb: `已向 ${window.title || window.bundleId} 发起拖拽 (${lx1},${ly1})→(${lx2},${ly2})`,
    postVerb: `已向 ${window.title || window.bundleId}(pid ${window.pid})直投拖拽 (${lx1},${ly1})→(${lx2},${ly2})`,
  });
}

async function winScroll(args, ctx) {
  const direction = args.direction === undefined ? 'down' : args.direction;
  if (direction !== 'up' && direction !== 'down') {
    return fail('CU_INVALID_ARGUMENT', { actionId: ctx.actionId, message: 'direction 只能是 up/down;零投递。' });
  }
  const amount = args.amount === undefined ? 3 : args.amount;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) {
    return fail('CU_INVALID_ARGUMENT', { actionId: ctx.actionId, message: 'amount 必须是正整数(默认 3);零投递。' });
  }
  const prep = await prepareCoordAction(args, ctx.target, ctx.actionId, [['x', args.x], ['y', args.y]]);
  if (prep.receipt) return prep.receipt;
  const { snap, window } = prep;
  const [lx, ly] = mapPoint(snap, args.x, args.y);
  const descriptor = targetDescriptor(window);
  const extra = { point: [lx, ly], direction, amount };
  if (ctx.foreground) {
    const listing = await listWindows();
    if (!foregroundTargetOk(window, listing.frontmost)) {
      return fail('CU_TARGET_CHANGED', { actionId: ctx.actionId, extra: { target: descriptor } });
    }
    await runHelper(['scroll', '--method', 'global', ...hwndArgs(window), '--x', String(lx), '--y', String(ly),
      '--direction', direction, '--amount', String(amount)], { timeoutMs: helperTimeoutMs('scroll') });
    return ok(ctx.actionId, 'foreground', descriptor, 'dispatched',
      `已用全局投递(SendInput,你已显式同意)在 (${lx},${ly}) ${direction === 'up' ? '上' : '下'}滚 ${amount} 行;`
      + `${foregroundFocusNote(listing.frontmost)}。`, extra);
  }
  const tail = [...hwndArgs(window), '--x', String(lx), '--y', String(ly), '--direction', direction, '--amount', String(amount)];
  return winLadder({
    actionId: ctx.actionId, descriptor, timeoutMs: helperTimeoutMs('scroll'), extra,
    uiaArgs: ['scroll', '--method', 'uia', ...tail],
    postArgs: ['scroll', '--method', 'post', ...tail],
    uiaVerb: `已用 ScrollPattern 在 (${lx},${ly}) ${direction === 'up' ? '上' : '下'}滚 ${amount} 行(不需要光标与焦点)`,
    postVerb: `已向 ${window.title || window.bundleId}(pid ${window.pid})直投滚轮(${direction} ${amount} 行)`,
  });
}

async function winType(args, ctx) {
  const text = args.text;
  if (typeof text !== 'string') {
    return fail('CU_INVALID_ARGUMENT', { actionId: ctx.actionId, message: 'text 必须是字符串;零投递。' });
  }
  if (codePointLength(text) > TEXT_MAX_CODE_POINTS) {
    return fail('CU_INVALID_ARGUMENT', {
      actionId: ctx.actionId,
      message: `text 超过 ${TEXT_MAX_CODE_POINTS} 个 Unicode 码点(按码点计,不按 UTF-16 单元);零投递。`,
    });
  }
  const resolved = await resolveTarget(ctx.target);
  if (!resolved.ok) return fail(resolved.code, { actionId: ctx.actionId, extra: resolved.detail ? { detail: resolved.detail } : {} });
  const window = resolved.window;
  const descriptor = targetDescriptor(window);
  const chars = codePointLength(text);
  if (ctx.foreground) {
    const listing = await listWindows();
    if (!foregroundTargetOk(window, listing.frontmost)) {
      return fail('CU_TARGET_CHANGED', { actionId: ctx.actionId, extra: { target: descriptor } });
    }
    if (text === '') return ok(ctx.actionId, 'foreground', descriptor, 'not-applicable', '空串:零动作(未向目标输入任何内容)。', { chars: 0 });
    const r = await runHelper(['type', '--method', 'global', ...hwndArgs(window),
      ...(chars > 40 ? ['--fast'] : []), '--stdin-json'],
    { timeoutMs: helperTimeoutMs('type', chars), input: { text } });
    const verified = r?.verified === true;
    return ok(ctx.actionId, 'foreground', descriptor, verified ? 'verified' : 'unknown',
      `已用全局投递(SendInput,你已显式同意)向目标窗口 ${window.title || window.bundleId} 输入 ${chars} 个字符;`
      + `${foregroundFocusNote(listing.frontmost)};`
      + (verified ? '读回包含原文。' : 'Windows 上读不回目标文本,verification=unknown(不声称输入成功)。'),
      { chars });
  }
  if (text === '') return ok(ctx.actionId, 'background', descriptor, 'not-applicable', '空串:零动作(未向目标写入任何内容)。', { chars: 0 });
  return winLadder({
    actionId: ctx.actionId, descriptor, timeoutMs: helperTimeoutMs('type', chars), input: { text }, extra: { chars },
    uiaArgs: ['type', '--method', 'uia', ...hwndArgs(window), '--stdin-json'],
    postArgs: ['type', '--method', 'post', ...hwndArgs(window), '--stdin-json'],
    uiaVerb: `已用 ValuePattern 把 ${chars} 个码点直接写入 ${window.title || window.bundleId} 的控件值(不经键盘、不经焦点)`,
    postVerb: `已向 ${window.title || window.bundleId}(pid ${window.pid})逐字符投递 ${chars} 个码点(WM_CHAR)`,
  });
}

async function winKey(args, ctx) {
  const spec = parseKeySpec(args.keys, 'win32');
  if (!spec.ok) {
    return fail('CU_UNSUPPORTED_KEY', {
      actionId: ctx.actionId,
      message: `"${String(args.keys).slice(0, 40)}" 不是 Windows 上支持的键或键组合(支持字母/数字、return/enter、escape/esc、tab、space、backspace/delete、方向键与 ctrl/shift/alt 组合;**cmd 是 macOS 专用修饰符,在 Windows 上整串拒绝**);整串在投递前拒绝,没有部分按键。`,
    });
  }
  const resolved = await resolveTarget(ctx.target);
  if (!resolved.ok) return fail(resolved.code, { actionId: ctx.actionId, extra: resolved.detail ? { detail: resolved.detail } : {} });
  const window = resolved.window;
  const descriptor = targetDescriptor(window);
  const extra = { keys: args.keys, vk: spec.vk, mods: spec.mods };
  if (ctx.foreground) {
    const listing = await listWindows();
    if (!foregroundTargetOk(window, listing.frontmost)) {
      return fail('CU_TARGET_CHANGED', { actionId: ctx.actionId, extra: { target: descriptor } });
    }
    await runHelper(['key', '--method', 'global', ...hwndArgs(window), '--keys', args.keys], { timeoutMs: helperTimeoutMs('key') });
    return ok(ctx.actionId, 'foreground', descriptor, 'dispatched',
      `已用全局投递(SendInput,你已显式同意)向目标窗口 ${window.title || window.bundleId} 投递按键 ${args.keys};`
      + `${foregroundFocusNote(listing.frontmost)}。`, extra);
  }
  // 阶梯 0 对组合键无解(UIA 没有"投递按键"的 pattern)⇒ 后台按键直接走消息投递,失败就是失败。
  const r = await runHelper(['key', '--method', 'post', ...hwndArgs(window), '--keys', args.keys],
    { timeoutMs: helperTimeoutMs('key') });
  return ok(ctx.actionId, 'post-message', descriptor, 'unknown',
    `已向 ${window.title || window.bundleId}(pid ${window.pid})直投按键 ${args.keys}(窗口消息);`
    + 'Windows 上后台按键读不回目标文本,verification=unknown(不声称按下了)。',
    { ...extra, ...effectExtra(r) });
}

// ── 工具实现 ────────────────────────────────────────────────────────────
async function toolScreenshot(args) {
  const maxWidth = args.max_width === undefined ? 1600 : args.max_width;
  if (typeof maxWidth !== 'number' || !Number.isInteger(maxWidth) || maxWidth < 0) {
    return fail('CU_INVALID_ARGUMENT', { message: 'max_width 必须是非负整数(0 = 原始分辨率);未截图。' });
  }
  if (args.target !== undefined) {
    return fail('CU_BACKGROUND_UNSUPPORTED', {
      message: '按应用/窗口截图尚未验证(capabilities.screenshotTarget=unverified):本次不返回任何像素,也不拿前台其他应用顶替。',
    });
  }
  if (!screenScopeGranted(readGrants())) {
    return fail('CU_SCREEN_SCOPE_REQUIRED', {
      message: '主屏截图需要用户独立勾选「允许主屏全部可见内容」;本次不返回任何像素(按应用授权不隐含全屏授权)。',
    });
  }
  state.seq += 1;
  const snapshotId = nextSnapshotId();
  mkdirSync(SHOT_DIR, { recursive: true });
  const base = join(SHOT_DIR, `${SHOT_PREFIX}${INSTANCE_SHORT}-${state.seq}`);
  const r = await runHelper(['screenshot', '--out', `${base}.png`, '--format', 'jpeg', '--max-width', String(maxWidth)],
    { timeoutMs: helperTimeoutMs('screenshot', 10_000) });
  const file = r.path || `${base}.jpg`;
  if (!r.pixel || !r.pixel.w) throw new Error('截图缺少尺寸信息');
  const logicalW = r.logical?.w || Math.round(r.pixel.w / (r.scale || 2));
  const logicalH = r.logical?.h || Math.round(r.pixel.h / (r.scale || 2));
  const snap = {
    imgW: r.pixel.w, imgH: r.pixel.h, logicalW, logicalH,
    bounds: r.bounds || { x: 0, y: 0, w: logicalW, h: logicalH },
    displayId: r.displayId ?? null, file, at: Date.now(),
  };
  state.snapshots.set(snapshotId, snap);
  state.lastSnapshotId = snapshotId;
  pruneShots();
  const mime = String(r.mime || '').startsWith('image/jpeg') ? 'image/jpeg' : 'image/png';
  const b64 = readFileSync(file).toString('base64');
  const receipt = ok(args.actionId ?? null, 'capture', { kind: 'display', displayId: snap.displayId }, 'not-applicable',
    `主屏截图 ${r.pixel.w}x${r.pixel.h} 像素;屏幕逻辑尺寸 ${logicalW}x${logicalH};snapshotId=${snapshotId}。`
    + '后续坐标工具用这张图的像素坐标(左上角 (0,0)),服务端自动折算。',
    {
      snapshotId, imgW: r.pixel.w, imgH: r.pixel.h, logicalBounds: snap.bounds,
      displayId: snap.displayId, createdAt: new Date(snap.at).toISOString(),
      image: { data: b64, mimeType: mime },
    });
  return receipt;
}

/**
 * 保留策略(纯函数,便于单测):按 mtime 新→旧排序,返回应删除的文件名。
 * 只处理本实例前缀的文件 —— 别的实例的文件不参与按数量淘汰(只按 STALE_SHOT_MS 过期清)。
 */
export function shotsToPrune(entries, keep = MAX_SHOT_FILES) {
  return [...entries].sort((a, b) => b.at - a.at).slice(keep).map((e) => e.f);
}

/**
 * 每实例最多留 5 个已完成图片文件;只清自己的、只清已释放的(读进内存后不再引用)。
 * 顺带清别的实例超过 STALE_SHOT_MS 的遗留文件:实例退出后没有别人会清它的文件,
 * 只清自己前缀会让 shots/ 随会话数无界增长;按 mtime 判,新鲜的(可能在途)一个不动。
 */
function pruneShots() {
  try {
    const now = Date.now();
    const mine = [];
    for (const f of readdirSync(SHOT_DIR)) {
      if (!f.startsWith(SHOT_PREFIX) || !/\.(png|jpe?g)$/i.test(f)) continue;
      let at;
      try { at = statSync(join(SHOT_DIR, f)).mtimeMs; } catch { continue; } // 已被并发清理
      if (f.startsWith(`${SHOT_PREFIX}${INSTANCE_SHORT}-`)) mine.push({ f, at });
      else if (now - at > STALE_SHOT_MS) {
        try { unlinkSync(join(SHOT_DIR, f)); } catch { /* 已被并发清理 */ }
      }
    }
    for (const name of shotsToPrune(mine)) {
      try { unlinkSync(join(SHOT_DIR, name)); } catch { /* 已被并发清理 */ }
    }
  } catch { /* 目录不存在等:不因清理失败影响本次截图 */ }
}

async function toolWindowList() {
  const grants = effectiveGrants(readGrants());
  let listing;
  try {
    listing = await listWindows();
  } catch (error) {
    return { receipt: fail('CU_TARGET_LOOKUP_FAILED', { message: `窗口查询失败:${String(error.message).slice(0, 200)}` }) };
  }
  const allowedList = effectiveAppEntries(grants).map(([id]) => id);
  const allowed = new Set(allowedList.map((id) => normalizeAppId(id)));
  const windows = listing.windows.filter((w) => allowed.has(normalizeAppId(w.bundleId)));
  const front = listing.frontmost;
  const frontAllowed = Boolean(front) && allowed.has(normalizeAppId(front.bundleId));
  const frontText = front
    ? (frontAllowed ? `前台应用: ${front.name} (pid ${front.pid});` : '前台应用: (未授权应用,不显示);')
    : '前台应用: (未知);';
  const lines = windows.map((w) => `#${w.id} pid=${w.pid} [${w.bundleId}] ${String(w.title || '').slice(0, 120)} `
    + `(${w.bounds.x},${w.bounds.y} ${w.bounds.w}x${w.bounds.h})`);
  const coordNote = IS_WIN ? '物理像素,与截图像素同一坐标系' : '逻辑坐标';
  const text = `${frontText}\n窗口 ${windows.length} 个(仅已授权应用,${coordNote}):\n${lines.join('\n')}`;
  return {
    receipt: {
      isError: false,
      content: [{ type: 'text', text }],
      structuredContent: {
        ok: true, actionId: null, method: 'passive', target: null, verification: 'not-applicable',
        // 模型读的是结构面:未授权前台应用在这里同样不给 pid/name/bundleId(与文本面口径一致,合同 L69)
        state: 'not-applicable', windows, frontmost: frontAllowed ? front : null,
        authorizedApps: allowedList,
      },
    },
  };
}

async function toolCursor() {
  const grants = effectiveGrants(readGrants());
  const allow = effectiveAppEntries(grants).map(([id]) => id);
  let r;
  try {
    r = await runHelper(['cursor', '--allow-bundle-ids', allow.join(',')], { timeoutMs: 15_000 });
  } catch (error) {
    return { receipt: fail('CU_TARGET_LOOKUP_FAILED', { message: `光标查询失败:${String(error.message).slice(0, 200)}` }) };
  }
  const point = r.point || [0, 0];
  const fullScreen = screenScopeGranted(grants);
  if (!fullScreen && !r.local) {
    return {
      receipt: fail('CU_SCREEN_SCOPE_REQUIRED', {
        message: '光标不在任何已授权目标窗口内,且用户未勾选「允许主屏全部可见内容」:不返回屏幕坐标。',
      }),
    };
  }
  const text = r.local
    ? `光标在已授权目标内:${r.local.bundleId} #${r.local.windowId} 局部坐标 (${r.local.x},${r.local.y})。`
    : `光标屏幕逻辑坐标 (${point[0]},${point[1]})。`;
  return {
    receipt: {
      isError: false,
      content: [{ type: 'text', text }],
      structuredContent: {
        ok: true, actionId: null, method: 'passive', target: null, verification: 'not-applicable',
        // 未授权全屏时结构面同样只留局部坐标:全局坐标能反推窗口在屏幕上的位置(合同 L69)
        state: 'not-applicable', point: fullScreen ? point : null, local: r.local || null,
      },
    },
  };
}

async function toolDoctor() {
  let payload;
  try {
    payload = await runHelper(['doctor'], { timeoutMs: helperTimeoutMs('doctor') });
  } catch (error) {
    return { receipt: fail('CU_RUNTIME_UNAVAILABLE', { message: `自检失败:${String(error.message).slice(0, 200)}` }) };
  }
  const grants = effectiveGrants(readGrants());
  // 口径与 GUI 侧 routes/computer-use.js 的 permissionStatus 一致:Windows 的"辅助功能"恒
  // not-applicable(没有 TCC 模型),不许因为"不是 ok"就报成 unverified —— 那会让面板与模型侧
  // 对同一台机器给出两个结论。not-applicable 只出现在 checks/permissions,不进 capabilities。
  const perm = (value) => (value === 'ok' ? 'available'
    : (value === 'denied' ? 'unavailable' : (value === 'not-applicable' ? 'not-applicable' : 'unverified')));
  const checks = {
    screenRead: { status: perm(payload.screen_recording), detail: payload.screen_recording_detail || null },
    accessibility: { status: perm(payload.accessibility), detail: payload.accessibility_detail || null },
    runtime: { status: 'available' },
    captureTest: { status: payload.capture_test || 'unknown', detail: payload.capture_test_detail || null },
  };
  const apps = effectiveAppEntries(grants).map(([bundleId, entry]) => ({
    bundleId, name: entry.name || bundleId, granted: true, grantedAt: entry.grantedAt || null,
  }));
  const text = [
    `屏幕读取: ${checks.screenRead.status}${checks.screenRead.detail ? ` (${checks.screenRead.detail})` : ''}`,
    `辅助功能: ${checks.accessibility.status}${checks.accessibility.detail ? ` (${checks.accessibility.detail})` : ''}`,
    `运行时: ${checks.runtime.status}`,
    `已授权应用: ${apps.length ? apps.map((a) => `${a.name}(${a.bundleId})`).join(', ') : '(无)'}`,
  ].join('\n');
  return {
    receipt: {
      isError: false,
      content: [{ type: 'text', text }],
      structuredContent: {
        ok: true, actionId: null, method: 'passive', target: null, verification: 'not-applicable',
        state: 'not-applicable', checks,
        permissions: { screen: checks.screenRead, accessibility: checks.accessibility, apps },
        screenScope: screenScopeGranted(grants),
      },
    },
  };
}

async function toolActionStatus(args) {
  const actionId = args.actionId;
  if (typeof actionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(actionId)) {
    return { receipt: fail('CU_INVALID_ARGUMENT', { message: 'actionId 必须是 1–64 位字母/数字/_/-。' }) };
  }
  if (args.instanceId !== undefined && args.instanceId !== INSTANCE_ID) {
    return { receipt: fail('CU_INSTANCE_CHANGED', { actionId }) };
  }
  pruneActions();
  const entry = state.actions.get(actionId);
  if (!entry) {
    const code = state.expired.has(actionId) ? 'CU_ACTION_EXPIRED' : 'CU_ACTION_NOT_FOUND';
    return { receipt: fail(code, { actionId }) };
  }
  const status = entry.done ? entry.status : entry.status;
  return {
    receipt: {
      isError: false,
      content: [{ type: 'text', text: `action ${actionId}: ${status}${entry.done ? ' (终态)' : ' (进行中)'}。` }],
      structuredContent: {
        ok: true, actionId, status, method: 'query', target: null, verification: 'not-applicable',
        state: status, receipt: entry.done ? entry.receipt?.structuredContent || null : null,
      },
    },
  };
}

async function toolClick(name, args, ctx) {
  if (IS_WIN) return winClick(name, args, ctx);
  const kinds = { left_click: { clicks: 1, button: 'left' }, double_click: { clicks: 2, button: 'left' }, right_click: { clicks: 1, button: 'right' } };
  const { clicks, button } = kinds[name];
  const prep = await prepareCoordAction(args, ctx.target, ctx.actionId, [['x', args.x], ['y', args.y]]);
  if (prep.receipt) return prep.receipt;
  const { snap, window } = prep;
  const [lx, ly] = mapPoint(snap, args.x, args.y);
  const descriptor = targetDescriptor(window);
  if (ctx.foreground) {
    const listing = await listWindows();
    if (!focusMatches(window, listing.frontmost)) {
      return fail('CU_TARGET_CHANGED', { actionId: ctx.actionId, extra: { target: descriptor } });
    }
    await runHelper(['click', '--x', String(lx), '--y', String(ly), '--button', button, '--clicks', String(clicks)],
      { timeoutMs: helperTimeoutMs('click') });
    return ok(ctx.actionId, 'foreground', descriptor, 'dispatched',
      `已在全局坐标 (${lx},${ly}) 投递${labelOf(name)};全局事件已影响用户前台,效果需重新截图确认。`, { point: [lx, ly] });
  }
  const inside = lx >= window.bounds.x && lx < window.bounds.x + window.bounds.w
    && ly >= window.bounds.y && ly < window.bounds.y + window.bounds.h;
  await runHelper(['click', '--x', String(lx), '--y', String(ly), '--button', button, '--clicks', String(clicks),
    '--background-pid', String(window.pid)], { timeoutMs: helperTimeoutMs('click') });
  return ok(ctx.actionId, 'background', descriptor, 'dispatched',
    `已后台投递${labelOf(name)}给 ${window.title || window.bundleId}(pid ${window.pid},全局坐标 (${lx},${ly}))`
    + `${inside ? '' : ',注意该点落在目标窗口 bounds 之外'};未影响用户前台,效果需重新截图确认。`,
    { point: [lx, ly] });
}

function labelOf(name) {
  return { left_click: '单击', double_click: '双击', right_click: '右键单击' }[name] || name;
}

async function toolDrag(args, ctx) {
  if (IS_WIN) return winDrag(args, ctx);
  const pairs = [['x1', args.x1], ['y1', args.y1], ['x2', args.x2], ['y2', args.y2]];
  for (const [name, value] of pairs) {
    if (value === undefined) {
      return fail('CU_INVALID_ARGUMENT', { actionId: ctx.actionId, message: `drag 需要完整的 ${pairs.map(([n]) => n).join('/')};零投递。` });
    }
  }
  const prep = await prepareCoordAction(args, ctx.target, ctx.actionId, pairs);
  if (prep.receipt) return prep.receipt;
  const { snap, window } = prep;
  const [lx1, ly1] = mapPoint(snap, args.x1, args.y1);
  const [lx2, ly2] = mapPoint(snap, args.x2, args.y2);
  const descriptor = targetDescriptor(window);
  if (ctx.foreground) {
    const listing = await listWindows();
    if (!focusMatches(window, listing.frontmost)) {
      return fail('CU_TARGET_CHANGED', { actionId: ctx.actionId, extra: { target: descriptor } });
    }
    await runHelper(['drag', '--x1', String(lx1), '--y1', String(ly1), '--x2', String(lx2), '--y2', String(ly2)],
      { timeoutMs: helperTimeoutMs('drag', 10_000) });
    return ok(ctx.actionId, 'foreground', descriptor, 'dispatched',
      `已在全局坐标 (${lx1},${ly1})→(${lx2},${ly2}) 投递拖拽;全局事件已影响用户前台,效果需重新观察。`,
      { from: [lx1, ly1], to: [lx2, ly2] });
  }
  await runHelper(['drag', '--x1', String(lx1), '--y1', String(ly1), '--x2', String(lx2), '--y2', String(ly2),
    '--background-pid', String(window.pid)], { timeoutMs: helperTimeoutMs('drag', 10_000) });
  return ok(ctx.actionId, 'background', descriptor, 'dispatched',
    `已后台投递拖拽给 ${window.title || window.bundleId}(pid ${window.pid});未影响用户前台,效果需重新观察。`,
    { from: [lx1, ly1], to: [lx2, ly2] });
}

async function toolScroll(args, ctx) {
  if (IS_WIN) return winScroll(args, ctx);
  const direction = args.direction === undefined ? 'down' : args.direction;
  if (direction !== 'up' && direction !== 'down') {
    return fail('CU_INVALID_ARGUMENT', { actionId: ctx.actionId, message: 'direction 只能是 up/down;零投递。' });
  }
  const amount = args.amount === undefined ? 3 : args.amount;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) {
    return fail('CU_INVALID_ARGUMENT', { actionId: ctx.actionId, message: 'amount 必须是正整数(默认 3);零投递。' });
  }
  const prep = await prepareCoordAction(args, ctx.target, ctx.actionId, [['x', args.x], ['y', args.y]]);
  if (prep.receipt) return prep.receipt;
  const { snap, window } = prep;
  const [lx, ly] = mapPoint(snap, args.x, args.y);
  const descriptor = targetDescriptor(window);
  if (ctx.foreground) {
    const listing = await listWindows();
    if (!focusMatches(window, listing.frontmost)) {
      return fail('CU_TARGET_CHANGED', { actionId: ctx.actionId, extra: { target: descriptor } });
    }
    await runHelper(['scroll', '--x', String(lx), '--y', String(ly), '--direction', direction, '--amount', String(amount)],
      { timeoutMs: helperTimeoutMs('scroll') });
    return ok(ctx.actionId, 'foreground', descriptor, 'dispatched',
      `已在全局坐标 (${lx},${ly}) ${direction === 'up' ? '上' : '下'}滚 ${amount} 行;全局事件已影响用户前台。`, { point: [lx, ly] });
  }
  await runHelper(['scroll', '--x', String(lx), '--y', String(ly), '--direction', direction, '--amount', String(amount),
    '--background-pid', String(window.pid)], { timeoutMs: helperTimeoutMs('scroll') });
  return ok(ctx.actionId, 'background', descriptor, 'dispatched',
    `已后台投递滚轮(${direction} ${amount} 行)给 ${window.title || window.bundleId}(pid ${window.pid});未影响用户前台。`,
    { point: [lx, ly], direction, amount });
}

async function toolType(args, ctx) {
  if (IS_WIN) return winType(args, ctx);
  const text = args.text;
  if (typeof text !== 'string') {
    return fail('CU_INVALID_ARGUMENT', { actionId: ctx.actionId, message: 'text 必须是字符串;零投递。' });
  }
  if (codePointLength(text) > TEXT_MAX_CODE_POINTS) {
    return fail('CU_INVALID_ARGUMENT', {
      actionId: ctx.actionId,
      message: `text 超过 ${TEXT_MAX_CODE_POINTS} 个 Unicode 码点(按码点计,不按 UTF-16 单元);零投递。`,
    });
  }
  const resolved = await resolveTarget(ctx.target);
  if (!resolved.ok) return fail(resolved.code, { actionId: ctx.actionId, extra: resolved.detail ? { detail: resolved.detail } : {} });
  const window = resolved.window;
  const descriptor = targetDescriptor(window);
  if (ctx.foreground) {
    const listing = await listWindows();
    if (!focusMatches(window, listing.frontmost)) {
      return fail('CU_TARGET_CHANGED', { actionId: ctx.actionId, extra: { target: descriptor } });
    }
    if (text === '') {
      return ok(ctx.actionId, 'foreground', descriptor, 'not-applicable', '空串:零动作(未向目标输入任何内容)。', { chars: 0 });
    }
    await runHelper(['type', '--stdin-json', ...(codePointLength(text) > 40 ? ['--fast'] : [])],
      { timeoutMs: helperTimeoutMs('type', codePointLength(text)), input: { text } });
    const after = await readState(window);
    const verified = after.readable && after.text.includes(text);
    return ok(ctx.actionId, 'foreground', descriptor, verified ? 'verified' : 'unknown',
      `已向当前前台目标 ${window.title || window.bundleId} 输入 ${codePointLength(text)} 个字符`
      + `${verified ? '(读回包含原文)' : '(读回无法确认,效果未验证)'}。`, { chars: codePointLength(text) });
  }
  if (text === '') {
    return ok(ctx.actionId, 'background', descriptor, 'not-applicable', '空串:零动作(未向目标写入任何内容)。', { chars: 0 });
  }
  try {
    const r = await runHelper(['ax-type', '--pid', String(window.pid), '--window-id', String(window.id), '--stdin-json'],
      { timeoutMs: helperTimeoutMs('type', codePointLength(text)), input: { title: String(window.title || ''), text } });
    const before = r.before || {};
    const after = r.after || {};
    const verified = Boolean(after.readable) && after.text === r.expected;
    return ok(ctx.actionId, 'background', descriptor, verified ? 'verified' : 'unknown',
      `已向目标 ${window.title || window.bundleId} 写入 ${codePointLength(text)} 个码点`
      + `(方式 ${r.method})${verified ? ',读回与原文逐字符一致' : ',读回与预期不一致或不可读,效果未验证'}。`,
      { chars: codePointLength(text), via: r.method, readback: after.readable ? { length: codePointLength(after.text || '') } : null,
        before: before.readable ? { length: codePointLength(before.text || '') } : null });
  } catch (error) {
    if (error instanceof HelperError && (error.payload?.code === 'UNREADABLE' || error.payload?.reason === 'permission')) {
      // 读不回文本的目标:仍投递事件,但只报 unknown(不声称输入成功)
      try {
        await runHelper(['ax-key', '--pid', String(window.pid), '--window-id', String(window.id), '--stdin-json'],
          { timeoutMs: helperTimeoutMs('type', codePointLength(text)), input: { title: String(window.title || ''), unicode: text } });
      } catch (fallbackError) {
        // 回退投递失败/超时时不能再报"投递 N 个码点"。逐字符投递可能中途断开,进了目标几个字无从得知,
        // 所以 state=unknown(合同:超时/断连已投递者 unknown,不能报 cancelled);code 沿用 helperFailure 的分派
        const failed = helperFailure(fallbackError, ctx.actionId);
        return fail(failed.structuredContent.code, {
          actionId: ctx.actionId,
          state: 'unknown',
          message: `目标文本不可读回,回退投递没有完成(${failed.content[0].text});`
            + '中途断开时可能有部分字符进入目标,效果未知,不自动重试。',
        });
      }
      return ok(ctx.actionId, 'background', descriptor, 'unknown',
        `目标文本不可读回:已向 ${window.title || window.bundleId} 投递 ${codePointLength(text)} 个码点,但无法验证效果(不声称输入成功)。`,
        { chars: codePointLength(text), via: 'events', readback: null });
    }
    return helperFailure(error, ctx.actionId);
  }
}

async function readState(window) {
  try {
    const r = await runHelper(['ax-state', '--pid', String(window.pid), '--window-id', String(window.id), '--stdin-json'],
      { timeoutMs: 15_000, input: { title: String(window.title || '') } });
    return r.state || { readable: false };
  } catch {
    return { readable: false };
  }
}

async function toolKey(args, ctx) {
  if (IS_WIN) return winKey(args, ctx);
  const spec = parseKeySpec(args.keys);
  if (!spec.ok) {
    return fail('CU_UNSUPPORTED_KEY', {
      actionId: ctx.actionId,
      message: `"${String(args.keys).slice(0, 40)}" 不是支持的键或键组合(支持字母/数字、return/enter、escape/esc、tab、space、backspace/delete、方向键与 cmd/option/ctrl/shift 组合);整串在投递前拒绝,没有部分按键。`,
    });
  }
  const resolved = await resolveTarget(ctx.target);
  if (!resolved.ok) return fail(resolved.code, { actionId: ctx.actionId, extra: resolved.detail ? { detail: resolved.detail } : {} });
  const window = resolved.window;
  const descriptor = targetDescriptor(window);
  if (ctx.foreground) {
    const listing = await listWindows();
    if (!focusMatches(window, listing.frontmost)) {
      return fail('CU_TARGET_CHANGED', { actionId: ctx.actionId, extra: { target: descriptor } });
    }
    await runHelper(['key', '--keys', args.keys], { timeoutMs: helperTimeoutMs('key') });
    return ok(ctx.actionId, 'foreground', descriptor, 'dispatched',
      `已向当前前台目标 ${window.title || window.bundleId} 投递按键 ${args.keys};全局事件已影响用户前台。`, { keys: args.keys });
  }
  const r = await runHelper(['ax-key', '--pid', String(window.pid), '--window-id', String(window.id),
    '--keycode', String(spec.keycode), '--flags', String(spec.flags), '--stdin-json'],
  { timeoutMs: helperTimeoutMs('key'),
    input: { title: String(window.title || ''), ...(spec.unicode === null ? {} : { unicode: spec.unicode }) } });
  const before = r.before || { readable: false };
  const after = r.after || { readable: false };
  const expectation = expectedAfter(before, spec);
  let verification = 'unknown';
  let note;
  if (!after.readable) {
    note = '目标文本不可读回,无法验证按键效果';
  } else if (!expectation) {
    const changed = !sameState(before, after);
    verification = changed ? 'dispatched' : 'unknown';
    note = changed ? '目标状态有变化,但该组合键的效果无法从文本/选择状态判定' : '目标文本/选择状态没有变化,效果未确认';
  } else if (after.text === expectation.text && after.selStart === expectation.selStart && after.selEnd === expectation.selEnd) {
    verification = 'verified';
    note = '目标光标/选择/文本状态与预期一致';
  } else {
    note = '目标状态与预期不一致,效果未确认';
  }
  // 有确定 AX 等价物的组合(cmd+a=全选)在后台目标上由 helper 补一步实现;回执要说清走的是哪条路
  const viaAx = r.ax_equivalent ? `(该组合的菜单快捷键对后台目标无效,已用 AX 等价方式完成:${r.ax_equivalent})` : '';
  return ok(ctx.actionId, verification === 'unknown' ? 'background' : 'background', descriptor, verification,
    `已向 ${window.title || window.bundleId} 后台投递按键 ${args.keys}(${spec.mods.length ? `${spec.mods.join('+')}+` : ''}${spec.key})${viaAx};${note}。`,
    { keys: args.keys, keycode: spec.keycode, flags: spec.flags, axEquivalent: r.ax_equivalent || null,
      readback: after.readable ? { selStart: after.selStart, selEnd: after.selEnd } : null });
}

// ── JSON-RPC 循环 ───────────────────────────────────────────────────────
function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function replyErr(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

const TOOL_HANDLERS = {
  screenshot: (args) => toolScreenshot(args),
  window_list: () => toolWindowList(),
  cursor_position: () => toolCursor(),
  doctor: () => toolDoctor(),
  action_status: (args) => toolActionStatus(args),
  left_click: (args) => runAction('left_click', args, (ctx) => toolClick('left_click', args, ctx)),
  double_click: (args) => runAction('double_click', args, (ctx) => toolClick('double_click', args, ctx)),
  right_click: (args) => runAction('right_click', args, (ctx) => toolClick('right_click', args, ctx)),
  drag: (args) => runAction('drag', args, (ctx) => toolDrag(args, ctx)),
  scroll: (args) => runAction('scroll', args, (ctx) => toolScroll(args, ctx)),
  type: (args) => runAction('type', args, (ctx) => toolType(args, ctx)),
  key: (args) => runAction('key', args, (ctx) => toolKey(args, ctx)),
};

async function handleToolCall(id, params) {
  if (!isPlainObject(params) || typeof params.name !== 'string' || params.name.length === 0) {
    replyErr(id, -32602, 'tools/call 需要 params.name(工具名)');
    return;
  }
  const handler = TOOL_HANDLERS[params.name];
  if (!handler) {
    // 合同:不存在工具/方法一律 -32601(未知工具名不能报成参数错)
    replyErr(id, -32601, `未知工具: ${params.name}`);
    return;
  }
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!isPlainObject(args)) {
    replyErr(id, -32602, 'tools/call 的 arguments 必须是对象');
    return;
  }
  let out;
  try {
    out = await handler(args);
  } catch (error) {
    out = fail('CU_DISPATCH_FAILED', { message: String(error?.message || error).slice(0, 300) });
  }
  const receipt = out && typeof out === 'object' && out.receipt ? out.receipt : out;
  reply(id, receipt);
}

function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    replyErr(null, -32700, '解析错误:不是合法 JSON');
    return;
  }
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || msg.method.length === 0) {
    // 非法请求:有 id 就回同 id,没有就回 null(标准 JSON-RPC)
    const id = isPlainObject(msg) && 'id' in msg ? msg.id : null;
    if (isPlainObject(msg) && !('id' in msg)) return; // 通知形态的坏消息:不回
    replyErr(id, -32600, '非法请求:需要 jsonrpc:"2.0" 与字符串 method');
    return;
  }
  const isNotification = !('id' in msg);
  const id = isNotification ? undefined : msg.id;
  switch (msg.method) {
    case 'initialize':
      if (isNotification) return;
      reply(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'computer-use', version: '1.2.0' },
        instanceId: INSTANCE_ID,
      });
      return;
    case 'ping':
      if (!isNotification) reply(id, {});
      return;
    case 'tools/list':
      if (!isNotification) reply(id, { tools: buildTools(PLATFORM) });
      return;
    case 'tools/call':
      if (isNotification) return;
      handleToolCall(id, msg.params).catch((error) => {
        replyErr(id, -32603, `内部错误: ${String(error?.message || error).slice(0, 200)}`);
      });
      return;
    default:
      if (!isNotification) replyErr(id, -32601, `未知方法: ${msg.method}`);
  }
}

// r242:标准输入只按 \n 切(jsonl-parser 的 forEachLineNL)。readline 还把 U+2028 / U+2029 当换行,而 JSON-RPC
// 一行一条 JSON、JSON.stringify 不转义这两个字符:工具参数里带它们时请求被切开、两段都解析失败,请求丢失。
// 标准输入读失败 → 退出(原 readline 的 error 无人监听,同样是进程退出);'exit' 里照常收尾。
forEachLineNL(process.stdin, (line) => { handleLine(line); }).catch(() => { process.exit(1); });

// server 被 CLI 杀掉时,在跑的 helper(可能正在往目标写文本)必须一起死
function killAllHelpers() {
  for (const p of activeHelpers) { try { p.kill('SIGKILL'); } catch { /* 已退出 */ } }
  activeHelpers.clear();
}
// 层 4(关停路径,§3.2 B-2):Windows 上 SIGTERM/SIGINT 也是 TerminateProcess,helper 来不及
// 自己补发抬起 ⇒ 先杀(杀完不可能再有人按下),再同步补一次 release-hold。macOS 有可捕获的
// SIGTERM 宽限,保持 v1 行为(releaseHeldKeys 在非 win32 上是 no-op)。
// 关停路径:先 SIGKILL 所有**本进程的** helper,再补发抬起。两条硬约束(0.2.412 delta 审查 D-2):
//  ① deadPids 只能是"我刚杀掉的"这些 pid —— 绝不能是"目录里所有凭据的属主":
//     RUNTIME_DIR 是同一用户共享的,另一个会话的 helper 可能正按着(拖拽),把它的 pid 塞进来
//     会让属主过滤(`knownDead.has(pid) || !holdOwnerAlive(pid)`)恒真 ⇒ 抬掉并删掉别人的凭据。
//  ② 必须在 killAllHelpers() **之前**快照:那个函数里有 activeHelpers.clear(),先杀再取会拿到空集。
// 不属于本进程、且属主还活着的凭据一律不碰(它的层 3 会自己收尾)。
function shutdown() {
  const mine = [...activeHelpers].map((p) => p.pid);
  killAllHelpers();
  releaseHeldKeys('shutdown', { onlyDeadOwners: true, deadPids: mine });
}
process.on('SIGTERM', () => { shutdown(); process.exit(0); });
process.on('SIGINT', () => { shutdown(); process.exit(0); });
process.on('exit', shutdown);

startHoldWatcher();

// 供白盒单测直接 import(不作为 stdin 循环的副作用)
export {
  TOOLS, SIDE_EFFECT_TOOLS, state, resolveSnapshot, mapPoint,
  checkCoordinateArg, checkCoordinateBounds, pruneActions, INSTANCE_ID,
  IS_WIN, IS_MAC, PLATFORM, HELPER,
};
export const __instanceId = INSTANCE_ID;
export const __instanceShort = INSTANCE_SHORT;
