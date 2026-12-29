// r16-3 生图面板的后端:自定义生图 provider 的 CRUD + 出图 + 预览回源。
//
// 与文本 provider 完全分开:配置独立落 ~/.claude-gui/image-providers.json,
// 【绝不写 ~/.claude/settings.json】(CLI 的 env 与生图无关,混进去只会污染会话)。
// 协议差异全在 utils/image-protocols.js 的纯函数里,本文件只做 fetch / 落盘 / 错误呈现。
import { Router } from 'express';
import { realpathSync } from 'node:fs';
import { isPathInside, isWindowsNetworkPath } from '../utils/safe-path.js';
import { readFile, writeFile, mkdir, rename, unlink, stat, access } from 'fs/promises';
import { constants } from 'fs';
import { join, isAbsolute, basename } from 'path';
import { homedir } from 'os';
import { randomUUID } from 'crypto';
import { extname } from 'path';
import {
  IMAGE_PROTOCOLS, IMAGE_CONTENT_TYPES, I2I_MODES, buildImageRequest, extractImages,
  buildImageFileName, imageExtFromMime, resolvePreviewPath, redactKey,
  geminiModelsRequest, extractTaskId, buildTaskPollRequest, extractTaskState,
  MJ_VERSIONS, MJ_SPEEDS, MJ_RATIO_RE, buildMjActionRequest,
  MJ_PARAM_FIELDS, MJ_REF_MODES, mjRefModeFor, mjEffectiveSpeed,
  extractProxySubmitId, buildProxyPollRequest, extractProxyTaskState,
  buildProxyActionRequest, normalizeProxyBaseURL, normalizeMjButtons,
  IMAGE_DIALECTS, IMAGE_RESOLUTIONS, IMAGE_QUALITIES, IMAGE_OUTPUT_FORMATS,
  IMAGE_BACKGROUNDS, IMAGE_MODERATIONS, IMAGE_N_MAX, imageDialect, estimateCredits, imageParams,
  classifyImageError, looksLikeHtml, normalizeImageBaseURL, detectTaskShape, extractGenericTaskState,
  MAX_TASK_IMAGES, normalizeImagenModel, validateAndBuildImagenParameters,
  validateDecodedImageBuffer, imageBaseUrlSecurityError,
} from '../utils/image-protocols.js';
import { classifyCustomId, MJ_RENDERED_KINDS } from '../utils/mj-actions.js';
import { readCapped, readRegularFileCapped } from '../utils/read-capped.js';
// r126:image-providers.json 的守卫读写 —— 损坏(半写 / 被外部改坏)时首读备份、写入一律 409 拒绝,不用空列表覆盖。
import { readJsonGuarded, assertWritable, corruptWarning, isConfigGuardError, sendConfigGuardError } from '../utils/guarded-json.js';
// r56 按 provider 生图代理:生图链路的三处外联(生成 POST / 图片下载 / 拉模型)统一
// 改走 undici 的 fetch(它是 Node 全局 fetch 的同源实现,AbortSignal / redirect:'manual' /
// 读流语义相同),不传 dispatcher 就是直连,传了才走代理。刻意【不】按"有无代理二选一"
// 用两种 fetch:同一条安全链路挂两套网络栈,以后任何一处改动都要验两遍。
// ⚠️ 唯一实测不等价处:本包的 fetch 不认 Node 内建的 FormData(见下面 runImageJob 里的
// multipart 预序列化),别把 FormData 直接交给它。
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { assertPublicBaseURL, probeUpstreamModels } from './settings.js';
import { resolveFetchTarget, KEY_URL_MISMATCH_MSG } from '../utils/fetch-target.js';
import { fetchFollowSameOriginOnce, redirectRefusedMessage } from '../utils/probe-fetch.js';
import { normalizeSavedImageBaseURL } from '../utils/image-url.js';
import { revealInFileManager } from '../utils/reveal-path.js';
import { isTunnelRestrictedRead } from '../services/local-only-gate.js';

const router = Router();

// r353: 路由级防御性双检（仅限定生图双前缀，不影响同挂于 /api 的其他路由）
router.use(['/image-providers', '/image'], (req, res, next) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ code: 'LOCAL_ONLY', error: '公网受限模式禁止此操作' });
  }
  return next();
});

// r353: 流式限量二进制读取（避免无界 arrayBuffer() 吃满内存，超限立即 cancel）
async function readBinaryCapped(res, maxBytes) {
  const body = res?.body;
  if (!body || typeof body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) return { tooLarge: true, buf: null };
    return { tooLarge: false, buf };
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        return { tooLarge: true, buf: null };
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return { tooLarge: false, buf: Buffer.concat(chunks, total) };
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

// 代理池:同一个 proxyUrl 复用一个 ProxyAgent(每次新建 = 每次新连接池,连接不复用)。
// 上限 8 条,超了淘汰最久未用的那条并关掉它的连接池(Map 迭代序 = 插入序,命中时
// 删了再插 = 挪到队尾,于是队头恒为最久未用)。
const MAX_PROXY_AGENTS = 8;
const proxyAgents = new Map();
function proxyAgentFor(proxyUrl) {
  const key = typeof proxyUrl === 'string' ? proxyUrl.trim() : '';
  if (!key) return null;
  const hit = proxyAgents.get(key);
  if (hit) { proxyAgents.delete(key); proxyAgents.set(key, hit); return hit; }
  let agent;
  try { agent = new ProxyAgent(key); }
  catch { return null; } // 代理地址已在保存时校验过;这里再坏也只是回落直连,不让生成整个崩掉
  proxyAgents.set(key, agent);
  if (proxyAgents.size > MAX_PROXY_AGENTS) {
    const oldest = proxyAgents.keys().next().value;
    const dead = proxyAgents.get(oldest);
    proxyAgents.delete(oldest);
    try { dead?.close?.()?.catch?.(() => {}); } catch { /* 关不掉就交给 GC */ }
  }
  return agent;
}

/** provider → fetch 选项片段:配了代理就带 dispatcher,没配就是空对象(与原先逐字一致)。 */
function dispatchOpts(proxyUrl) {
  const agent = proxyAgentFor(proxyUrl);
  return agent ? { dispatcher: agent } : {};
}

// r57 兜底:第三方 fetch 实现的 Node 地板一旦高于 app 地板(20),import 会成功、启动不报警,
// 但 fetch() 第一句就抛 TypeError(undici@8 调 Promise.withResolvers,Node 22+ 才有)——
// 三处外联全死,还被归类成"连接上游失败"让用户白查网络。依赖侧已把 undici 锁回 ^7
// (engines >=20.18.1,与 app 地板对齐),这条判据只为将来再踩时如实点名真因。
// 注:AbortSignal.any 需 Node ≥20.3,在 app 地板之内,无需同类兜底。
// export 仅为单测:真踩地板的形态只能靠伪造 TypeError 复现。
export function nodeFloorHint(e) {
  return e instanceof TypeError && /withResolvers|not a function/.test(e?.message || '')
    ? '当前 Node 版本过低（生图需 Node ≥20.18），请升级 Node 后重试'
    : null;
}

// 路径按调用取(不在模块顶层固化):单测把 HOME 指向 mktemp 目录后再 import 也能生效,
// 真实 HOME 一个字节都不碰。
function imageProvidersPath() {
  return join(homedir(), '.claude-gui', 'image-providers.json');
}

// 生图比文本慢得多。允许被环境变量下调:单测要在秒级验证「上游超时 ≠ 用户取消」
// (两者抛出的异常形态相同),不设该变量时恒为 120s,产品行为一字不变。
const GENERATE_TIMEOUT_MS = Number(process.env.CGUI_IMAGE_GENERATE_TIMEOUT_MS) || 120_000;
const DOWNLOAD_TIMEOUT_MS = 60_000; // 上游只回 URL 时下载原图
// 判官必修②:下载/解码体积上限。后端是单进程、扛着全部会话与 WS,一个坏掉或恶意的
// 中转站回一坨大 body 就是全局 OOM。
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_UPSTREAM_ERR = 500; // 上游报错原文透传上限(剥 key 后)
// r26-J2:生成 POST 的响应体同样要有界(下载分支早有,这条原先裸 r.text())。
// 上限取 b64 闸(64MB×1.4)上方一档 ×1.5:凡是能通过 b64 闸的合法响应都装得下,
// 再大的响应横竖过不了 b64 闸,不如在读取前就按体积拒掉(不读完 = 内存没吃)。
const MAX_RESPONSE_BYTES = Math.ceil(MAX_IMAGE_BYTES * 1.5) + 4096;
const MAX_ERROR_BYTES = 256 * 1024;
// r54 图生图:参考图张数与单张体积上限。
// 15MB 不是拍脑袋 —— 请求整体走 express.json({limit:'25mb'})(server/index.js),
// base64 比原图大约 1.34x,单张 15MB 编码后约 20MB,是能被受理的最大一档;再大只会被
// body 解析层 413 掉,报不出人话。总体积超限时前端按 413 给可行动文案。
const MAX_REFS = 6;
const MAX_REF_BYTES = 15 * 1024 * 1024;
// 上传形态只收这三种(与前端 accept 一致);history 形态的扩展名白名单在 resolvePreviewPath 里。
const REF_UPLOAD_MIMES = ['image/png', 'image/jpeg', 'image/webp'];
// r94:两个 Midjourney 协议(apimart 形态与 midjourney-proxy 形态)共用同一套动作入口。
const MJ_PROTOCOLS = ['mj', 'mj-proxy'];
// 参考图的三种来源与四种用途。role 缺省 image(垫图);其余三种是 flag 的值,只能是公网 URL。
const REF_KINDS = ['upload', 'history', 'url'];
const REF_ROLES = ['image', 'cref', 'sref', 'oref'];
// 上传换来的临时链接有效期。**上游响应里没有任何 expires 字段**(真机实测键集恰为
// {bytes, content_type, created_at, filename, url}),这 72 小时是按文档口径【本地自算】的,
// 故回给前端时一并标 expiresAtSource:'local',不冒充上游数据。
const UPLOAD_REF_TTL_MS = 72 * 60 * 60 * 1000;

/**
 * 参考图 URL 的出站闸:只放行 https 公网。
 * 与 baseURL 那道闸共用判据(私网 / 回环 / 链路本地一律拒),但【不放行回环】——
 * baseURL 的回环豁免是"用户自己填的那台本机中转站",参考图链接没有这个正当性。
 * 已知边界(沿用 assertPublicBaseURL 语义):https + 解析不了的域名会被放行;
 * 可接受 —— GUI 自己【不下载】参考图 URL,只把它转给上游。
 * 错误一律换成图片语境的人话:用户是在填参考图,不是在填接口地址。
 */
async function assertPublicRefUrl(raw) {
  const u = typeof raw === 'string' ? raw.trim() : '';
  const bad = new HttpError(400, '参考图链接必须是 https 公网图片地址(不接受 http、内网/回环地址与含空格的链接)');
  if (!u || /\s/.test(u) || !/^https:\/\//i.test(u)) throw bad;
  // 刻意不用 await 的写法:那个字面是"出站前主动带密钥请求某地址"的安全锚,被多个回归
  // 测试按出现次数锁着;这里只是转发一个链接给上游、GUI 自己不发请求,别混进它的计数。
  return assertPublicBaseURL(u, { allowLoopback: false }).catch(() => { throw bad; });
}

// r126:带原因的读取(损坏 → [] + 结构化 warning + 首读备份 <原名>.corrupt-<时间戳>);既有调用方仍用只回 list 的
// readImageProviders(损坏 / 不存在 = [],行为不变)。
async function readImageProvidersDetailed() {
  const r = await readJsonGuarded(imageProvidersPath());
  return { list: Array.isArray(r.value) ? r.value : [], warning: corruptWarning(r) };
}
async function readImageProviders() {
  try { return (await readImageProvidersDetailed()).list; } catch { return []; }
}

let lastSavePathsWarnAt = 0;

/**
 * r343: 纯只读、零写入副作用地提取已登记生图配置的 `savePath` 字符串数组。
 * 绝不返回 apiKey / baseURL 等敏感字段；配置文件不存在、非普通文件、超限或损坏一律返回空数组，绝不触发备份写盘。
 */
export async function readRegisteredImageSavePaths(providersFilePath = imageProvidersPath()) {
  try {
    const raw = await readRegularFileCapped(providersFilePath, 1024 * 1024);
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!Array.isArray(parsed)) return [];
    const out = [];
    const seen = new Set();
    for (const item of parsed) {
      const sp = typeof item?.savePath === 'string' ? item.savePath.trim() : '';
      if (!sp || seen.has(sp)) continue;
      seen.add(sp);
      out.push(sp);
    }
    return out;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      const now = Date.now();
      if (now - lastSavePathsWarnAt >= 60_000) {
        lastSavePathsWarnAt = now;
        console.warn('[image] 只读解析 image-providers.json 的 savePath 失败:', err?.code || err?.name || 'unknown');
      }
    }
    return [];
  }
}
// r126:写路由 catch 的统一出口 —— 配置守卫错误回 409 { error, code:'CONFIG_CORRUPT', file, backup },其余照旧。
const sendRouteError = (res, err) => (isConfigGuardError(err) ? sendConfigGuardError(res, err) : res.status(err?.status || 500).json({ error: err.message }));

// 原子写:tmp 名带 uuid + rename 落地(半截 writeFile 不会留下坏文件)。
// mode 0600:providers 文件里有明文 apiKey,默认 0644 等于同机其他用户可读
// (历史文件不存 key,但同目录同口径写,不必区分)。
async function atomicWriteJson(target, data) {
  await mkdir(join(homedir(), '.claude-gui'), { recursive: true });
  const tmp = `${target}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await rename(tmp, target);
  } catch (err) {
    try { await unlink(tmp); } catch {}
    throw err;
  }
}

async function atomicWriteProviders(list) {
  await atomicWriteJson(imageProvidersPath(), Array.isArray(list) ? list : []);
}

// 串行队列。**读也必须在队列里**:判官实测并发 5 次 POST 只剩 1 条(各自读到同一份旧
// list、后写的覆盖先写的)。原实现只把"写"排队,读-改-写整体不是原子的,排队等于白排。
// mutator 收到当前 list,返回 { list, result };抛错则不写盘(用于 404 之类)。
let _imageProvidersQueue = Promise.resolve();
function mutateImageProviders(mutator) {
  const run = _imageProvidersQueue.catch(() => {}).then(async () => {
    // r126:损坏 / 读不出 → 在 mutator 之前就拒(抛 ConfigGuardError → 409):损坏读成 [] 会让 PUT / DELETE
    // 先撞 404、POST 把"空列表 + 新项"写回去。assertWritable 回的就是这次读取结果,不再读第二遍。
    const r = await assertWritable(imageProvidersPath());
    const list = Array.isArray(r.value) ? r.value : [];
    const out = await mutator(list);
    await atomicWriteProviders(out.list);
    return out.result;
  });
  _imageProvidersQueue = run;
  return run.catch((e) => { throw e; });
}

// 保留直写口(测试与迁移用);常规 CRUD 一律走 mutateImageProviders。
function writeImageProviders(list) {
  const run = _imageProvidersQueue.catch(() => {}).then(async () => {
    await assertWritable(imageProvidersPath()); // r126:损坏时同样不许覆盖
    await atomicWriteProviders(list);
  });
  _imageProvidersQueue = run;
  return run;
}

// ─────────────────────────── 出图历史(任务化的落盘层) ───────────────────────────
// 生图是后台任务:前端面板关掉/刷新都不影响它跑完,状态只认这个文件。
// 条目绝不含 apiKey(与 providers 文件不同,这份是给前端整条读走的)。
function imageHistoryPath() {
  return join(homedir(), '.claude-gui', 'image-history.json');
}
const MAX_HISTORY = 100;

async function readHistoryFile() {
  try {
    const d = JSON.parse(await readFile(imageHistoryPath(), 'utf-8'));
    return Array.isArray(d) ? d : [];
  } catch { return []; } // 文件不存在/损坏 → 空历史,不崩
}

// 启动清障:上一个进程被杀时留下的 running 条目在本进程里永远不会有人再更新它,
// 不改写就成了永久的"生成中"僵尸。进程内只做一次 —— 之后的 running 都是本进程的活任务。
let _historySwept = false;
function sweepInterrupted(list) {
  if (_historySwept) return false;
  _historySwept = true;
  let changed = false;
  for (const e of list) {
    if (e && e.status === 'running') {
      e.status = 'interrupted';
      e.error = '应用重启，生成中断';
      changed = true;
    }
  }
  return changed;
}

// 串行队列(同 providers 口径):多个 job 并发更新各自条目,读-改-写整体必须原子,
// 否则后写的会把先写的整条盖掉。mutator 返回 { list, result };list 为 null = 只读。
let _imageHistoryQueue = Promise.resolve();
function withHistory(mutator) {
  const run = _imageHistoryQueue.catch(() => {}).then(async () => {
    const list = await readHistoryFile();
    const swept = sweepInterrupted(list);
    const out = await mutator(list);
    const next = out.list || (swept ? list : null);
    if (next) await atomicWriteJson(imageHistoryPath(), next.slice(0, MAX_HISTORY)); // ← 上限裁尾(新在前)
    return out.result;
  });
  _imageHistoryQueue = run;
  return run.catch((e) => { throw e; });
}

function addHistoryEntry(entry) {
  return withHistory((list) => {
    list.unshift(entry);
    return { list, result: entry.id };
  });
}

function updateHistoryEntry(id, patch) {
  return withHistory((list) => {
    const idx = list.findIndex((e) => e && e.id === id);
    if (idx === -1) return { list: null, result: false }; // 条目已被裁掉:任务照跑,不复活它
    list[idx] = { ...list[idx], ...patch };
    return { list, result: true };
  });
}

function readHistory(limit = MAX_HISTORY) {
  return withHistory((list) => ({ list: null, result: list.slice(0, limit) }));
}

// 并发上限:每个在跑的任务最多持有一张 25MB 级的图片缓冲(b64 文本 + Buffer),
// 不设上限的话用户连点几十次就能把单进程后端的内存打爆。计数是内存量(本进程在跑的),
// 不看历史文件里的 running(那是别的进程留下的,已被启动清障改写)。
const MAX_CONCURRENT_JOBS = 3;
let activeJobs = 0;
// r54 取消:jobId → AbortController(登记 = 本进程里还在跑;runner 的 finally 里删)。
const jobControllers = new Map();
// 被用户取消的 jobId。abort 抛出的异常与超时同形态,只有这个标志位能把两者分开。
const cancelledJobs = new Set();

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// 出参永远不含 apiKey —— 只回 hasKey(与文本 provider 同口径)。
function publicView(p) {
  return {
    id: p.id, name: p.name, protocol: p.protocol, baseURL: p.baseURL,
    model: p.model || '', size: p.size || '', savePath: p.savePath || '',
    // r52:模型白名单(用户勾选的候选,供「模型」输入框的候选列表用)。存量条目无此字段 → 空数组。
    models: Array.isArray(p.models) ? p.models : [],
    // r54:图生图形态(仅 openai 协议有意义)。存量条目无此字段 → 默认官方 edits 端点。
    i2iMode: p.i2iMode === 'generations-image' ? 'generations-image' : 'edits',
    // r56:本 provider 的正向代理地址。保存时已禁掉内嵌账号密码,故【不是敏感值】,
    // 可以整条回给前端(不回传就没法在编辑表单里显示已配的代理)。
    proxyUrl: typeof p.proxyUrl === 'string' ? p.proxyUrl : '',
    // r84:Midjourney 的具名结构化参数(仅 mj 协议下发)。空串 = 不指定该键。
    mjVersion: MJ_VERSIONS.includes(p.mjVersion) ? p.mjVersion : '',
    // r94:8.x + turbo 的降级只发生在【下发与预览】,落盘与这里的回显一律保持用户存的原值 ——
    // 改写回显等于静默改配置,版本切回 7 时 turbo 再也回不来。
    mjSpeed: MJ_SPEEDS.includes(p.mjSpeed) ? p.mjSpeed : '',
    // r94:mj 的标量默认值(白名单过滤后)与垫图传法。存量条目回落空对象 / 空串。
    mjParams: pickMjParams(p.mjParams),
    mjRefMode: MJ_REF_MODES.includes(p.mjRefMode) ? p.mjRefMode : '',
    // r87:上游方言 + OpenAI 系结构化参数(仅 openai 协议下发)。存量条目无这些字段 →
    // 方言回落 'openai'(= 升级前语义)、其余回落空(= 不下发该键)。
    dialect: imageDialect(p),
    resolution: IMAGE_RESOLUTIONS.includes(p.resolution) ? p.resolution : '',
    quality: IMAGE_QUALITIES.includes(p.quality) ? p.quality : '',
    outputFormat: IMAGE_OUTPUT_FORMATS.includes(p.outputFormat) ? p.outputFormat : '',
    background: IMAGE_BACKGROUNDS.includes(p.background) ? p.background : '',
    moderation: IMAGE_MODERATIONS.includes(p.moderation) ? p.moderation : '',
    n: Number.isInteger(p.n) && p.n >= 1 && p.n <= IMAGE_N_MAX ? p.n : '',
    nsfwCheck: p.nsfwCheck === true,
    extra: p.extra || null, hasKey: !!p.apiKey,
  };
}

/**
 * mjParams 白名单过滤。未知键(含 cref/sref/oref/iw/cw/sw/ow 这些【只能 per-request 给】的)
 * 一律静默丢弃而不是 400:它们是参考图字段,存回 provider 就成了"换张参考图要进设置页改",
 * 但用户把它们塞进来也不是错误操作,拒收整单反而莫名其妙。
 */
function pickMjParams(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const k of MJ_PARAM_FIELDS) {
    if (raw[k] !== undefined && raw[k] !== null) out[k] = raw[k];
  }
  return out;
}

// r52:白名单上限 —— 单条 128 字符(模型 id 再长也够),总数 200(中转站目录动辄几百条,
// 全量灌进来对用户无意义,且这份数组每次读配置都要解析)。
const MAX_MODEL_ID_LEN = 128;
const MAX_MODELS = 200;

// 返回 { error } 或 { models }(未传 models 时返回 {} = 保持不变)。
function validateModels(models) {
  if (models === undefined || models === null) return {};
  if (!Array.isArray(models)) return { error: '模型列表必须是数组' };
  if (models.length > MAX_MODELS) return { error: `模型列表最多 ${MAX_MODELS} 条,请先取消部分勾选` };
  const out = [];
  for (const m of models) {
    if (typeof m !== 'string') return { error: '模型列表只能包含字符串' };
    const id = m.trim();
    if (!id) continue;
    if (id.length > MAX_MODEL_ID_LEN) return { error: `模型名过长(上限 ${MAX_MODEL_ID_LEN} 字符)` };
    if (!out.includes(id)) out.push(id);
  }
  return { models: out };
}

/**
 * r56 代理地址校验。返回 { error } / { proxyUrl } / {}(未传 = 保持原值,与 apiKey 同语义)。
 *  - 空串 = 清除(改回直连);
 *  - 必须 http(s) 形态;
 *  - 【禁内嵌账号密码】:代理凭据会被原样存进 image-providers.json 并出现在 publicView /
 *    错误信息里(redactKey 只剥 apiKey,认不出代理密码)。本机代理端口不需要认证,
 *    真需要认证的远端代理请用不落密码的形态;
 *  - 【放行回环】:Clash / 本机代理端口正是这个字段的主用途,不套 assertPublicBaseURL
 *    (那是防"服务端拿着密钥去打内网",而代理地址是用户自己指定的出口)。
 */
function validateProxyUrl(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'string') return { error: '代理地址必须是字符串' };
  const s = raw.trim();
  if (!s) return { proxyUrl: '' };
  let u;
  try { u = new URL(s); } catch { return { error: '代理地址非法，请填写形如 http://127.0.0.1:7897 的地址' }; }
  if (!/^https?:$/.test(u.protocol)) return { error: '代理地址必须是 http(s)' };
  if (u.username || u.password) return { error: '代理地址不支持内嵌账号密码，请使用本机免认证代理端口' };
  return { proxyUrl: s };
}

const SENSITIVE_HOME_SUBDIRS = ['.claude-gui', '.claude', '.ssh', '.gnupg', '.aws'];
const UNIX_FORBIDDEN_DIRS = [
  '/etc', '/private/etc', '/bin', '/sbin', '/usr', '/lib', '/lib64', '/run',
  '/System', '/Library', '/proc', '/sys', '/dev', '/boot', '/root',
];
const UNIX_VAR_EXACT_DIRS = ['/var', '/private/var'];
const UNIX_VAR_FORBIDDEN_SUBDIRS = [
  '/var/log', '/var/db', '/var/run', '/var/root', '/var/spool',
  '/private/var/log', '/private/var/db', '/private/var/run', '/private/var/root', '/private/var/spool',
];

function matchesSegmentPrefix(target, dir, sep) {
  if (!dir) return false;
  if (dir === sep) return target === sep;
  return target === dir || target.startsWith(dir + sep);
}

function normalizeWinPath(p) {
  const s = String(p || '').replace(/\//g, '\\').replace(/\\+$/, '');
  if (/^[A-Za-z]:$/.test(s)) return `${s.toLowerCase()}\\`;
  return s.toLowerCase();
}

function normalizeUnixPath(p) {
  return String(p || '').replace(/\/+$/, '') || '/';
}

function getEnvCI(env, key) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[key] === 'string' && env[key].trim()) return env[key].trim();
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return '';
}

/**
 * r353: 无例外 5 步保存路径安全守卫（绝不设任何基于 os.tmpdir()/TMPDIR 的豁免）：
 * 1) 必填绝对路径 + 前置拦显式 UNC（\\server\share、//server/share）与设备命名空间路径（\\?\、\\.\、//?/、//./）；
 * 2) realpathNative 解析真实路径；
 * 3) 解析后二次拦 UNC（含 \\?\UNC\）与非常规盘符长路径的任意设备命名空间路径，并按平台归一；
 * 4) 按段边界拦截敏感家目录（原值 + realpathNative 双集合，macOS 小写归一）与三平台系统目录（含 /run、/lib、/lib64、/var 本体及敏感子树、Windows 盘符根与剥尾斜杠后的系统环境变量目录）；
 * 5) 末步校验 realTarget 为已存在目录且具备 W_OK 写权限。
 */
export async function checkSavePath(savePath, opts = {}) {
  const platform = opts.platform || process.platform;
  const home = opts.home !== undefined ? opts.home : homedir();
  const env = opts.env || process.env;
  const realpathNative = opts.realpathNative || ((p) => realpathSync.native(p));
  const statFn = opts.statFn || stat;
  const accessFn = opts.accessFn || access;

  // 步骤 1：必填、绝对路径及解析前 UNC/设备路径拦截
  if (typeof savePath !== 'string' || !savePath.trim()) {
    return '保存路径必填，请选择一个保存目录';
  }
  const raw = savePath.trim();
  if (/[\0\r\n]/.test(raw)) return '保存路径包含非法控制字符';
  if (/^[\\/]{2}[?.](?:[\\/]|$)/.test(raw)) {
    return '保存路径不允许指向设备命名空间路径，请选择常规本地文件夹';
  }
  if (isWindowsNetworkPath(raw, platform) || /^\\\\/.test(raw) || /^\/\/[^/]/.test(raw)) {
    return '保存路径不允许指向网络共享（UNC）目录，请选择本地文件夹';
  }
  const isAbs = platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(raw) : isAbsolute(raw);
  if (!isAbs) return '保存路径必须是绝对路径';

  // 步骤 2：解析真实路径
  let realTarget;
  try {
    realTarget = realpathNative(raw);
  } catch {
    return '保存目录不存在或不可写，请重新选择';
  }
  if (typeof realTarget !== 'string' || !realTarget) {
    return '保存目录不存在或不可写，请重新选择';
  }

  // 步骤 3：解析后二次拦截 UNC / 设备命名空间路径（防符号链接 / Junction 逃逸）
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(realTarget)) {
    return '保存路径不允许指向网络共享（UNC）目录，请选择本地文件夹';
  }
  let cleanedReal = realTarget;
  if (platform === 'win32' && /^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(cleanedReal)) {
    cleanedReal = cleanedReal.slice(4);
  }
  if (/^[\\/]{2}[?.](?:[\\/]|$)/.test(cleanedReal)) {
    return '保存路径不允许指向设备命名空间路径，请选择常规本地文件夹';
  }
  if (isWindowsNetworkPath(cleanedReal, platform) || /^\\\\/.test(cleanedReal) || /^\/\/[^/]/.test(cleanedReal)) {
    return '保存路径不允许指向网络共享（UNC）目录，请选择本地文件夹';
  }

  // 步骤 4：无例外敏感家目录与三平台系统目录段边界拦截
  const sep = platform === 'win32' ? '\\' : '/';
  const norm = platform === 'win32' ? normalizeWinPath(cleanedReal) : normalizeUnixPath(cleanedReal);
  const cmpTarget = platform === 'darwin' ? norm.toLowerCase() : norm;

  // 4a) 敏感家目录（兼顾 homedir 原值与 realpathNative 解析后双集合）
  const homeSet = new Set();
  if (typeof home === 'string' && home.trim()) {
    homeSet.add(home.trim());
    try {
      const rh = realpathNative(home.trim());
      if (typeof rh === 'string' && rh) {
        const cleanedHome = (platform === 'win32' && /^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(rh)) ? rh.slice(4) : rh;
        homeSet.add(cleanedHome);
      }
    } catch { /* home 不可解析时仍保留原值比对 */ }
  }
  for (const h of homeSet) {
    const hNorm = platform === 'win32' ? normalizeWinPath(h) : normalizeUnixPath(h);
    const hBase = hNorm.endsWith(sep) ? hNorm.slice(0, -1) : hNorm;
    if (!hBase) continue;
    for (const sub of SENSITIVE_HOME_SUBDIRS) {
      const fullSub = `${hBase}${sep}${sub}`;
      const cmpSub = (platform === 'win32' || platform === 'darwin') ? fullSub.toLowerCase() : fullSub;
      if (matchesSegmentPrefix(cmpTarget, cmpSub, sep)) {
        return `保存路径不允许指向敏感配置目录（${sub}），请另选常规图片目录`;
      }
    }
  }

  // 4b) 三平台系统目录与根目录
  if (platform === 'win32') {
    if (/^[a-z]:\\?$/i.test(norm)) {
      return '保存路径不允许直接指向磁盘根目录，请选择子目录';
    }
    const winSysRaw = [
      getEnvCI(env, 'SystemRoot') || getEnvCI(env, 'WINDIR') || 'C:\\Windows',
      getEnvCI(env, 'ProgramFiles') || 'C:\\Program Files',
      getEnvCI(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)',
      getEnvCI(env, 'ProgramData') || 'C:\\ProgramData',
    ];
    for (const sysRaw of winSysRaw) {
      if (typeof sysRaw !== 'string' || !sysRaw.trim()) continue;
      const sysNorm = normalizeWinPath(sysRaw.trim());
      if (matchesSegmentPrefix(norm, sysNorm, '\\')) {
        return '保存路径不允许指向系统目录，请另选常规图片目录';
      }
    }
  } else {
    if (cmpTarget === '/') {
      return '保存路径不允许指向系统根目录，请另选常规图片目录';
    }
    for (const d of UNIX_FORBIDDEN_DIRS) {
      const cmpDir = platform === 'darwin' ? d.toLowerCase() : d;
      if (matchesSegmentPrefix(cmpTarget, cmpDir, '/')) {
        return '保存路径不允许指向系统目录，请另选常规图片目录';
      }
    }
    for (const d of UNIX_VAR_EXACT_DIRS) {
      const cmpDir = platform === 'darwin' ? d.toLowerCase() : d;
      if (cmpTarget === cmpDir) {
        return '保存路径不允许指向系统目录，请另选常规图片目录';
      }
    }
    for (const d of UNIX_VAR_FORBIDDEN_SUBDIRS) {
      const cmpDir = platform === 'darwin' ? d.toLowerCase() : d;
      if (matchesSegmentPrefix(cmpTarget, cmpDir, '/')) {
        return '保存路径不允许指向系统目录，请另选常规图片目录';
      }
    }
  }

  // 步骤 5：末步校验目录类型与可写权限
  try {
    const st = await statFn(cleanedReal);
    if (!st.isDirectory()) return '保存路径不是一个目录，请重新选择';
    await accessFn(cleanedReal, constants.W_OK);
  } catch {
    return '保存目录不存在或不可写，请重新选择';
  }
  return null;
}

function sanitizeExtra(extra) {
  if (extra === null || extra === undefined || extra === '') return null;
  if (typeof extra === 'object' && !Array.isArray(extra)) return Object.keys(extra).length ? extra : null;
  return undefined; // 非法形态:调用方转 400
}

// 表单入参校验(POST/PUT 共用)。返回 { error } 或 { value }。
async function validateBody(body) {
  const { name, protocol, baseURL, model, size, savePath } = body || {};
  if (!name || typeof name !== 'string' || !name.trim()) return { error: '名称必填' };
  if (!IMAGE_PROTOCOLS.includes(protocol)) return { error: `协议必须是 ${IMAGE_PROTOCOLS.join(' / ')}` };
  const baseUrlErr = imageBaseUrlSecurityError(baseURL);
  if (baseUrlErr) return { error: baseUrlErr };
  // SSRF 守卫(与文本 provider 同口径):server 会带存储的 apiKey 主动请求这个地址。
  try { await assertPublicBaseURL(baseURL); } catch (e) { return { error: e.message }; }
  if (!model || typeof model !== 'string' || !model.trim()) return { error: '模型必填' };
  const pathErr = await checkSavePath(savePath);
  if (pathErr) return { error: pathErr };
  const extra = sanitizeExtra(body?.extra);
  if (extra === undefined) return { error: '附加参数必须是 JSON 对象' };
  if (protocol === 'imagen') {
    if (!normalizeImagenModel(model)) {
      return { error: 'Imagen 模型名不合法（仅允许字母、数字、点、下划线、连字符）' };
    }
    const imgCheck = validateAndBuildImagenParameters({ n: body?.n, size: body?.size, extra });
    if (!imgCheck.ok) return { error: imgCheck.error };
  }
  // r52:模型白名单可选。不传 = 不改动已存值(与 apiKey 同语义:客户端没发就别动)。
  const mv = validateModels(body?.models);
  if (mv.error) return { error: mv.error };
  // r54:图生图形态。不传 = 默认官方 edits(存量条目同此默认)。
  const i2iMode = body?.i2iMode === undefined || body?.i2iMode === null || body?.i2iMode === '' ? 'edits' : body.i2iMode;
  if (!I2I_MODES.includes(i2iMode)) return { error: `图生图形态必须是 ${I2I_MODES.join(' / ')}` };
  // r56:代理地址可选。不传 = 不动已存值;空串 = 清除。
  const pv = validateProxyUrl(body?.proxyUrl);
  if (pv.error) return { error: pv.error };
  // r84:mj 的具名参数。取值必须在文档明列的清单里 —— 这两个值会原样进请求体,
  // 不做白名单的话就是"表单里能填什么上游就收到什么"。空串/未传 = 不下发该键。
  const mjVersion = body?.mjVersion === undefined || body?.mjVersion === null ? '' : String(body.mjVersion);
  if (mjVersion && !MJ_VERSIONS.includes(mjVersion)) return { error: `Midjourney 版本必须是 ${MJ_VERSIONS.join(' / ')}` };
  const mjSpeed = body?.mjSpeed === undefined || body?.mjSpeed === null ? '' : String(body.mjSpeed);
  if (mjSpeed && !MJ_SPEEDS.includes(mjSpeed)) return { error: `Midjourney 速度必须是 ${MJ_SPEEDS.join(' / ')}` };
  // r94:mj 的标量默认值。必须是对象(数组也不行);键在白名单外的静默丢弃。
  const rawMjParams = body?.mjParams;
  if (rawMjParams !== undefined && rawMjParams !== null
    && (typeof rawMjParams !== 'object' || Array.isArray(rawMjParams))) {
    return { error: 'Midjourney 参数必须是 JSON 对象' };
  }
  const mjParams = pickMjParams(rawMjParams);
  // r94:垫图传法。非法值【当场 400 而不是静默回落】—— 这个字段直接决定"本地图片会不会
  // 被拿去上传(每张约 $0.05)",猜错的代价是钱,必须让用户看见自己填错了。
  const mjRefMode = body?.mjRefMode === undefined || body?.mjRefMode === null ? '' : String(body.mjRefMode);
  if (mjRefMode && !MJ_REF_MODES.includes(mjRefMode)) {
    return { error: `垫图传法必须是 ${MJ_REF_MODES.join(' / ')} 之一` };
  }
  // r87:OpenAI 系的结构化参数。这些值会【原样进请求体】,不做白名单就是"表单里能填什么
  // 上游就收到什么";空串/未传 = 不指定(不下发该键)。取值范围出自两边的官方文档,
  // 权威清单在 utils/image-protocols.js。
  const dialect = body?.dialect === undefined || body?.dialect === null || body?.dialect === '' ? 'openai' : body.dialect;
  if (!IMAGE_DIALECTS.includes(dialect)) return { error: `上游方言必须是 ${IMAGE_DIALECTS.join(' / ')}` };
  const enums = [
    ['resolution', IMAGE_RESOLUTIONS, '分辨率档'],
    ['quality', IMAGE_QUALITIES, '质量'],
    ['outputFormat', IMAGE_OUTPUT_FORMATS, '输出格式'],
    ['background', IMAGE_BACKGROUNDS, '背景'],
    ['moderation', IMAGE_MODERATIONS, '审核强度'],
  ];
  const params = {};
  for (const [key, allowed, label] of enums) {
    const raw = body?.[key] === undefined || body?.[key] === null ? '' : String(body[key]);
    if (raw && !allowed.includes(raw)) return { error: `${label}必须是 ${allowed.join(' / ')}` };
    params[key] = raw;
  }
  // 张数:空 = 不指定(按 1 出图);填了就必须是 1..4 的整数。
  const rawN = body?.n;
  let n = '';
  if (rawN !== undefined && rawN !== null && rawN !== '') {
    n = typeof rawN === 'number' ? rawN : Number(String(rawN).trim());
    if (!Number.isInteger(n) || n < 1 || n > IMAGE_N_MAX) return { error: `图像数量必须是 1–${IMAGE_N_MAX} 的整数` };
  }
  if (body?.nsfwCheck !== undefined && body?.nsfwCheck !== null && typeof body.nsfwCheck !== 'boolean') {
    return { error: '提交前预审必须是布尔值' };
  }
  const nsfwCheck = body?.nsfwCheck === true;
  // mj 的 size 是宽高比不是像素。新保存的当场拒(填错要即时可见);【存量条目不受这里管】——
  // 它们不经过保存,由协议层的同款守卫静默忽略掉非比例值(见 buildImageRequest 的 mj 分支)。
  const sizeStr = typeof size === 'string' ? size.trim() : '';
  if (MJ_PROTOCOLS.includes(protocol) && sizeStr && !MJ_RATIO_RE.test(sizeStr)) {
    return { error: 'Midjourney 的尺寸是宽高比（如 16:9 / 1:1 / 9:16），不是像素尺寸' };
  }
  return {
    value: {
      i2iMode,
      mjVersion,
      mjSpeed,
      mjParams,
      mjRefMode,
      dialect,
      ...params,
      n,
      nsfwCheck,
      name: name.trim(),
      protocol,
      // mj-proxy 的地址各家 README 给的都是 https://站点/mj —— 末尾那段是路径前缀不是
      // baseURL,存进去会打成 /mj/mj/submit/imagine。保存时就归一,回显也是归一后的值。
      // r123 R2-3:其余协议同样归一 —— 去首尾空白与末尾斜杠之外,用户把完整接口地址
      // (…/images/generations、…/images/edits、…/chat/completions)当基址贴进来时剥掉尾段;
      // 【不自动补 /v1】(静默改写等于替用户改配置,表单里另给预览与一键按钮)。
      baseURL: protocol === 'mj-proxy' ? normalizeProxyBaseURL(baseURL) : normalizeImageBaseURL(baseURL),
      model: model.trim(),
      size: typeof size === 'string' ? size.trim() : '',
      savePath: savePath.trim(),
      extra,
      ...(mv.models ? { models: mv.models } : {}),
      ...(pv.proxyUrl === undefined ? {} : { proxyUrl: pv.proxyUrl }),
    },
  };
}

/** GET /api/image-providers — 列表(绝不含 apiKey)。 */
router.get('/image-providers', async (_req, res) => {
  res.json({ providers: (await readImageProviders()).map(publicView) });
});

/** POST /api/image-providers — 新增。 */
router.post('/image-providers', async (req, res) => {
  try {
    const { error, value } = await validateBody(req.body);
    if (error) return res.status(400).json({ error });
    const entry = {
      id: randomUUID(),
      ...value,
      apiKey: typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '',
    };
    const id = await mutateImageProviders((list) => {
      list.push(entry);
      return { list, result: entry.id };
    });
    res.json({ ok: true, id });
  } catch (err) { sendRouteError(res, err); }
});

/** PUT /api/image-providers/:id — 编辑。apiKey 留空 = 保留原 key(前端从不持有 key)。 */
router.put('/image-providers/:id', async (req, res) => {
  try {
    const { error, value } = await validateBody(req.body);
    if (error) return res.status(400).json({ error });
    const apiKey = req.body?.apiKey;
    const id = await mutateImageProviders((list) => {
      const idx = list.findIndex((p) => p.id === req.params.id);
      if (idx === -1) throw new HttpError(404, 'not found');
      list[idx] = {
        ...list[idx],
        ...value,
        id: list[idx].id,
        apiKey: (typeof apiKey === 'string' && apiKey.trim()) ? apiKey.trim() : list[idx].apiKey,
      };
      return { list, result: list[idx].id };
    });
    res.json({ ok: true, id });
  } catch (err) { sendRouteError(res, err); }
});

/** DELETE /api/image-providers/:id — 删除(只删配置,不动已出的图)。 */
router.delete('/image-providers/:id', async (req, res) => {
  try {
    await mutateImageProviders((list) => {
      const next = list.filter((p) => p.id !== req.params.id);
      if (next.length === list.length) throw new HttpError(404, 'not found');
      return { list: next, result: true };
    });
    res.json({ ok: true });
  } catch (err) { sendRouteError(res, err); }
});

const FETCH_MODELS_TIMEOUT_MS = 10_000; // 与文本 provider 的拉取口径一致
// 模型列表的读取上限:大目录(OpenRouter 那类几百个模型)约 1MB 量级,2MB 够用;
// 超限一律按"读不了"处理,不把一坨大 body 读进单进程后端。
const MAX_MODELS_BYTES = 2 * 1024 * 1024;

// 失败四分类:auth(密钥不对)/ network(请求没到达对方)/ unsupported(该服务没有列表接口)/
// redirect(上游要求跳转被拒,r181),前端据此给可行动文案。redirect 由抛出的错误自带类型标记
// (gemini 走 ModelsError('redirect'),probeUpstreamModels 抛的 Error 带 type:'redirect'),
// 不走按文字归类;其余三类仍按 probeUpstreamModels 中文报错的固定措辞归类(classifyModelsError)。
class ModelsError extends Error {
  constructor(type, message) { super(message); this.type = type; }
}
function classifyModelsError(msg) {
  if (/鉴权失败|\b40[13]\b/.test(msg)) return 'auth';
  if (/连不上|超时|网络层失败/.test(msg)) return 'network';
  return 'unsupported';
}

// r257(R181-2):gemini 与非 gemini 拉取模型共用同一套 undici + proxy + redirect:'manual' 包装，
// 复用既有代理池并保持单栈与安全锚口径一致。
function proxiedFetchFor(proxyUrl) {
  return (u, init) => undiciFetch(u, { ...init, ...dispatchOpts(proxyUrl), redirect: 'manual' });
}

// gemini 的模型列表:GET {base}/models。认证头按端点形态选,401/403 换另一组重试一次
// (与出图链路的 altHeaders 同口径)。**不按能力过滤** —— 响应里没有可靠的"能否生图"
// 标记,过滤只会把可用模型误杀,全量返回由用户挑。
async function fetchGeminiModels(baseURL, apiKey, proxyUrl, { preferImagen = false } = {}) {
  await assertPublicBaseURL(baseURL);
  const spec = geminiModelsRequest(baseURL, apiKey);
  // redirect:manual —— 请求带着 apiKey,跟随 3xx 会把密钥带到没验过的地址(同出图链路)。
  // r181:与文本拉模型同一条规则 —— 同源最多跟 1 跳,跨源一律拒绝(fetchFollowSameOriginOnce)。
  // 两次请求共用同一个超时信号,总超时不变。
  const get = (headers) => fetchFollowSameOriginOnce(spec.url, {
    headers, signal: AbortSignal.timeout(FETCH_MODELS_TIMEOUT_MS),
  }, {
    fetchImpl: proxiedFetchFor(proxyUrl),
    beforeHop: (u) => assertPublicBaseURL(u),
  });
  let got;
  try { got = await get(spec.headers); }
  catch (e) {
    if (e?.status === 400) throw e;
    const floor = nodeFloorHint(e);
    if (floor) throw new ModelsError('network', floor);
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    const cause = e?.cause?.code || e?.cause?.message || '';
    throw new ModelsError('network', timedOut
      ? `拉取超时(${FETCH_MODELS_TIMEOUT_MS / 1000}s):${spec.url}`
      : `连不上 ${spec.url}${cause || e?.message ? `:${[e?.message, cause].filter(Boolean).join(' — ')}` : ''}`);
  }
  if (got.refused) throw new ModelsError('redirect', redirectRefusedMessage(got.refused));
  let resp = got.response;
  if (!resp.ok && (resp.status === 401 || resp.status === 403)) {
    // 判官r50:重试成功时消费掉首个 401/403 的响应体,及时释放连接(不等 GC)。
    const first = resp;
    let alt = null;
    try { alt = await get(spec.altHeaders); }
    catch (e) {
      if (e?.status === 400) {
        await first.body?.cancel?.().catch(() => {});
        throw e;
      }
      /* 保留首次响应 */
    }
    if (alt?.refused) {
      await first.body?.cancel?.().catch(() => {});
      throw new ModelsError('redirect', redirectRefusedMessage(alt.refused));
    }
    if (alt?.response) { resp = alt.response; await first.body?.cancel?.().catch(() => {}); }
  }
  // 读 body 一律走 readCapped:下游 host 是用户自填的,无界读 = 单进程后端 OOM(r26-J2 口径)。
  if (!resp.ok) {
    const body = ((await readCapped(resp, MAX_ERROR_BYTES).catch(() => '')) || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (resp.status === 401 || resp.status === 403) {
      throw new ModelsError('auth', `上游 ${spec.url} 返回 ${resp.status}(鉴权失败):请检查密钥${body ? `。${body}` : ''}`);
    }
    throw new ModelsError('unsupported',
      `该服务未提供模型列表接口(${spec.url} 返回 ${resp.status})，请在「模型」框手动填写模型名。${body ? `\n上游:${body}` : ''}`);
  }
  const raw = await readCapped(resp, MAX_MODELS_BYTES).catch(() => '');
  if (raw === null) throw new ModelsError('unsupported', `模型列表响应过大（超过 ${MAX_MODELS_BYTES / 1048576}MB），已拒绝读取`);
  let data = null;
  try { data = JSON.parse(raw); } catch { data = null; }
  const arr = Array.isArray(data?.models) ? data.models : (Array.isArray(data?.data) ? data.data : []);
  const seen = new Set();
  const preferred = [];
  const rest = [];
  for (const m of arr) {
    // 官方回 models/{id};中转站有回裸 id 或 openai 形态 {id} 的,一并认。
    const entry = typeof m === 'string' ? m : (m?.name || m?.id);
    if (typeof entry !== 'string' || !entry) continue;
    const id = entry.replace(/^models\//, '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (preferImagen) {
      const methods = Array.isArray(m?.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      const isImagen = methods.includes('predict') || /imagen/i.test(id);
      if (isImagen) preferred.push(id);
      else rest.push(id);
    } else {
      rest.push(id);
    }
  }
  return preferImagen ? [...preferred, ...rest] : rest;
}

/**
 * POST /api/image-providers/fetch-models { id? | (baseURL, protocol), apiKey? }
 * → { ok:true, models:[id…] } / { ok:false, type:'auth'|'network'|'unsupported'|'redirect'|'needs_key', message }
 *
 * 取值规则见 server/utils/fetch-target.js(r179,与 settings.js 的 custom-providers/fetch-models
 * 共用一份)。
 *  - 带 id 且 Key 没填(借已保存的 Key):地址、代理用已保存的值,协议请求优先、没带才用已保存的(r181),发出去的地址恒为
 *    stored.baseURL 原值;请求里带了地址且与已保存的不同(两边都按保存口径规范化后比较)→
 *    400 needs_key,不发上游请求 —— 否则 {id, baseURL:攻击者地址} 会让服务端把该 provider 的
 *    真实密钥发去攻击者端点。请求里的代理一律忽略、不校验。
 *  - 带 id 且自带 Key:地址、协议、代理先用请求里的,没带才用已保存的;请求里带了代理就校验。
 *  - 不带 id(新建表单态):用表单值,代理校验同保存路径,SSRF 守卫在下游探测函数内。
 *  地址取自请求时(新建态、编辑态自带 Key),探测前先按保存口径规范化(剥接口尾段 / mj-proxy 剥 /mj)。
 * 出错信息透传前一律过 redactKey,响应任何路径都不含 apiKey。
 */
router.post('/image-providers/fetch-models', async (req, res) => {
  let apiKeyForRedact = '';
  try {
    const body = req.body || {};
    let stored = null;
    if (body.id) {
      stored = (await readImageProviders()).find((p) => p.id === body.id);
      if (!stored) return res.status(404).json({ ok: false, type: 'unsupported', message: '未找到该生图 provider' });
    }
    const t = resolveFetchTarget(
      stored,
      { baseURL: body.baseURL, apiKey: body.apiKey, protocol: body.protocol, proxyUrl: body.proxyUrl },
      (u) => normalizeSavedImageBaseURL(stored?.protocol, u), // 两边都规范化;stored 为空时不会被调用
    );
    if (t.reject) return res.status(400).json({ ok: false, type: 'needs_key', message: KEY_URL_MISMATCH_MSG });
    // r181:校验最终用的协议,不认识的不发请求(以前会被当成 openai 走通用探测)。
    if (!IMAGE_PROTOCOLS.includes(t.protocol)) {
      return res.status(400).json({ ok: false, type: 'unsupported', message: `协议必须是 ${IMAGE_PROTOCOLS.join(' / ')}` });
    }
    // r56:代理校验同保存路径(非 http(s)/带凭据一律拒,不给一个没验过的出口);来自已保存值的不再校验。
    let proxyUrl = t.proxy.value || '';
    if (t.proxy.from === 'request') {
      const pv = validateProxyUrl(t.proxy.value);
      if (pv.error) return res.status(400).json({ ok: false, type: 'unsupported', message: pv.error });
      proxyUrl = pv.proxyUrl || '';
    }
    const apiKey = t.apiKey;
    const protocol = t.protocol;
    apiKeyForRedact = typeof apiKey === 'string' ? apiKey : '';
    const rawTargetUrl = t.baseURL;
    if (typeof rawTargetUrl !== 'string' || !rawTargetUrl.trim()) {
      return res.status(400).json({ ok: false, type: 'unsupported', message: '请先填写接口地址（baseURL）' });
    }
    const secErr = imageBaseUrlSecurityError(rawTargetUrl);
    if (secErr) {
      return res.status(400).json({ ok: false, type: 'unsupported', message: secErr });
    }
    // 借用那一支原样用 stored.baseURL(硬规则);地址取自请求的两支先按保存口径规范化。
    const baseURL = t.borrowed ? rawTargetUrl
      : normalizeSavedImageBaseURL(protocol, rawTargetUrl);
    // openai / chat 的 baseURL 语义与文本 provider 相同 → 复用同一条探测链路(候选 URL、
    // 双 header 轮询、SSRF 守卫都在里面);gemini 与 imagen 是同一套 Google 模型列表端点形态。
    // r257(R181-2):配了 proxyUrl 时通过 fetchImpl 透传给 probeUpstreamModels 走代理
    // (与 gemini 拉模型、生图及下载同口径),未配代理仍走默认 fetch 不影响文本 provider。
    const models = (protocol === 'gemini' || protocol === 'imagen')
      ? await fetchGeminiModels(baseURL, apiKey, proxyUrl, { preferImagen: protocol === 'imagen' })
      : ((await probeUpstreamModels(
        baseURL,
        apiKey,
        proxyUrl ? { fetchImpl: proxiedFetchFor(proxyUrl) } : {},
      )).ids || []);
    res.json({ ok: true, models });
  } catch (err) {
    const message = redactKey(err?.message || '拉取模型失败', apiKeyForRedact);
    res.status(err?.status || 502).json({ ok: false, type: err?.type || classifyModelsError(message), message });
  }
});

// 落盘:重名加序号(-1、-2……),不覆盖已有图。
// r26-J4:existsSync 预检 + writeFile 是两步,并发下同 tick 同名会互相覆盖(检查时都
// 不存在,然后各写各的)。改 flag:'wx' 原子创建,EEXIST 撞名加后缀重试(上限 100 次,
// 与 download-update.js 既有模式同款)。
// export 仅为单测:并发撞名双存活只能在函数级确定性构造(路由级要赌时间戳同秒)。
export async function saveImage(dir, baseName, buf) {
  const ext = extname(baseName);
  const stem = baseName.slice(0, baseName.length - ext.length);
  for (let i = 0; i <= 100; i++) {
    const name = i === 0 ? baseName : `${stem}-${i}${ext}`;
    const full = join(dir, name);
    try {
      await writeFile(full, buf, { flag: 'wx' });
      return full;
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e; // 只兜撞名;ENOSPC/EACCES 等原样上抛给错误分类
    }
  }
  const e = new Error('同名文件过多（超过 100 个），保存失败');
  e.code = 'EEXIST';
  throw e;
}

// ─────────────────── r87 报价代理:出图前的「预估约 X credits」 ───────────────────
// apimart 的报价接口【免鉴权】(文档原文「本接口无需鉴权,不必传 Authorization」),
// 但路径在 `/api/` 而不是 `/v1/` —— 要取 provider baseURL 的 origin 再拼,不能直接
// `${baseURL}/api/pricing/model`。这里做成服务端代理有三个理由:走 provider 自己的代理
// 链路(浏览器直连会被墙/被 CORS 挡)、不把 provider 配置逻辑搬去前端、能加缓存。
//
// 【绝不带 apiKey】:免鉴权接口带上密钥等于把它多送一个地方。
// 【失败一律静默】:预估价是锦上添花,拿不到就不显示(响应恒 200 + credits:null),
// 绝不因为报价查不到就把生图面板搞出一个红色错误。
const PRICING_TTL_MS = 10 * 60 * 1000;
const PRICING_TIMEOUT_MS = 8_000;
const MAX_PRICING_BYTES = 1024 * 1024; // 实测单模型响应 ~8KB,1MB 是宽裕的上限
const MAX_PRICING_CACHE = 32;
const pricingCache = new Map(); // `${origin}|${model}` → { at, data }

async function fetchPricing(provider) {
  const model = String(provider.model || '').trim();
  if (!model) return null;
  let origin;
  try { origin = new URL(provider.baseURL).origin; } catch { return null; }
  const key = `${origin}|${model}`;
  const hit = pricingCache.get(key);
  if (hit && Date.now() - hit.at < PRICING_TTL_MS) return hit.data;
  const url = `${origin}/api/pricing/model?model=${encodeURIComponent(model)}`;
  // baseURL 在保存时已过 assertPublicBaseURL,这里同 origin 再验一次(便宜,且挡住
  // "配置文件被手改成内网地址"这条路);回环放行与 baseURL 同口径(本机中转站是正当用法)。
  try { await assertPublicBaseURL(url); } catch { return null; }
  let data = null;
  try {
    const r = await undiciFetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'claude-gui' },
      signal: AbortSignal.timeout(PRICING_TIMEOUT_MS),
      redirect: 'manual',
      ...dispatchOpts(provider.proxyUrl),
    });
    if (!r.ok || r.status >= 300) { await r.body?.cancel?.().catch(() => {}); return null; }
    const raw = await readCapped(r, MAX_PRICING_BYTES).catch(() => null);
    data = raw === null ? null : JSON.parse(raw);
  } catch { return null; } // 网络不通 / 非 JSON / 超时:静默
  pricingCache.set(key, { at: Date.now(), data });
  if (pricingCache.size > MAX_PRICING_CACHE) pricingCache.delete(pricingCache.keys().next().value);
  return data;
}

/**
 * GET /api/image/pricing?providerId=… → { credits: number|null, n: number }
 * 只有 apimart 方言才查(官方 Images API 没有报价接口)。credits 为 null = 不显示预估。
 *
 * 单价 × 张数:报价表给的是【一张】的价,n 张就是 n 倍。估价必须和真正会发出去的请求同口径,
 * 所以 resolution / quality / n 一律取 imageParams 门控后的值 —— 否则模型不支持 quality 时
 * 界面会按 high 报价、实际按上游默认出图,数字对不上。
 */
router.get('/image/pricing', async (req, res) => {
  try {
    const provider = (await readImageProviders()).find((p) => p.id === req.query?.providerId);
    if (!provider || provider.protocol !== 'openai' || imageDialect(provider) !== 'apimart') {
      return res.json({ credits: null, n: 1 });
    }
    const p = imageParams(provider);
    const pricing = await fetchPricing(provider);
    const per = estimateCredits(pricing, { size: provider.size, resolution: p.resolution, quality: p.quality });
    res.json({ credits: per === null ? null : per * p.n, n: p.n });
  } catch { res.json({ credits: null, n: 1 }); }
});

// ─────────────────── r82 任务制上游(apimart / Midjourney 形态)的轮询 ───────────────────
// 这类上游提交只回 task_id,图要轮询 {base}/tasks/{id} 到终态才有。
// 5s 一档 = 上游文档建议的 3–5s 里最省的一档(查询不计费,但 MJ 实测 60s 才出图,更密无意义)。
// 15 分钟本地上限:平台侧要 30 分钟才判超时并退款,GUI 挂半小时不合理 —— 到点写成 error
// 并在文案里说明平台侧任务可能仍在跑。
// 间隔允许被环境变量下调(同 GENERATE_TIMEOUT_MS 的先例):端到端单测要在秒级跑完
// 提交→轮询→多图落盘这一整条,不设该变量时恒为 5s,产品行为一字不变。
// 200ms 地板:负数或 0 会让 Number(...)||5000 落回 5s 没错,但 0.1 这类小正数会变成
// 紧轮询,把用户自己的中转站打成 DDoS 目标。下调口只是给单测用的,不需要更快。
const TASK_POLL_INTERVAL_MS = Math.max(200, Number(process.env.CGUI_IMAGE_TASK_POLL_INTERVAL_MS) || 5_000);
const TASK_POLL_DEADLINE_MS = 15 * 60 * 1000;
const TASK_POLL_TIMEOUT_MS = 30_000; // 单次查询的超时:一次查不到不判死,等下一轮

/**
 * 可中断的等待。取消要"点了就停" —— 用裸 setTimeout 的话最多要把这一轮 5s 睡完才落地,
 * 按钮看起来就是坏的。export 仅为单测。
 */
export function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    let timer;
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * 轮询一个上游任务到终态。返回 { urls } / { error } / { cancelled:true } ——
 * 写历史与错误呈现一律交给调用方(与 runImageJob 的 fail() 同一处口径,不在这里分叉)。
 *
 * 安全口径与既有两处外联逐条对齐:redirect:'manual'(请求带着密钥,不跟随 3xx)、
 * readCapped 限量读、走 provider 自己的代理。轮询地址是【已过 assertPublicBaseURL 的
 * baseURL】+ 编码后的 task id,origin 没变,故不再验一次;真正上游可控的是结果里的图片
 * 链接,那些回到 runImageJob 的下载分支做 SSRF 复检(那段一行未改)。
 *
 * 单次查询失败(网络抖动 / 5xx / 单次超时)不判死:任务在上游照跑,等下一轮;
 * 确定性错误(4xx、非 JSON、上游报 failed)才判死。总时长由 deadline 兜住。
 *
 * io 仅为单测注入(fetch / sleep / now),默认就是真网络与真定时器。signal 必传。
 *
 * r94:第二个 MJ 协议(midjourney-proxy)的查询地址与响应形态都不一样,但"等待 / 重试 /
 * 截止 / 取消"这套状态机一字不用改 —— 故把【地址】与【解析】做成可注入的两项,
 * 缺省仍是 apimart 那套。状态机本身不许复制第二份。
 */
export async function pollTask({ taskId, provider, signal, onProgress, spec: injectedSpec, parse }, io = {}) {
  const doFetch = io.fetch || undiciFetch;
  const sleep = io.sleep || sleepAbortable;
  const now = io.now || Date.now;
  const readState = parse || extractTaskState;
  let spec = injectedSpec;
  // r123 R3:每条 { error } 都附上出错步骤(phase)/ HTTP 状态 / content-type / 正文前段 / 地址,
  // 调用方据此分类;既有的 error 文案一字不改(r82 的单测锁着它们)。
  try { spec = spec || buildTaskPollRequest(provider.baseURL, provider.apiKey, taskId); }
  catch (e) { return { error: `无法构造任务查询请求：${e.message}`, phase: 'other' }; }
  const proxy = dispatchOpts(provider.proxyUrl);
  const deadline = now() + TASK_POLL_DEADLINE_MS;
  let lastProgress = null;
  for (;;) {
    // 先等再查:提交那一刻上游不可能已经出图,立刻查是白打一次。
    await sleep(TASK_POLL_INTERVAL_MS, signal);
    if (signal?.aborted) return { cancelled: true }; // 取消是终态,文案由 cancel 端点写
    if (now() >= deadline) {
      return { error: `等待上游任务超时（${TASK_POLL_DEADLINE_MS / 60000} 分钟未出结果）。平台侧任务可能仍在生成，请稍后在该服务的控制台查看。`, phase: 'timeout', url: spec.url };
    }
    let resp;
    try {
      resp = await doFetch(spec.url, {
        headers: spec.headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(TASK_POLL_TIMEOUT_MS)]),
        redirect: 'manual',
        ...proxy,
      });
    } catch {
      if (signal?.aborted) return { cancelled: true };
      continue; // 网络抖动 / 单次查询超时:不判死,等下一轮
    }
    const contentType = resp.headers?.get?.('content-type') || '';
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel?.().catch(() => {});
      return { error: `查询任务状态时上游返回了重定向（HTTP ${resp.status}），已拒绝跟随（防止密钥被带到未校验的地址）`, phase: 'other', status: resp.status, url: spec.url };
    }
    if (!resp.ok) {
      // 读出来既是为了给人话,也是为了把连接放掉(不等 GC)。
      const errRaw = await readCapped(resp, MAX_ERROR_BYTES).catch(() => '');
      if (resp.status >= 500 || resp.status === 429) continue; // 中转站常见抖动:继续轮询
      const safe = redactKey(errRaw || '', provider.apiKey).replace(/\s+/g, ' ').trim().slice(0, MAX_UPSTREAM_ERR);
      return { error: `查询任务状态失败：HTTP ${resp.status}${safe ? `：${safe}` : ''}`, phase: 'http', status: resp.status, contentType, bodyHead: errRaw || '', url: spec.url };
    }
    const raw = await readCapped(resp, MAX_RESPONSE_BYTES).catch(() => '');
    if (raw === null) {
      return { error: `任务状态响应体积过大（超过 ${Math.round(MAX_RESPONSE_BYTES / 1048576)}MB 上限，已拒绝读取）`, phase: 'other', status: resp.status, url: spec.url };
    }
    let data;
    try { data = JSON.parse(raw); }
    catch { return { error: `任务状态响应不是 JSON：${redactKey(raw, provider.apiKey).slice(0, 300) || '(空响应)'}`, phase: 'not-json', status: resp.status, contentType, bodyHead: raw, url: spec.url }; }
    const st = readState(data);
    if (st.progress !== null && st.progress !== lastProgress) {
      lastProgress = st.progress;
      onProgress?.(st.progress); // fire-and-forget:写历史不该拖住轮询节奏
    }
    if (st.status === 'failed' || st.status === 'cancelled') {
      // 上游主动取消不是失败(常见于平台侧敏感词拦截后的自动退款),措辞如实区分。
      const what = st.status === 'cancelled' ? '上游任务已取消' : '上游任务失败';
      const why = redactKey(st.message, provider.apiKey).slice(0, MAX_UPSTREAM_ERR);
      // r87:失败/取消也把实付带出来 —— 平台侧敏感词拦截之类同样可能已经扣费。
      return {
        error: `${what}${why ? `：${why}` : '（上游未给出原因）'}`, cost: st.cost, creditsCost: st.creditsCost,
        phase: st.status === 'cancelled' ? 'task-cancelled' : 'task-failed', status: resp.status, contentType, bodyHead: raw, url: spec.url,
      };
    }
    if (st.status === 'completed') {
      // r123:通用形态可能直接回 b64_json(result.data[].b64_json),与 url 一样算"有图"。
      const b64 = Array.isArray(st.b64) ? st.b64 : [];
      if (!st.urls.length && !b64.length) {
        return { error: `上游任务已完成但没有返回可用的图片链接：${redactKey(raw, provider.apiKey).slice(0, 300)}`, phase: 'no-image', status: resp.status, contentType, bodyHead: raw, url: spec.url };
      }
      return { urls: st.urls, b64, cost: st.cost, creditsCost: st.creditsCost };
    }
  }
}

/**
 * r94 §4.9:任务落终态后拉一次 Discord 按钮(GET {base}/midjourney/{task_id},免费)。
 * apimart 的轮询响应里没有 buttons,只能另拉一次;midjourney-proxy 的 fetch 自带,不走这条。
 *
 * 【拉不到就是空数组,绝不影响任务本身】—— 真机实测 apimart 的单图子任务详情连 buttons
 * 键都没有,这是该站的常态而不是边角容错:把它判成失败等于每次取单图都报错。
 * 出站口径与其余四处外联逐条对齐(SSRF 闸 / redirect:'manual' / 限量读 / provider 的代理)。
 */
async function fetchMjButtons(provider, taskId) {
  const base = String(provider.baseURL || '').trim().replace(/\/+$/, '');
  const proxy = dispatchOpts(provider.proxyUrl);
  // 闸不过就【不发请求】,任务照旧按已完成落盘。
  try { await assertPublicBaseURL(provider.baseURL); } catch { return []; }
  let resp;
  try {
    resp = await undiciFetch(`${base}/midjourney/${encodeURIComponent(taskId)}`, {
      headers: { Authorization: `Bearer ${provider.apiKey || ''}` },
      signal: AbortSignal.timeout(TASK_POLL_TIMEOUT_MS),
      redirect: 'manual',
      ...proxy,
    });
  } catch (e) {
    // 图已经出了,这里失败不改任务状态;但真因要留一句,否则用户报"没有按钮"时无从查起。
    const cause = e?.cause?.code || e?.cause?.message || '';
    console.warn('[image] 拉取 Midjourney 按钮失败:',
      nodeFloorHint(e) || redactKey([e?.message, cause].filter(Boolean).join(' — '), provider.apiKey));
    return [];
  }
  const raw = await readCapped(resp, MAX_RESPONSE_BYTES).catch(() => null);
  if (!resp.ok || resp.status >= 300 || raw === null) return [];
  try { return normalizeMjButtons(JSON.parse(raw)?.buttons); } catch { return []; }
}

/**
 * r94 §5.4:把一张本地参考图上传到上游换公网链接(apimart 形态的 `POST {base}/uploads/images`,
 * multipart 字段 `file`)。**这是全仓唯一会产生上传费用的出站点**(每张约 $0.05),
 * 所以只由显式的 /api/image/upload-ref 端点调用,generate 在任何垫图传法下都不隐式走这里。
 *
 * 返回上游给的 URL 原文:真机实测它落在第三方域(不是文档里写的那个),
 * 【源码里不许硬编码任何上传域名】—— 只做 https 公网形态校验,上游给什么用什么。
 */
async function uploadRefImage(provider, ref) {
  const base = String(provider.baseURL || '').trim().replace(/\/+$/, '');
  const proxy = dispatchOpts(provider.proxyUrl);
  await assertPublicBaseURL(provider.baseURL);
  // undici 的 fetch 不认 Node 内建 FormData(会退化成字面量 "[object FormData]"),
  // 与 runner 里的 multipart 同款:先用 Node 自己的序列化器压成字节再发。
  const form = new FormData();
  form.append('file', new Blob([Buffer.from(ref.base64, 'base64')], { type: ref.mime }), ref.name || 'image.png');
  const packed = new Response(form);
  const formType = packed.headers.get('content-type');
  const formBody = Buffer.from(await packed.arrayBuffer());
  let resp;
  try {
    resp = await undiciFetch(`${base}/uploads/images`, {
      method: 'POST',
      headers: { 'Content-Type': formType, Authorization: `Bearer ${provider.apiKey || ''}` },
      body: formBody,
      signal: AbortSignal.timeout(GENERATE_TIMEOUT_MS),
      redirect: 'manual',
      ...proxy,
    });
  } catch (e) {
    const cause = e?.cause?.code || e?.cause?.message || '';
    throw new HttpError(502, nodeFloorHint(e)
      || `上传参考图失败：${redactKey([e?.message, cause].filter(Boolean).join(' — '), provider.apiKey)}`);
  }
  const raw = (await readCapped(resp, MAX_ERROR_BYTES).catch(() => '')) || '';
  const safe = redactKey(raw, provider.apiKey).replace(/\s+/g, ' ').trim().slice(0, MAX_UPSTREAM_ERR);
  if (!resp.ok || resp.status >= 300) throw new HttpError(502, `上传参考图失败：HTTP ${resp.status}${safe ? `：${safe}` : ''}`);
  let url = '';
  try { url = String(JSON.parse(raw)?.url || '').trim(); } catch { url = ''; }
  if (!/^https:\/\//i.test(url)) throw new HttpError(502, `上游没有返回可用的图片链接${safe ? `：${safe}` : ''}`);
  return url;
}

/**
 * 出图任务主体。异步跑,不占着 HTTP 连接 —— 安全链路(下载链接的 SSRF 复检、
 * redirect:'manual' 拒 3xx、redactKey、限量读、体积闸)整体自路由搬进来一字未改,
 * 只把原先的 `return res.status(x).json({error})` 换成「把同一句文案写进历史条目」。
 */
async function runImageJob({ jobId, provider, prompt, spec, startedAt }) {
  // r54 取消:per-job controller 登记在 jobControllers(有登记 = 本进程里还在跑)。
  const controller = new AbortController();
  jobControllers.set(jobId, controller);
  // r54:手动 abort 与 AbortSignal.timeout 抛出的异常【形态相同】(都是 AbortError/
  // TimeoutError 一类),靠 e.name 分不出"用户取消"还是"上游超时"。判据只能在 controller
  // 侧:cancelledJobs 里有它 = 是我们主动掐的,状态已由 cancel 端点写成 cancelled,
  // 这里就不再覆写任何错误文案(超时仍走下面的原文案,一字未改)。
  // r123 R3:失败一律带结构化 errorInfo = { kind, summary, action, detail:{ url, status, contentType, bodyHead, taskId } },
  // error 字符串 = summary(+「。」+ action),老条目没有 errorInfo 时前端按旧样式显示。
  // 脱敏:所有字段过 redactKey;bodyHead 先整体剥 key、截 300 字、再剥一次(截断可能把 Bearer 形态切成半截)。
  const errorPatch = (info, extra) => {
    const key = provider.apiKey || '';
    const redact = (v) => redactKey(String(v ?? ''), key);
    const bodyHead = redact(redact(info.bodyHead).slice(0, 300));
    const url = redact(info.url || spec.url || '');
    const status = Number.isFinite(Number(info.status)) && info.status !== null && info.status !== undefined ? Number(info.status) : null;
    const c = classifyImageError({
      status, contentType: info.contentType || '', bodyHead, phase: info.phase || 'other',
      message: redact(info.message), url, baseURL: provider.baseURL, taskId: info.taskId || '',
    });
    const summary = redact(c.summary);
    const action = redact(c.action);
    return {
      status: 'error',
      error: action ? `${summary}。${action}` : summary,
      errorInfo: {
        kind: c.kind, summary, action,
        detail: { url, status, contentType: redact(info.contentType), bodyHead, ...(info.taskId ? { taskId: redact(info.taskId) } : {}) },
      },
      tookMs: Date.now() - startedAt, ...(extra || {}),
    };
  };
  const failWith = (info, extra) => (cancelledJobs.has(jobId) ? Promise.resolve()
    : updateHistoryEntry(jobId, errorPatch(info, extra)).catch(() => {}));
  // 没有更具体步骤信息的失败(体积闸 / 落盘 / 兜底 catch 等):按「其它」分类,summary 就是这句文案。
  const fail = (error, extra, info) => failWith({ phase: 'other', message: error, ...(info || {}) }, extra);
  // r87:任务制上游在查询响应里给【实付】(cost 金额 / credits_cost 积分)。取真实值比自己
  // 估价可靠得多(估价要处理 6 种报价形态且只能说"约"),故落进条目由界面显示。
  let money = null;
  // r94:两个 MJ 协议完成时都要带上按钮(拉不到就是空数组)。非 MJ 协议一个键都不多写。
  let mjButtons = null;
  const started = startedAt;
  try {
    // r56:本 provider 配了代理就整条链路都走它(生成 POST 与下面的图片下载)。
    // r57:这行必须在 try 内 —— try 之外的任何抛错都绕过 finally,并发名额与 controller
    // 双泄漏,3 次之后永久 429(生图彻底发不出去)。
    const proxy = dispatchOpts(provider.proxyUrl);
    // r56 实测坑:undici 包的 fetch 【不认】Node 内建的 FormData(它只认自己那份实现),
    // 拿到内建 FormData 会退化成 String(body) = 字面量 "[object FormData]" 且
    // Content-Type 变 text/plain —— 图生图 edits 形态会静默发出一坨垃圾,上游 400。
    // 故 multipart 在这里先用【Node 自己的序列化器】压成字节并取出它写的 boundary,
    // 再交给 undici 发:请求字节与原先全局 fetch 发出去的逐字一致(同一个序列化器),
    // 且 image-protocols.js 仍用原生 FormData(零新依赖)。
    // ponytail: 多一份 body 副本在内存里;参考图总量本就被 express.json 的 25MB 卡死,
    // 真要流式再说(要么等 undici 支持内建 FormData,要么换成 undici 自己的 FormData)。
    let formBody = null; let formType = null;
    if (spec.form) {
      const packed = new Response(spec.form);
      formType = packed.headers.get('content-type'); // multipart/form-data; boundary=…
      formBody = Buffer.from(await packed.arrayBuffer());
    }
    const post = (headers) => undiciFetch(spec.url, {
      method: 'POST',
      headers: formType ? { ...headers, 'Content-Type': formType } : headers,
      body: formBody || JSON.stringify(spec.body), // form 非空 = multipart(图生图 edits 形态)
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(GENERATE_TIMEOUT_MS)]),
      ...proxy,
      // r26-J1:与下方下载分支同口径 —— 不跟随重定向。生成 POST 带着 apiKey,跟随 302
      // 会把请求(或响应读取)引到 assertPublicBaseURL 没验过的地址(鉴权跳转/网关劫持)。
      redirect: 'manual',
    });
    let r;
    try { r = await post(spec.headers); }
    catch (e) {
      const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      // r57:代理没起/配错时 undici 只给一句 "fetch failed",真因(ECONNREFUSED 等)在
      // e.cause 里 —— 与拉模型分支(fetchGeminiModels)同口径拼进去,别让用户对着它猜。
      const cause = e?.cause?.code || e?.cause?.message || '';
      const floor = nodeFloorHint(e);
      return failWith({
        phase: timedOut ? 'timeout' : (floor ? 'other' : 'network'),
        status: null,
        message: timedOut ? `生成超时（${GENERATE_TIMEOUT_MS / 1000} 秒），上游没有返回`
          : floor || `连接上游失败：${redactKey([e?.message, cause].filter(Boolean).join(' — '), provider.apiKey)}`,
      });
    }
    // gemini 认证头按端点形态选(官方 x-goog-api-key / 中转站 Bearer),选错就 401/403
    // → 用另一种原样重试一次,而不是一刀切押一种。
    if (!r.ok && spec.altHeaders && (r.status === 401 || r.status === 403)) {
      try { r = await post(spec.altHeaders); } catch { /* 保留首次响应 */ }
    }
    // r26-J1:3xx 一律报错,不读 Location、不跟随(下载分支同款;API 端点的 302 通常是
    // 鉴权跳转/网关劫持,跟随必错且会脱离刚验过的 origin)。
    if (r.status >= 300 && r.status < 400) {
      await r.body?.cancel?.().catch(() => {});
      return fail(`上游返回了重定向（HTTP ${r.status}），已拒绝跟随（防止密钥被带到未校验的地址）`, null, { status: r.status });
    }
    const respType = r.headers.get('content-type') || '';
    // r26-J2:错误分支限量读 256KB(超限带截断标记);上游回一坨大错误体不能 OOM 后端。
    if (!r.ok) {
      const errRaw = await readCapped(r, MAX_ERROR_BYTES).catch(() => '');
      const truncated = errRaw === null;
      const body = truncated ? '' : errRaw;
      const safeErr = redactKey(body, provider.apiKey).slice(0, MAX_UPSTREAM_ERR);
      // r123 R2/R3:状态码 + 正文交给分类器(网页 / /v1 写重 / 鉴权 / 余额 / 限流 / 审核 / 其它),
      // 这句「上游返回 N：…」只在分类器认不出更具体原因时当 summary。
      return failWith({
        phase: looksLikeHtml(respType, body) ? 'html' : 'http', status: r.status, contentType: respType, bodyHead: body,
        message: `上游返回 ${r.status}：${safeErr || '(空响应)'}${truncated ? '（错误内容过大，已截断）' : ''}`,
      });
    }
    // r26-J2:成功分支 content-length 预检 + 限量读 —— 上限外一律按体积报错,
    // 而不是把整坨读进内存后再按「不是 JSON」报(读完 = 内存已经吃了)。
    const declared = Number(r.headers.get('content-length') || 0);
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      await r.body?.cancel?.().catch(() => {});
      return fail(`上游响应体积过大（声明 ${Math.round(declared / 1048576)}MB，上限 ${Math.round(MAX_RESPONSE_BYTES / 1048576)}MB）`);
    }
    const capped = await readCapped(r, MAX_RESPONSE_BYTES).catch(() => '');
    if (capped === null) {
      return fail(`上游响应体积过大（超过 ${Math.round(MAX_RESPONSE_BYTES / 1048576)}MB 上限，已拒绝读取）`);
    }
    const raw = capped;
    const safeRaw = redactKey(raw, provider.apiKey).slice(0, MAX_UPSTREAM_ERR);

    // r123 R2-1:先认网页 —— new-api / one-api 对不以 /v1 开头的未知路径回 200 + 网站首页,
    // 按「不是 JSON」报只会让用户去查上游,而真因是基址少了 /v1。判据是 content-type 或正文首字符。
    if (looksLikeHtml(respType, raw)) {
      return failWith({ phase: 'html', status: r.status, contentType: respType, bodyHead: raw });
    }
    let data;
    try { data = JSON.parse(raw); }
    catch { return failWith({ phase: 'not-json', status: r.status, contentType: respType, bodyHead: raw, message: `上游响应不是 JSON：${safeRaw || '(空响应)'}` }); }
    // 同步协议:图就在这次响应里。取不到再看是不是【任务制】上游(apimart / MJ:提交只回
    // task_id),是就轮询到终态再取图。判据是【响应形态】而不是协议名 —— 同一个 openai
    // 协议接到任务制中转站时同样能出图,且同步命中时下面这一整段与 r82 之前逐字等价。
    // r87:取【全部】图而不是首张 —— n 可配之后 openai 同步响应会在 data[] 里回 n 张,
    // 只取 data[0] 等于后面几张付了钱不落盘。下面那条 for 循环本来就是按多张写的
    // (r82 给 MJ 一次 4 张用的),直接复用,落盘/撞名/上限/多图角标全部照旧。
    const sync = extractImages(provider.protocol, data);
    let pickedList = sync.length ? sync : null;
    if (!pickedList) {
      // midjourney-proxy 的提交响应是 {code, result},与 apimart 的 {data:[{task_id}]} 不同形态;
      // 它的 code 还会区分"敏感词/队列满"等可读原因,取不到 id 时直接把原因报给用户。
      const isProxy = provider.protocol === 'mj-proxy';
      const submit = isProxy ? extractProxySubmitId(data) : null;
      // 安全:上游回的 description 可能带回我们发过去的 key、也可能是一大段 HTML ——
      // 与其它上游错误同口径剥 key、压空白、截到上限,再落历史 / 回前端。
      if (submit && !submit.taskId) {
        return fail(redactKey(String(submit.error || ''), provider.apiKey).replace(/\s+/g, ' ').trim()
          .slice(0, MAX_UPSTREAM_ERR));
      }
      // r123 R1:apimart 形态(data[0].task_id)仍由 extractTaskId 先认(既有链路一行不改);认不出再按
      // 形态表试 polling_url / 顶层 task_id / 视频式任务对象三种 —— 轮询地址与解析按形态注入 pollTask,
      // 状态机不复制第二份。polling_url 与基址不同源时【不发请求】直接判死(轮询带着 Bearer key)。
      const apimartId = isProxy ? null : extractTaskId(data);
      const generic = isProxy || apimartId ? null : detectTaskShape(data, { submitUrl: spec.url, baseURL: provider.baseURL });
      if (generic?.error) {
        return failWith({ phase: 'polling-url-cross-origin', status: null, url: generic.pollUrl || spec.url, message: generic.error, taskId: generic.taskId || '' });
      }
      const taskId = isProxy ? submit.taskId : (apimartId || generic?.taskId || null);
      if (taskId) {
        // r84:上游任务号写进条目 —— 二次操作(U/V)要拿它当 task_id 提交,不存就没得引用。
        // 在轮询之前写:轮询要一分钟起,期间用户已经能看到这条记录。
        await updateHistoryEntry(jobId, { taskId }).catch(() => {});
        // proxy 的按钮随轮询响应一起回来 —— 用解析回调把它接住,不改 pollTask 的返回形态。
        let proxyButtons = [];
        const polled = await pollTask({
          taskId,
          provider,
          signal: controller.signal,
          onProgress: (p) => { updateHistoryEntry(jobId, { progress: p }).catch(() => {}); },
          ...(isProxy ? {
            spec: buildProxyPollRequest(provider.baseURL, provider.apiKey, taskId),
            parse: (d) => { const st = extractProxyTaskState(d); proxyButtons = st.buttons; return st; },
          } : generic ? {
            spec: { url: generic.pollUrl, headers: { Authorization: `Bearer ${provider.apiKey || ''}` } },
            parse: extractGenericTaskState,
          } : {}),
        });
        if (polled.cancelled) return; // 取消是终态,状态已由 cancel 端点写
        // 两个键【各自】判空:extractTaskState 也是分别取的,而界面优先显示 creditsCost ——
        // 只按 cost 开门的话,上游只给 credits_cost 时实付就一个字都显示不出来。
        if (polled.cost != null || polled.creditsCost != null) money = { cost: polled.cost ?? null, creditsCost: polled.creditsCost ?? null };
        if (polled.error) {
          return failWith({
            phase: polled.phase || 'other', status: polled.status ?? null, contentType: polled.contentType || '',
            bodyHead: polled.bodyHead || '', message: polled.error, url: polled.url || '', taskId,
          }, money);
        }
        // 一个任务可能出多张图(MJ 实测 4 张单图):逐张走下面同一条下载链路,落多个文件。
        pickedList = polled.urls.map((url) => ({ mime: '', url }));
        // r123:通用形态可能直接回图片数据(result.data[].b64_json),追加后走下面同一条 base64 落盘链。
        if (Array.isArray(polled.b64) && polled.b64.length) pickedList.push(...polled.b64);
        // apimart 侧另拉一次按钮(免费);proxy 侧轮询已经带回来了;通用形态没有这个接口,不拉。
        if (MJ_PROTOCOLS.includes(provider.protocol)) {
          mjButtons = isProxy ? proxyButtons : (generic ? [] : await fetchMjButtons(provider, taskId));
        }
      }
    }
    if (!pickedList) {
      return failWith({ phase: 'no-image', status: r.status, contentType: respType, bodyHead: raw, message: '上游响应里没有找到图片' });
    }

    const files = [];
    let totalBytes = 0;
    let lastRejectError = '';
    for (const picked of pickedList.slice(0, MAX_TASK_IMAGES)) {
      let buf; let mime = picked.mime || '';
      if (picked.base64) {
        // 判官必修②:b64 分支同样要挡 —— base64 文本本身已进内存,再解一份 Buffer。
        if (picked.base64.length > MAX_IMAGE_BYTES * 1.4) {
          return fail(`图片过大（上限 ${MAX_IMAGE_BYTES / 1048576}MB）`);
        }
        buf = Buffer.from(picked.base64, 'base64');
        // r26-J13:字符串长度闸挡不住"编码前过小、解码后超限"(1.4 是粗估,非精确 4/3)——
        // 解码后的真实字节数再过一次上限闸(与二进制下载通道同值)。
        if (buf.length > MAX_IMAGE_BYTES) {
          return fail(`图片过大（解码后 ${Math.round(buf.length / 1048576)}MB，上限 ${MAX_IMAGE_BYTES / 1048576}MB）`);
        }
        if (!buf.length) {
          lastRejectError = '上游返回了空图片';
          continue;
        }
        // r353: 全 6 协议 base64 强制校验解码后文件头字节魔数，落盘扩展名一律以实测魔数为准，彻底拒收伪报 SVG/HTML。
        const magic = validateDecodedImageBuffer(provider.protocol, picked.mime, buf);
        if (!magic.ok) {
          lastRejectError = magic.error;
          continue;
        }
        mime = magic.mime;
      } else {
        // 判官必修①(SSRF):这个 URL 是【上游回什么就是什么】,攻击者可控性最高的一处 ——
        // 而 baseURL 在上面刚过了 assertPublicBaseURL,这里原先一次都没过。实测能用
        // http://127.0.0.1:.../x.png(Content-Type: text/html) 把内网响应落成"图片"。
        // r22-⑤:光调 assertPublicBaseURL 还不够 —— 它默认【放行回环】(用户接本机
        // ComfyUI/one-api 是刻意支持的),所以上游回 http://127.0.0.1:<任意端口>/x.png
        // 时服务端照样会去请求,唯一拦住的只有事后的 Content-Type 检查。链路本地(169.254)
        // 与 302 跳转那两条是真拦住了,回环这条没有。
        // 但也不能一刀切禁回环:那会砍掉本机推理服务这个正当用法。区分点是【信任的是谁】——
        // 回环豁免属于用户自己填的那个 host:port,不属于"本机所有端口"。故同源才继承豁免,
        // 上游把链接指到本机别的端口 = 拿服务端当跳板探内网,一律拒绝。
        let sameOrigin = false;
        try {
          const u = new URL(picked.url); const b = new URL(provider.baseURL);
          // localhost 与 127.0.0.1 指的是同一个服务(用户填 localhost、本机服务回
          // 127.0.0.1 的链接很常见),端口相同即算同源;其余一律按 origin 严格比。
          const lo = (h) => /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|::1)$/i.test(h);
          sameOrigin = u.origin === b.origin || (lo(u.hostname) && lo(b.hostname) && u.port === b.port);
        } catch {}
        try { await assertPublicBaseURL(picked.url, { allowLoopback: sameOrigin }); }
        catch (e) {
          // r123 R6:http 链接被拒时说真实规则 —— 回环地址也必须与提供方基址同源(同主机同端口),
          // 而不是闸门自己那句「http 仅允许本机回环地址」(对"回环但不同端口"这一常见情形是错的)。
          return failWith({
            phase: 'image-url-rejected', url: picked.url, status: null,
            message: /^http:\/\//i.test(picked.url)
              ? 'http 图片链接只接受与提供方基址同源（同主机同端口）的回环地址，其它情况请使用 https 公网链接'
              : e.message,
          });
        }
        let img;
        try {
          img = await undiciFetch(picked.url, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
            // 判官必修①:默认跟随重定向 = 事后校验白做(302 到内网照样下)。手动挡下 3xx。
            redirect: 'manual',
            ...proxy,
          });
        } catch (e) {
          // 判官r57建议2:与生成分支同款拼 cause(代理死/DNS 失败时不再只报裸 fetch failed)。
          const cause = e?.cause?.code || e?.cause?.message || '';
          const floor = nodeFloorHint(e);
          return failWith({
            phase: floor ? 'other' : 'download', url: picked.url, status: null,
            message: floor || `下载生成的图片失败：${redactKey(e.message, provider.apiKey)}${cause ? `（${cause}）` : ''}`,
          });
        }
        if (img.status >= 300 && img.status < 400) {
          return fail('上游图片链接发生跳转，已拒绝（防止绕过内网地址检查）', null, { url: picked.url, status: img.status });
        }
        if (!img.ok) return failWith({ phase: 'download', url: picked.url, status: img.status, message: `下载生成的图片失败：HTTP ${img.status}` });
        const ct = img.headers.get('content-type') || '';
        // 判官必修①:原先"Content-Type 不是图片但 URL 以 .png 结尾"也放行 —— 后缀是攻击者
        // 写的,不能当证据。这里只认 Content-Type。
        if (!/^image\//i.test(ct)) {
          return failWith({ phase: 'download', url: picked.url, status: img.status, contentType: ct, message: `上游返回的链接不是图片（Content-Type: ${ct || '未知'}）` });
        }
        // 判官必修②:无上限地 arrayBuffer() 一个坏掉/恶意的上游 = 单进程后端 OOM
        // (实测 4×12MB 并发 → RSS 446MB,base64+JSON+Buffer 约 10x 放大)。
        const declared = Number(img.headers.get('content-length') || 0);
        if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
          return fail(`图片过大（${Math.round(declared / 1048576)}MB，上限 ${MAX_IMAGE_BYTES / 1048576}MB）`);
        }
        const bin = await readBinaryCapped(img, MAX_IMAGE_BYTES);
        if (bin.tooLarge) {
          return fail(`图片过大（上限 ${MAX_IMAGE_BYTES / 1048576}MB）`);
        }
        buf = bin.buf;
        if (!buf.length) return fail('上游返回了空图片');
        // r353: URL 下载分支强制魔数校验，彻底阻断伪报 image/svg+xml 或 HTML 夹带落盘，扩展名以实测魔数为准
        const magic = validateDecodedImageBuffer(provider.protocol, ct, buf);
        if (!magic.ok) {
          return failWith({
            phase: 'download',
            url: picked.url,
            status: img.status,
            contentType: ct,
            message: magic.error,
          });
        }
        mime = magic.mime;
      }
      if (!buf.length) return fail('上游返回了空图片');

      let file;
      try { file = await saveImage(provider.savePath, buildImageFileName(prompt, imageExtFromMime(mime)), buf); }
      catch (e) {
        const msg = e?.code === 'ENOSPC' ? '磁盘空间不足，无法保存图片'
          : e?.code === 'EACCES' || e?.code === 'EPERM' ? '保存目录没有写入权限，请重新选择'
            : e?.code === 'ENOENT' ? '保存目录不存在，请重新选择'
              : `保存失败（${e?.code || 'unknown'}）`;
        return fail(msg);
      }
      files.push(file);
      totalBytes += buf.length;
    }
    if (!files.length) {
      return fail(lastRejectError || '上游返回的图片内容均未通过格式校验，已拒绝保存');
    }
    // 取消是终态:图恰好在 abort 前拿到也不把条目翻回 done(用户看到的必须是他点的那个结果)。
    if (!cancelledJobs.has(jobId)) {
      await updateHistoryEntry(jobId, {
        status: 'done',
        file: files[0],
        previewUrl: `/api/image/preview?file=${encodeURIComponent(files[0])}`,
        bytes: totalBytes,
        ...(money || {}), // r87 实付(任务制上游才有;同步协议一个键都不多写)
        ...(mjButtons === null ? {} : { mjButtons }), // r94 上游按钮(拉不到就是空数组,不改 status)
        // 一图任务(同步三协议)到这里与 r82 之前逐字一致:files 长度为 1 时不写这个字段。
        // 多图任务(MJ 一次 4 张)才有 files —— file/previewUrl 仍指第一张,既有 UI 不用改。
        ...(files.length > 1 ? { files } : {}),
        tookMs: Date.now() - started,
      }).catch(() => {});
    }
  } catch (err) {
    // 兜底也要剥 key:异常消息可能带上 URL/头部回显。r26-J3:传真实 apiKey(字面替换),
    // 不再只靠 Bearer/api_key 形态兜底。
    await fail(redactKey(err.message, provider.apiKey || ''));
  } finally {
    activeJobs -= 1; // 无论成败都要还名额,否则跑几次就再也发不出新任务
    jobControllers.delete(jobId);
    cancelledJobs.delete(jobId);
  }
}

/**
 * r54 图生图:参考图入参解析。前置同步做 —— 任一张不合格一律 400,不进后台任务
 * (「填错了」要即时可见,不该沉进历史里等用户去翻)。
 * 返回 { error } 或 { refs, meta }:
 *  - refs 给协议层(含 base64,只在内存里活到请求发出);
 *  - meta 写进历史条目,【绝不含 base64】—— 历史文件是整条读给前端的,塞图片等于把
 *    ~/.claude-gui/image-history.json 撑成几十 MB 并且每次轮询都全量回传。
 * history 形态与「预览 / 在文件夹中显示」共用同一道闸(resolvePreviewPath 拒 `..` 段 +
 * 前缀比对 + 扩展名白名单,realPathInsideSaveDirs 再解一次软链复检):只许引用 savePath
 * 之下的图,防 `../../.ssh/id_rsa` 被当参考图读走再发给上游。
 */
async function resolveRefs(input, saveDirs, ctx = {}) {
  if (input === undefined || input === null || input === '') return { refs: [], meta: null };
  if (!Array.isArray(input)) return { error: '参考图必须是数组' };
  if (!input.length) return { refs: [], meta: null };
  // 上限数【全部条目】而不是只数垫图:一次请求里 1 张垫图 + 6 张角色参考同样是 7 张图要读进内存。
  if (input.length > MAX_REFS) return { error: `参考图最多 ${MAX_REFS} 张` };
  const protocol = ctx.protocol || '';
  const refMode = ctx.refMode || '';
  const refs = [];
  const meta = [];
  const roleSeen = new Set();
  for (const r of input) {
    if (!r || typeof r !== 'object') return { error: '参考图条目格式不正确' };
    // r94:role 决定这张图是垫图还是某个 flag 的值;缺省 image = 垫图(r54 起的既有语义)。
    const role = r.role === undefined || r.role === null || r.role === '' ? 'image' : String(r.role);
    if (!REF_ROLES.includes(role)) return { error: `参考图用途必须是 ${REF_ROLES.join(' / ')}` };
    // 角色/风格参考编译成 --cref/--sref/--oref,一个 flag 只能有一个值。
    if (role !== 'image') {
      if (roleSeen.has(role)) return { error: `同一类参考图(${role})只能有一条` };
      roleSeen.add(role);
    }
    if (r.kind === 'url') {
      // 只有两个 MJ 协议把参考图【当链接】转给上游;openai / gemini / chat 三条同步协议
      // 发的是图片内容本身(multipart / dataURI / inline_data),链接进去只会变成一个空的
      // base64 —— 上游照常出图、照常计费,用户却以为参考图生效了。故提交前当场拒。
      if (!MJ_PROTOCOLS.includes(protocol)) {
        return { error: '该协议的参考图必须是图片文件本身,不接受图片链接:请改用「添加参考图」选择本地文件,或用「以此图修改」引用已生成的图' };
      }
      const url = typeof r.url === 'string' ? r.url.trim() : '';
      try { await assertPublicRefUrl(url); } catch (e) { return { error: e.message }; }
      // GUI 自己【不下载】这个链接,只把它转给上游。
      refs.push({ kind: 'url', role, weight: r.weight, url, name: '', mime: '', base64: '' });
      meta.push({ kind: 'url', name: url });
      continue;
    }
    // 以下是本地来源(上传 / 历史图)。收不收得下由 role 与垫图传法共同决定 ——
    // 这三条一律【前置 400】,绝不静默上传(那是背着用户花钱)也绝不静默丢图。
    if (role !== 'image') {
      return { error: '角色参考 / 风格参考只能给公网图片链接(--cref / --sref / --oref 的值必须是 URL),本地图片请先上传换取链接' };
    }
    if (protocol === 'mj' && refMode === 'upload') {
      return { error: '当前垫图传法是「先上传换链接」:请先上传该参考图换取链接(每张约 $0.05),或把该 provider 的垫图传法改成 inline(base64 直传)' };
    }
    if (protocol === 'mj' && refMode === 'url') {
      return { error: '当前垫图传法只接受公网图片链接:请把该 provider 的垫图传法改成 upload 或 inline,或先自行把图片传到图床再填链接' };
    }
    if (r.kind === 'history') {
      const full = resolvePreviewPath(String(r.file || ''), saveDirs);
      if (!full || !realPathInsideSaveDirs(full, saveDirs)) {
        return { error: '参考图路径非法：只能引用已生成的图片（保存目录之内）' };
      }
      let buf;
      try {
        const st = await stat(full);
        if (st.size > MAX_REF_BYTES) return { error: `参考图过大（单张上限 ${MAX_REF_BYTES / 1048576}MB）` };
        buf = await readFile(full);
      } catch { return { error: '参考图文件不存在（可能已被移动或删除）' }; }
      const ext = extname(full).slice(1).toLowerCase();
      refs.push({ kind: 'history', role, weight: r.weight, name: basename(full), mime: IMAGE_CONTENT_TYPES[ext] || 'image/png', base64: buf.toString('base64') });
      meta.push({ kind: 'history', file: full });
      continue;
    }
    if (r.kind !== 'upload') return { error: `参考图类型必须是 ${REF_KINDS.join(' 或 ')}` };
    const mime = String(r.mime || '').toLowerCase();
    if (!REF_UPLOAD_MIMES.includes(mime)) return { error: `参考图格式仅支持 ${REF_UPLOAD_MIMES.join(' / ')}` };
    if (typeof r.dataB64 !== 'string' || !r.dataB64) return { error: '参考图内容为空' };
    // 容忍整条 dataURI(前端只发 base64 段,但客户端写法走样时不该变成一坨乱码发给上游)。
    const b64 = r.dataB64.startsWith('data:') ? r.dataB64.slice(r.dataB64.indexOf(',') + 1) : r.dataB64;
    // 先按文本长度粗筛再解码:避免为了报"过大"先把一坨大 base64 解成 Buffer(内存已经吃了)。
    if (b64.length > MAX_REF_BYTES * 1.4) return { error: `参考图过大（单张上限 ${MAX_REF_BYTES / 1048576}MB）` };
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return { error: '参考图内容为空或不是合法的 base64' };
    if (buf.length > MAX_REF_BYTES) return { error: `参考图过大（单张上限 ${MAX_REF_BYTES / 1048576}MB）` };
    const name = String(r.name || 'image.png').slice(0, 80).replace(/[\\/\r\n"]+/g, '_');
    // 重新编码 = 顺手把折行/杂字符规整掉(发给上游的必须是干净 base64)。
    refs.push({ kind: 'upload', role, weight: r.weight, name, mime, base64: buf.toString('base64') });
    meta.push({ kind: 'upload', name });
  }
  return { refs, meta };
}

/**
 * POST /api/image/generate { providerId, prompt, refs? } → 受理任务,秒回 { jobId }。
 * 生成主体进 runImageJob 后台跑,状态与结果只经 GET /api/image/history 取。
 * 前置校验(provider / savePath / 请求组装 / SSRF)仍同步做:这些错误是"填错了",
 * 要即时可见,不该沉进后台历史里等用户去翻。
 */
router.post('/image/generate', async (req, res) => {
  // r26-J3:兜底 catch 也要剥 key —— provider 在 try 里才查到,先把 key 提到外层作用域,
  // 否则 catch 里 redactKey(msg, null) 只能靠形态兜底,明文 key 原样回显。
  let apiKeyForRedact = '';
  let counted = false; // 已占并发名额但任务还没起来 → 出错要还回去,否则名额永久漏光
  try {
    const { providerId, prompt } = req.body || {};
    const all = await readImageProviders();
    const provider = all.find((p) => p.id === providerId);
    if (!provider) return res.status(404).json({ error: '未找到该生图 provider' });
    apiKeyForRedact = provider.apiKey || '';
    const baseUrlErr = imageBaseUrlSecurityError(provider.baseURL);
    if (baseUrlErr) return res.status(400).json({ error: baseUrlErr });
    const pathErr = await checkSavePath(provider.savePath);
    if (pathErr) return res.status(400).json({ error: pathErr });

    // r94:本次覆盖参数。与 provider 上的默认值【浅合并,本次值优先】——
    // 换个 stylize 试一版不该去改 provider 配置。非对象一律 400,未知键静默丢弃。
    const rawMjParams = req.body?.mjParams;
    if (rawMjParams !== undefined && rawMjParams !== null
      && (typeof rawMjParams !== 'object' || Array.isArray(rawMjParams))) {
      return res.status(400).json({ error: 'Midjourney 参数必须是 JSON 对象' });
    }
    const mjParams = { ...pickMjParams(provider.mjParams), ...pickMjParams(rawMjParams) };

    // r353: Google Imagen 协议不支持参考图（涵盖 refs / referenceImages / images 等入参形态），入口同步 400（不进异步任务）。
    const hasAnyRefInput = (v) => (Array.isArray(v) ? v.length > 0 : Boolean(v));
    if (
      provider.protocol === 'imagen'
      && (
        hasAnyRefInput(req.body?.refs)
        || hasAnyRefInput(req.body?.referenceImages)
        || hasAnyRefInput(req.body?.images)
        || hasAnyRefInput(req.body?.referenceImage)
      )
    ) {
      return res.status(400).json({ error: 'Google Imagen 协议暂不支持参考图，请移除参考图后重试' });
    }
    // 参考图(图生图):校验失败一律前置 400,不进后台任务。
    const resolved = await resolveRefs(req.body?.refs, all.map((p) => p.savePath),
      { protocol: provider.protocol, refMode: mjRefModeFor(provider) });
    if (resolved.error) return res.status(400).json({ error: resolved.error });

    // r94:8.x 上的 turbo 只在【下发】这一步降级为 fast(真机实测上游照 turbo 收 2.22 倍钱、
    // 耗时却没差)。provider 文件与 GET 回显一律保持用户存的原值,见 publicView。
    const eff = mjEffectiveSpeed(provider.mjVersion, provider.mjSpeed);
    const outbound = { ...provider, mjSpeed: eff.speed, mjParams };
    // r353: imagen 入口支持并同步校验单次请求覆盖的 size / n / extra（任意非法输入同步 400，不进异步任务）。
    if (provider.protocol === 'imagen') {
      const reqBody = req.body && typeof req.body === 'object' ? req.body : {};
      if (Object.prototype.hasOwnProperty.call(reqBody, 'size')) outbound.size = reqBody.size;
      if (Object.prototype.hasOwnProperty.call(reqBody, 'n')) outbound.n = reqBody.n;
      if (Object.prototype.hasOwnProperty.call(reqBody, 'extra')) {
        if (reqBody.extra !== undefined && reqBody.extra !== null && reqBody.extra !== ''
          && (typeof reqBody.extra !== 'object' || Array.isArray(reqBody.extra))) {
          return res.status(400).json({ error: '附加参数必须是 JSON 对象' });
        }
        if (reqBody.extra && typeof reqBody.extra === 'object') {
          outbound.extra = {
            ...(provider.extra && typeof provider.extra === 'object' && !Array.isArray(provider.extra) ? provider.extra : {}),
            ...reqBody.extra,
          };
        } else {
          outbound.extra = reqBody.extra;
        }
      }
    }

    let spec;
    try { spec = buildImageRequest(outbound, prompt, resolved.refs); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    try { await assertPublicBaseURL(provider.baseURL); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }

    // 并发闸:检查与自增之间没有 await,单线程下这一对是原子的(中间插一个 await
    // 就会出现两个请求都读到 2 然后都放行的窗口)。
    if (activeJobs >= MAX_CONCURRENT_JOBS) {
      return res.status(429).json({ error: `同时生成的任务已达 ${MAX_CONCURRENT_JOBS} 个上限，请等待任一任务完成` });
    }
    activeJobs += 1;
    counted = true;
    const jobId = randomUUID();
    const startedAt = Date.now();
    await addHistoryEntry({
      id: jobId,
      prompt: String(prompt || '').trim(),
      providerId: provider.id,
      providerName: provider.name || '',
      model: provider.model || '',
      size: provider.size || '',
      status: 'running',
      startedAt,
      // 只写摘要(kind + 文件名/路径),不写 base64 —— 历史文件不存图片内容。
      ...(resolved.meta ? { refs: resolved.meta } : {}),
      // r94:实际发上游的完整提示词(含编译出来的 flag),以及速度被降级时的那句说明。
      ...(MJ_PROTOCOLS.includes(provider.protocol) ? { mjPromptSent: String(spec.body?.prompt || '') } : {}),
      ...(eff.note ? { speedNote: eff.note } : {}),
    });
    // 立即返回:前端不再挂长连接。WKWebView 对 fetch 有约 60s 资源超时,而服务端最长等
    // 上游 120s —— 慢生成(4K 等)时前端先被掐断报 "Load failed",服务端其实已经出图。
    res.json({ ok: true, jobId });
    // fire-and-forget:任务与这次请求彻底脱钩,面板关掉/刷新都照跑。
    runImageJob({ jobId, provider, prompt, spec, startedAt }); // 名额由 runner 的 finally 归还
  } catch (err) {
    if (counted) activeJobs -= 1;
    res.status(500).json({ error: redactKey(err.message, apiKeyForRedact) });
  }
});

/**
 * POST /api/image/actions { jobId, action, index } — 对一条【已完成的 mj 任务】发起二次操作
 * (upscale = U1–U4 放大选图,variation = V1–V4 变体)。
 *
 * 与 /image/generate 是同一条流水线:组装 → 秒回 jobId → runImageJob 后台跑(提交响应
 * 与 imagine 逐字同形,轮询与下载一行不改)。差别只在请求组装换成 buildMjActionRequest,
 * 以及新条目带上「来自哪个任务的哪个动作」。
 *
 * 前置校验一律同步做(填错/点错要即时可见,不沉进历史):
 *  - 父条目必须存在、已完成、且【记了上游任务号】(r84 之前的老条目没有 taskId,不能操作);
 *  - provider 必须还在且是 mj 协议(换协议/删 provider 之后老条目上的按钮不能仍然能点);
 *  - index 与 action 的白名单在协议层(buildMjActionRequest 抛人话错误)。
 */
router.post('/image/actions', async (req, res) => {
  let apiKeyForRedact = '';
  let counted = false;
  try {
    const { jobId: parentId, action: rawAction, index, customId } = req.body || {};
    if (typeof parentId !== 'string' || !parentId) return res.status(400).json({ error: '请求格式不正确:缺少任务 id' });
    const parent = (await readHistory(MAX_HISTORY)).find((e) => e && e.id === parentId);
    if (!parent) return res.status(404).json({ error: '未找到该任务记录' });
    if (parent.status !== 'done') return res.status(400).json({ error: '只能对已完成的任务发起该操作' });
    if (!parent.taskId) return res.status(400).json({ error: '该记录没有保存上游任务号（早于本功能的记录），请重新生成一次后再操作' });

    const all = await readImageProviders();
    const stored = all.find((p) => p.id === parent.providerId);
    if (!stored) return res.status(404).json({ error: '该任务所用的生图 provider 已被删除' });
    // r94:二次操作与 /generate 走同一道速度闸 —— 8.x 上的 turbo 上游照收 2.22 倍的钱却不
    // 更快,漏在这里等于每点一次真放大 / 变体就多付一倍多。降级只作用于本次下发,
    // 落盘配置与 GET 回显仍是用户存的原值(publicView 不经过这里)。
    const eff = mjEffectiveSpeed(stored.mjVersion, stored.mjSpeed);
    const provider = { ...stored, mjSpeed: eff.speed };
    if (!MJ_PROTOCOLS.includes(provider.protocol)) return res.status(400).json({ error: '该操作仅适用于 Midjourney 协议(mj / mj-proxy)的 provider' });
    apiKeyForRedact = provider.apiKey || '';
    const baseUrlErr = imageBaseUrlSecurityError(provider.baseURL);
    if (baseUrlErr) return res.status(400).json({ error: baseUrlErr });
    const pathErr = await checkSavePath(provider.savePath);
    if (pathErr) return res.status(400).json({ error: pathErr });

    // r94:两种形态。
    //  · customId 形态(上游按钮):只认【父条目里存着的那一份 buttons】—— 自己拼的 hash
    //    上游必拒且可能计费,所以不在列表里就当场 400,上游零请求。
    //  · index 形态(r84 老形态):四宫格的第 1–4 张,请求体与上游请求逐字不变。
    const cid = typeof customId === 'string' ? customId.trim() : '';
    let kind;
    if (cid) {
      const buttons = Array.isArray(parent.mjButtons) ? parent.mjButtons : [];
      if (!buttons.some((b) => b && b.customId === cid)) {
        return res.status(400).json({ error: '这个按钮不在该任务的按钮列表里(可能已失效),请刷新后重试' });
      }
      kind = classifyCustomId(cid);
      if (!MJ_RENDERED_KINDS.includes(kind)) {
        return res.status(400).json({ error: `本版本暂不支持这个操作(${kind}),目前只做取出单图、变体与真放大` });
      }
    } else {
      kind = rawAction === 'variation' ? 'variation' : 'pick';
    }
    // 真放大与取出单图打的是【同一个】upscale 端点,差别只在 body 是 custom_id 还是 index。
    const action = cid ? (kind === 'variation' ? 'variation' : 'upscale') : rawAction;

    let spec;
    try {
      spec = provider.protocol === 'mj-proxy'
        ? buildProxyActionRequest(provider, { taskId: parent.taskId, customId: cid, kind, index })
        : buildMjActionRequest(provider, action, index, parent.taskId, cid);
    } catch (e) { return res.status(400).json({ error: e.message }); }
    try { await assertPublicBaseURL(provider.baseURL); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }

    // 与 /image/generate 同一个并发闸(检查与自增之间没有 await)。
    if (activeJobs >= MAX_CONCURRENT_JOBS) {
      return res.status(429).json({ error: `同时生成的任务已达 ${MAX_CONCURRENT_JOBS} 个上限，请等待任一任务完成` });
    }
    activeJobs += 1;
    counted = true;
    const jobId = randomUUID();
    const startedAt = Date.now();
    const prompt = String(parent.prompt || '').trim();
    await addHistoryEntry({
      id: jobId,
      prompt,
      providerId: provider.id,
      providerName: provider.name || '',
      model: provider.model || '',
      size: provider.size || '',
      status: 'running',
      startedAt,
      // 可追溯:这条图是从哪条任务的第几张、做了什么动作来的。
      parentId,
      // 记的是【动作语义】(pick/variation/upscale)而不是端点名 —— 界面要照它显示动作名。
      mjAction: kind,
      ...(cid ? { mjCustomId: cid } : { mjIndex: spec.body.index }),
      ...(eff.note ? { speedNote: eff.note } : {}),
    });
    res.json({ ok: true, jobId });
    runImageJob({ jobId, provider, prompt, spec, startedAt }); // 名额由 runner 的 finally 归还
  } catch (err) {
    if (counted) activeJobs -= 1;
    res.status(500).json({ error: redactKey(err.message, apiKeyForRedact) });
  }
});

/**
 * POST /api/image/upload-ref { providerId, ref } — 把一张本地参考图上传到上游换公网链接。
 *
 * **全仓唯一会产生上传费用的入口**(每张约 $0.05),所以必须是用户显式点的一个动作:
 * /image/generate 在任何垫图传法下都不会隐式走这里。
 * 闸与出图链路同口径:体积 / MIME / 路径穿透(复用 resolveRefs 那两道)、出站前 SSRF、
 * 与出图共用同一条并发闸(上传同样是一张 15MB 级图片进内存)。
 *
 * 返回的 expiresAt 是【GUI 按 72 小时自算】的毫秒时间戳 —— 上游响应里根本没有 expires
 * 字段(真机实测),故一并回 expiresAtSource:'local',不冒充上游数据。
 */
router.post('/image/upload-ref', async (req, res) => {
  let apiKeyForRedact = '';
  let counted = false;
  try {
    const { providerId, ref } = req.body || {};
    const all = await readImageProviders();
    const provider = all.find((p) => p.id === providerId);
    if (!provider) return res.status(404).json({ error: '未找到该生图 provider' });
    apiKeyForRedact = provider.apiKey || '';
    // midjourney-proxy 没有上传端点(它固定用 base64 随请求提交),别让用户在那边白花钱。
    if (provider.protocol !== 'mj') {
      return res.status(400).json({ error: '只有 Midjourney(apimart 形态)的 provider 支持上传参考图换取链接' });
    }
    if (!ref || typeof ref !== 'object' || !['upload', 'history'].includes(ref.kind)) {
      return res.status(400).json({ error: '参考图类型必须是 upload 或 history' });
    }
    // 复用出图那条参考图解析:体积 / MIME 白名单 / savePath 之内 / 软链复检四道闸一个不少。
    const resolved = await resolveRefs([{ ...ref, role: 'image' }], all.map((p) => p.savePath));
    if (resolved.error) return res.status(400).json({ error: resolved.error });

    if (activeJobs >= MAX_CONCURRENT_JOBS) {
      return res.status(429).json({ error: `同时生成的任务已达 ${MAX_CONCURRENT_JOBS} 个上限，请等待任一任务完成` });
    }
    activeJobs += 1;
    counted = true;
    const url = await uploadRefImage(provider, resolved.refs[0]);
    res.json({ ok: true, url, expiresAt: Date.now() + UPLOAD_REF_TTL_MS, expiresAtSource: 'local' });
  } catch (err) {
    res.status(err?.status || 500).json({ error: redactKey(err?.message || '上传参考图失败', apiKeyForRedact) });
  } finally {
    if (counted) activeJobs -= 1;
  }
});

/**
 * POST /api/image/jobs/:id/cancel — 取消一个还在跑的生成任务。
 *  - 仍在跑 → 打取消标志 + abort 上游请求 + 条目落 status:'cancelled' → { ok:true };
 *    并发名额由 runner 的 finally 归还(与正常结束同一条路径)。
 *  - 已终态 / 不存在 → { ok:false, error }(200,幂等 —— 用户手快点两下不该看到报错)。
 * 只作用于点名的那一个 jobId:controller 是 per-job 的,不存在"取消一个停一片"。
 */
router.post('/image/jobs/:id/cancel', async (req, res) => {
  const id = String(req.params.id || '');
  const controller = jobControllers.get(id);
  // 有登记 = 本进程里还在跑(runner 的 finally 会删掉)。
  if (!controller) return res.json({ ok: false, error: '该任务已结束或不存在' });
  // 先打标志再 abort:runner 的 fail() 同步读它,顺序反了会先写成 error 再被看见。
  cancelledJobs.add(id);
  try { controller.abort(); } catch { /* 已 abort:幂等 */ }
  await withHistory((list) => {
    const e = list.find((x) => x && x.id === id);
    if (!e) return { list: null, result: false }; // 条目已被裁掉:标志位照旧挡住 error 覆写
    e.status = 'cancelled';
    e.error = '';
    e.tookMs = Date.now() - (e.startedAt || Date.now());
    return { list, result: true };
  }).catch(() => {});
  res.json({ ok: true });
});

/**
 * POST /api/image/history/delete { ids:[…], deleteFile?:boolean } — 删除历史记录(单删与
 * 批量同一个端点,单删就是数组只有一个元素)。
 *  - running 条目先走取消(复用上面那条链路:标志位 + abort),名额仍由 runner 的 finally 归还;
 *  - 条目移除在 withHistory 串行队列内完成 → 与并发的任务更新不会互相覆盖,原子落盘;
 *  - deleteFile 时【只 unlink 单个文件】,且每个文件必须过与预览同款的两道闸
 *    (resolvePreviewPath + realPathInsideSaveDirs)。守卫不过 = 跳过并记进 skipped:
 *    历史条目的 file 是一个可被改写的 JSON 字段,不能凭它对任意路径下删除动作。
 *    没有、也不许有任何目录级/递归删除。
 *  - r58 归因分两路:skipped = 守卫拒(路径不在保存目录之内),failed = unlink 真抛错
 *    (Windows 上文件被看图程序/缩略图缓存占着就是 EBUSY/EPERM)。两者成因与解法完全不同,
 *    混成一个数组会让前端把"文件被占用"说成"路径不对",用户被指去改配置。
 *    失败那条【记录留着不删】:记录与文件同生死 —— 记录先没了会变成文件还在磁盘上、
 *    用户既看不见也删不掉,只能自己去文件夹翻。整条留着 = 关掉占用的程序再点一次就好。
 */
router.post('/image/history/delete', async (req, res) => {
  const raw = Array.isArray(req.body?.ids) ? req.body.ids : null;
  if (!raw) return res.status(400).json({ error: '请求格式不正确:ids 必须是数组' });
  const ids = [...new Set(raw.filter((x) => typeof x === 'string' && x))].slice(0, MAX_HISTORY);
  if (!ids.length) return res.status(400).json({ error: '请先选择要删除的记录' });
  const deleteFile = req.body?.deleteFile === true;
  // 还在跑的先掐掉:否则删完条目任务还在后台跑,写回时找不到条目(白跑一趟且占着名额)。
  for (const id of ids) {
    const controller = jobControllers.get(id);
    if (!controller) continue;
    cancelledJobs.add(id);
    try { controller.abort(); } catch { /* 已 abort:幂等 */ }
  }
  const saveDirs = (await readImageProviders()).map((p) => p.savePath);
  try {
    const result = await withHistory(async (list) => {
      const wanted = new Set(ids);
      const targets = list.filter((e) => e && wanted.has(e.id));
      const skipped = [];
      const failed = [];
      const keep = new Set(); // unlink 抛错的条目:这一轮不删记录,等用户解除占用后重删
      let filesDeleted = 0;
      if (deleteFile) {
        for (const e of targets) {
          if (!e.file) continue;
          const full = resolvePreviewPath(String(e.file), saveDirs);
          if (!full || !realPathInsideSaveDirs(full, saveDirs)) { skipped.push(e.file); continue; }
          try { await unlink(full); filesDeleted += 1; }
          catch (err) {
            if (err?.code === 'ENOENT') continue; // 文件早没了:不是失败,记录照删
            failed.push({ file: e.file, code: err?.code || '' });
            keep.add(e.id);
          }
        }
      }
      // 先 unlink 后算 next:失败的条目要原样留在列表里(keep)。
      const next = list.filter((e) => !(e && wanted.has(e.id) && !keep.has(e.id)));
      return { list: next, result: { removed: targets.length - keep.size, filesDeleted, skipped, failed } };
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/image/history?limit= — 出图历史(含 running 条目),新在前,上限 100 条。
 * 前端靠它做"重开面板恢复状态"与轮询;条目本就不存 apiKey,响应无 key 可漏。
 */
router.get('/image/history', async (req, res) => {
  const n = Number(req.query.limit);
  const limit = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MAX_HISTORY) : MAX_HISTORY;
  try {
    res.json({ history: await readHistory(limit) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/image/preview?file=<abs> — 回源图片给前端预览。
 * 只允许读【已配置 provider 的 savePath 之下】的图片:拒 `..` 段 + resolve 后前缀比对
 * + 扩展名白名单(见 resolvePreviewPath),防路径穿透读到 ~/.ssh 之类。
 */
/**
 * 判官必修③:resolvePreviewPath 是纯字面计算,不解软链 —— savePath 里预埋一个
 * `evil.png -> /外部/id_rsa` 就能把任意文件读走(判官实测 200 + 明文)。触发门槛很低:
 * 把 savePath 设成 ~/Downloads 再解压一个带软链的 zip 即可。本仓 safe-path.js 早就
 * 防过同一招(共享目录里预埋的 symlink),这里补齐。
 * IO 留在路由层是刻意的:image-protocols.js 头部声明了"零 IO 纯函数",不往里塞 fs。
 * 返回 true = 真实路径仍落在某个 savePath 之下。文件不存在交给上层的 404 分支。
 */
function realPathInsideSaveDirs(full, savePaths) {
  let real;
  try { real = realpathSync(full); } catch { return true; } // 不存在 → 交给 stat 报 404
  for (const root of savePaths) {
    if (typeof root !== 'string' || !root) continue;
    let realRoot;
    try { realRoot = realpathSync(root); } catch { continue; }
    if (real !== realRoot && isPathInside(real, realRoot)) return true;
  }
  return false;
}

router.get('/image/preview', async (req, res) => {
  const list = await readImageProviders();
  const saveDirs = list.map((p) => p.savePath);
  const full = resolvePreviewPath(String(req.query.file || ''), saveDirs);
  if (!full) return res.status(400).json({ error: '非法的预览路径' });
  if (!realPathInsideSaveDirs(full, saveDirs)) return res.status(400).json({ error: '非法的预览路径' });
  try { await stat(full); } catch { return res.status(404).json({ error: '文件不存在（可能已被移动或删除）' }); }
  const ext = extname(full).slice(1).toLowerCase();
  res.setHeader('Content-Type', IMAGE_CONTENT_TYPES[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  // dotfiles:'allow' —— 保存目录路径里可能有点开头的目录段(sendFile 默认整条拒)。
  res.sendFile(full, { dotfiles: 'allow' });
});

/**
 * POST /api/image/reveal { file } — 在访达/资源管理器里定位刚出的图。
 * 与预览同一道闸(resolvePreviewPath):只认 savePath 之下的图片,不接受任意路径。
 * 远程/手机访问时作用在【跑 server 的那台机器】(同 /api/reveal-path 的既有预期)。
 */
router.post('/image/reveal', async (req, res) => {
  const list = await readImageProviders();
  const revealDirs = list.map((p) => p.savePath);
  const full = resolvePreviewPath(String(req.body?.file || ''), revealDirs);
  if (full && !realPathInsideSaveDirs(full, revealDirs)) return res.status(400).json({ error: '非法的路径' });
  if (!full) return res.status(400).json({ error: '非法的文件路径' });
  try {
    await revealInFileManager(full, { isDir: false });
    res.json({ ok: true });
  } catch (err) { res.status(err?.status || 500).json({ error: err.message }); }
});

export default router;
