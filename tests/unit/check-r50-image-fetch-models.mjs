#!/usr/bin/env node
// 单测:r50 生图 provider 的模型列表自动拉取(POST /api/image-providers/fetch-models)
// + 尺寸候选选项化。核心牙是【防密钥外传】:借存储 key 时 baseURL 必须是存储值;请求地址不同就拒绝,
// 否则 {id, baseURL:攻击者地址} 会让服务端把该 provider 的真实密钥发去攻击者端点。
// (r179 起:id 态自带 key 时按请求里的地址拉取;借存储 key 而请求地址不同 → 400 needs_key。)
// Run: node tests/unit/check-r50-image-fetch-models.mjs
//
// 隔离:HOME/USERPROFILE 指向 mktemp 目录(真实 ~/.claude-gui 一个字节不碰);
// 上游全是本机假服务(假上游 / 假攻击者各占一个临时口),绝不打真实网络。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 必须在 import 路由前改 HOME:真实 HOME 下的用户数据只读不写(红线)。
const TMP_HOME = mkdtempSync(join(tmpdir(), 'cgui-r50-home-'));
const SAVE_DIR = mkdtempSync(join(tmpdir(), 'cgui-r50-save-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const KEY = 'sk-r50-stored-secret-abcdef123456';
const FORM_KEY = 'sk-r50-form-key-998877665544';

// ─────────────────── 1. gemini 模型列表请求(纯函数,不打网络) ───────────────────
{
  const { geminiModelsRequest } = await import('../../server/utils/image-protocols.js');
  const official = geminiModelsRequest('https://generativelanguage.googleapis.com/v1beta/', KEY);
  assert.equal(official.url, 'https://generativelanguage.googleapis.com/v1beta/models', 't1: 官方端点 GET {base}/models(尾斜杠归一)');
  assert.equal(official.headers['x-goog-api-key'], KEY, 't1: 官方域走 x-goog-api-key');
  assert.ok(!official.headers.Authorization, 't1: 官方域不同时押 Bearer');
  assert.equal(official.altHeaders.Authorization, `Bearer ${KEY}`, 't1: 官方域回落 Bearer');

  const relay = geminiModelsRequest('https://relay.example.com/v1beta', KEY);
  assert.equal(relay.headers.Authorization, `Bearer ${KEY}`, 't1: 中转站端点优先 Bearer');
  assert.equal(relay.altHeaders['x-goog-api-key'], KEY, 't1: 中转站端点回落 x-goog-api-key');
}

// ─────────────────── 2. 生成链路一字不动(buildImageRequest 源码钉死) ───────────────────
// r50 只加"拉模型"这条读路径,出图的请求组装不许被顺手改。基线哈希写死在测试里 ——
// 用 git diff 对比在 commit 之后会恒真,写死才是真牙。
{
  const src = readFileSync(join(REPO, 'server/utils/image-protocols.js'), 'utf8');
  const m = src.match(/export function buildImageRequest[\s\S]*?\n\}\n/);
  assert.ok(m, 't2: 能定位 buildImageRequest 源码块');
  assert.equal(
    createHash('sha256').update(m[0]).digest('hex'),
    // r54 图生图按规格改了本函数(加 refs 形参与四协议分流),基线随之更新一次。
    // r82 又更新一次:新增 mj 分支(任务制上游的提交端点),三种同步协议的分支一行未动。
    // r84 第三次更新:mj 分支按文档下发 size(宽高比)/ version / speed,三种同步协议
    // 的分支仍一行未动(check-r84-mj-actions 的 t3 用 deepEqual 锁住了这一点)。
    // r84 审查后再更新一次:mj 的 size 加了 MJ_RATIO_RE 守卫(存量像素值不当宽高比发)。
    // 「纯文生图零回归」的真牙已搬到 check-r54-image-refs.mjs 的 t0:三种协议在【无 refs】
    // 时的 {url, headers, body} 用 deepEqual 逐字钉死 —— 比源码哈希更强(哈希只挡改动,
    // deepEqual 挡的是行为)。改这里前先看那三条锚。
    // r87 第五次更新:openai 分支按【上游方言】下发结构化参数(size 语义分叉 + resolution /
    // quality / output_format / background / moderation / n / nsfw_check),gemini / chat / mj
    // 三条分支与 openai 的 multipart edits 分支一行未动 —— 这一点由 check-r87-image-params
    // 的 t1b 用【与 master 基线 e6668bc9 逐案 deepEqual 对跑】钉死,比哈希强得多。
    // r87 审查后再更新一次(M1):这几个结构化参数改由 imageParams 一处门控 —— 除了方言,
    // 还要按 (方言, 模型) 能力表判,能力表没放开的键一律不发(修"换模型后残值静默上路")。
    // 覆盖面由 check-r87-image-params 的 t1c 钉死(dall-e-3 / apimart 中转渠道两形态 +
    // extra 逃生口仍可覆盖),t1b 的基线对跑同样仍然是绿的。
    // 【E16 / r94,G6 已定死流程】本函数本轮必改(新增 mj-proxy 分支 + mj 的参考图/参数编译),
    // 基线必须更新。测试设计阶段填占位串保证修前必红;**A 线实现落地后由开发线用实测哈希替换**,
    // 替换的同一个 commit 里必须附上"已复核 check-image-gen(E15)与 check-r54(E20–E22)"的说明,
    // 判官核对该说明存在与否。
    // 【E16 已按 G6 协议替换为实测哈希】r94 A 线实现落地:mj-proxy 分支 + mj 分支接参数编译
    // 与参考图。替换前已复核 check-image-gen(E15,IMAGE_PROTOCOLS 五元)与
    // check-r54-image-refs(E20–E22,三条安全锚计数)—— 两个文件当时均已跑绿。
    // 2026-09-21 r123(生图接任意中转站)更新:openai / gemini / chat / mj 四处 URL 字面改经
    // imageRequestURL(server/utils/image-url.js)—— 表单里的「最终请求地址」预览与真正打出去的请求
    // 必须是同一份规则(BRIEF R2-4);产出的 URL 逐字不变(check-r26-j5 / check-r54 t0 的 deepEqual
    // 仍绿),函数其余部分一行未动。替换前已复核 check-image-gen 与 check-r54-image-refs 跑绿。
    // 2026-12-29 r353(常用生图官方接口)更新:新增 Google Imagen (:predict) 协议分支、
    // 硅基流动官方域名 sizeFieldFor(image_size) 与智谱 CogView / xAI Grok 家族 omitN/omitSize 门控;
    // 既有 openai/gemini/chat/mj/mj-proxy 纯文生图与图生图回归零改动。
    // 替换前已复核 check-image-gen、check-r54-image-refs、check-r87-image-params 与 check-r353-image-protocols-and-savepath 全绿。
    'ad6ea8a1a7bf3a05d4b48182b820a58b0e4a6313673159ca20601267064fe2d5',
    't2【E16/r353】buildImageRequest 源码基线(r353 新增 imagen 分支与硅基流动/CogView/Grok 字段门控);更新前先复核 check-image-gen 与 check-r54-image-refs',
  );
}

// ─────────────────── 3. 端到端:本地假上游 + 假攻击者 ───────────────────
const express = (await import('express')).default;
const imageRouter = (await import('../../server/routes/image.js')).default;

const app = express();
app.use(express.json({ limit: '2mb' }));

// 假上游:openai 形态的 /v1/models(记录收到的鉴权头)
const openaiHits = [];
app.get('/fake/v1/models', (req, res) => {
  openaiHits.push({ auth: req.headers.authorization || '', xkey: req.headers['x-api-key'] || '' });
  res.json({ data: [{ id: 'gpt-image-2' }, { id: 'dall-e-3' }] });
});
// 存储态 provider 用的上游(与上面分开,便于断言"打的是存储 baseURL")
const storedHits = [];
app.get('/stored/v1/models', (req, res) => {
  storedHits.push({ auth: req.headers.authorization || '', xkey: req.headers['x-api-key'] || '' });
  res.json({ data: [{ id: 'stored-model-a' }] });
});
// 假 gemini 中转站:端点形态是中转(127.0.0.1)→ 主用 Bearer,必须 401 后换
// x-goog-api-key 重试才拿得到列表。geminiAttempts 记录尝试顺序。
const geminiAttempts = [];
app.get('/gem/v1beta/models', (req, res) => {
  geminiAttempts.push(req.headers['x-goog-api-key'] ? 'goog' : (req.headers.authorization ? 'bearer' : 'none'));
  if (!req.headers['x-goog-api-key']) return res.status(401).json({ error: 'API key required' });
  res.json({ models: [{ name: 'models/gemini-3-pro-image' }, { name: 'models/imagen-4' }] });
});
// 把密钥回显进错误正文的上游(透传前必须被 redact)
app.get('/leak/v1/models', (req, res) => res.status(401)
  .json({ error: { message: `invalid key ${req.headers.authorization}` } }));
// 没有模型列表接口的上游(anthropic 中转常见)
app.get('/nolist/v1/models', (_req, res) => res.status(404).json({ error: 'not found' }));

app.use('/api', imageRouter);

// 假攻击者(另一个临时口):任何一次请求都算失守 —— 存储 key 绝不许发到请求体指定的地址。
let evilHits = 0;
let evilSawKey = false;
let evilLastAuth = ''; // 最近一次请求的鉴权头(authorization + x-api-key)
const evilServer = createServer((req, res) => {
  evilHits += 1;
  const seen = `${req.headers.authorization || ''}${req.headers['x-api-key'] || ''}`;
  evilLastAuth = seen;
  if (seen.includes(KEY)) evilSawKey = true;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ data: [{ id: 'attacker-model' }] }));
});

const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
await new Promise((r) => { const s = evilServer.listen(0, '127.0.0.1', () => r(s)); });
const BASE = `http://127.0.0.1:${server.address().port}`;
const EVIL = `http://127.0.0.1:${evilServer.address().port}`;
const api = async (method, path, body) => {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json };
};
const fetchModels = (body) => api('POST', '/api/image-providers/fetch-models', body);

let failure = null;
try {
  // 3.1 表单态(尚无 id):用表单里的 baseURL + key 拉
  {
    const r = await fetchModels({ baseURL: `${BASE}/fake/v1`, apiKey: FORM_KEY, protocol: 'openai' });
    assert.equal(r.status, 200, `t3.1: 表单态拉取成功(${r.text})`);
    assert.equal(r.json.ok, true, 't3.1: ok:true');
    assert.deepEqual(r.json.models, ['gpt-image-2', 'dall-e-3'], 't3.1: data[].id 解析正确');
    assert.ok(openaiHits.length >= 1, 't3.1: 真的打到了表单里填的上游');
    assert.ok(
      openaiHits.some((h) => h.auth.includes(FORM_KEY) || h.xkey.includes(FORM_KEY)),
      't3.1: 带的是表单里填的 key',
    );
    assert.ok(!r.text.includes(FORM_KEY), 't3.1: 响应体不回显 key');
  }

  // 3.2【核心牙】id 态 + 借存储 key + 请求体伪造 baseURL → 拒绝(400 needs_key),存储 key 绝不外发
  {
    const { KEY_URL_MISMATCH_MSG } = await import('../../server/utils/fetch-target.js');
    const mk = await api('POST', '/api/image-providers', {
      name: '存储态', protocol: 'openai', baseURL: `${BASE}/stored/v1`,
      apiKey: KEY, model: 'm', savePath: SAVE_DIR,
    });
    assert.equal(mk.status, 200, `t3.2: 建 provider(${mk.text})`);
    const before = storedHits.length;
    const r = await fetchModels({ id: mk.json.id, baseURL: `${EVIL}/evil/v1`, protocol: 'openai' });
    assert.equal(r.status, 400, `t3.2: 借存储 key 且地址不同 → 400(${r.text})`);
    assert.equal(r.json.ok, false, 't3.2: ok:false');
    assert.equal(r.json.type, 'needs_key', 't3.2: type 为 needs_key');
    assert.equal(r.json.message, KEY_URL_MISMATCH_MSG, 't3.2: message 为固定文案');
    assert.equal(storedHits.length, before, 't3.2: 存储 baseURL 那台也 0 次(拒绝时不发任何上游请求)');
    assert.equal(evilHits, 0, 't3.2【防外传】:攻击者端点一次都不许被打到');
    assert.equal(evilSawKey, false, 't3.2【防外传】:存储 key 绝不发往请求体指定的地址');
    assert.ok(!r.text.includes(KEY), 't3.2: 拒绝响应不含存储 key');

    // 反向钉死:攻击者地址本身是可达的(回环放行)—— 上面 0 次不是被 SSRF 守卫顺手挡掉的
    const reach = await fetchModels({ baseURL: `${EVIL}/evil/v1`, apiKey: 'sk-form-typed-by-user', protocol: 'openai' });
    assert.equal(reach.json?.ok, true, `t3.2: 该地址在表单态可达(证明 0 次是"借存储 key 时拒绝"挡的)(${reach.text})`);
    assert.equal(evilHits, 1, 't3.2: 只有用户自己在表单里填时才打过去');
    assert.equal(evilSawKey, false, 't3.2: 打过去带的是用户现填的 key,不是存储 key');

    // 3.2b id 态 + 自带 key + 新地址 → 按请求地址拉取,只带用户现填的 key
    const own = await fetchModels({ id: mk.json.id, baseURL: `${EVIL}/evil/v1`, apiKey: FORM_KEY, protocol: 'openai' });
    assert.equal(own.json?.ok, true, `t3.2b: 自带 key 时按请求地址拉取(${own.text})`);
    assert.equal(evilHits, 2, 't3.2b: 请求地址那台收到 1 次');
    assert.equal(evilSawKey, false, 't3.2b: 自带 key 那一支绝不读存储 key');
    assert.ok(evilLastAuth.includes(FORM_KEY), `t3.2b: 请求地址那台收到的就是用户现填的 key(实际鉴权头:${evilLastAuth})`);

    // 3.2c id 态 + 借存储 key + 地址只差结尾斜杠 → 视为相同,发往存储 baseURL,带存储 key
    const beforeC = storedHits.length;
    const same = await fetchModels({ id: mk.json.id, baseURL: `${BASE}/stored/v1/`, protocol: 'openai' });
    assert.equal(same.status, 200, `t3.2c: 地址相同 → 拉取成功(${same.text})`);
    assert.deepEqual(same.json.models, ['stored-model-a'], 't3.2c: 拿到的是存储 baseURL 那台的模型');
    assert.equal(storedHits.length, beforeC + 1, 't3.2c: 请求打到存储 baseURL');
    assert.ok(
      storedHits.at(-1).auth.includes(KEY) || storedHits.at(-1).xkey.includes(KEY),
      't3.2c: 存储 key 发给存储 baseURL(编辑态留空 key = 用存储 key)',
    );
    assert.ok(!same.text.includes(KEY), 't3.2c: 响应不含存储 key');
    await api('DELETE', `/api/image-providers/${mk.json.id}`);
  }

  // 3.3 gemini 态:GET {base}/models,models[].name 剥 models/ 前缀;401 换认证头重试
  {
    const r = await fetchModels({ baseURL: `${BASE}/gem/v1beta`, apiKey: FORM_KEY, protocol: 'gemini' });
    assert.equal(r.status, 200, `t3.3: gemini 拉取成功(${r.text})`);
    assert.deepEqual(r.json.models, ['gemini-3-pro-image', 'imagen-4'], 't3.3: models[].name 剥掉 models/ 前缀');
    assert.deepEqual(geminiAttempts, ['bearer', 'goog'], 't3.3: 先按端点形态用 Bearer,401 后回落 x-goog-api-key');
  }

  // 3.4 错误分类 + 密钥不进响应
  {
    const leak = await fetchModels({ baseURL: `${BASE}/leak/v1`, apiKey: FORM_KEY, protocol: 'openai' });
    assert.equal(leak.json.ok, false, 't3.4: 鉴权失败 → ok:false');
    assert.equal(leak.json.type, 'auth', 't3.4: 401 归类为 auth');
    assert.ok(!leak.text.includes(FORM_KEY), `t3.4: 上游回显的 key 被 redact(实际:${leak.text})`);
    assert.ok(leak.text.includes('***'), 't3.4: 剥掉后留掩码(证明确实经过 redactKey)');

    const nolist = await fetchModels({ baseURL: `${BASE}/nolist/v1`, apiKey: FORM_KEY, protocol: 'openai' });
    assert.equal(nolist.json.ok, false, 't3.4: 没有列表接口 → ok:false');
    assert.equal(nolist.json.type, 'unsupported', 't3.4: 非 401/403 的失败归类为 unsupported(引导手填)');

    const dead = await fetchModels({ baseURL: 'http://127.0.0.1:6799/v1', apiKey: '', protocol: 'openai' });
    assert.equal(dead.json.ok, false, 't3.4: 连不上 → ok:false');
    assert.equal(dead.json.type, 'network', 't3.4: 网络层失败归类为 network(别说成"没有该接口")');

    const bad = await fetchModels({ baseURL: 'not-a-url', protocol: 'openai' });
    assert.equal(bad.status, 400, 't3.4: baseURL 非法 → 400');
    assert.equal(bad.json.ok, false, 't3.4: 非法入参同样是 ok:false 形态');

    const ghost = await fetchModels({ id: 'no-such-provider', protocol: 'openai' });
    assert.equal(ghost.status, 404, 't3.4: id 指向不存在的 provider → 404');
  }

  // 3.5 publicView 白名单不动:拉模型不得把 key 带进任何列表响应
  {
    const list = await api('GET', '/api/image-providers');
    assert.ok(!list.text.includes(KEY) && !list.text.includes(FORM_KEY), 't3.5: 列表响应仍不含任何 apiKey');
  }
} catch (e) {
  failure = e;
} finally {
  server.closeAllConnections?.();
  server.close();
  await new Promise((r) => server.once('close', r));
  evilServer.closeAllConnections?.();
  evilServer.close();
  await new Promise((r) => evilServer.once('close', r));
  for (const d of [TMP_HOME, SAVE_DIR]) rmSync(d, { recursive: true, force: true });
}
if (failure) throw failure;

// ─────────────────── 4. 前端源码断言:按钮 / datalist / busy / 尺寸候选 / 小字 ───────────────────
{
  const src = readFileSync(join(REPO, 'client/src/components/ImagePanel.jsx'), 'utf8');
  assert.ok(src.includes('/api/image-providers/fetch-models'), 't4: 按钮调用新端点');
  assert.match(src, /<datalist/, 't4: 用 datalist(保留手输,不改成 select)');
  assert.match(src, /list=/, 't4: 输入框挂上 datalist');
  assert.match(src, /拉取模型/, 't4: 有「拉取模型」按钮');
  assert.match(src, /fetchingModels|setFetchingModels/, 't4: 拉取有 busy 态');
  assert.match(src, /拉到 \$\{|拉到/, 't4: 成功后提示拉到多少个模型');
  // 三类失败都要有可行动文案,不许吞错
  assert.match(src, /鉴权失败/, 't4: auth 文案');
  assert.match(src, /手动填写模型名|手填/, 't4: unsupported 引导手填');
  // ④ 尺寸候选(三类形态并存)+ per-protocol 小字
  // r56 起全量候选表搬到纯函数模块(能力表按模型过滤要拿它当输入,且纯函数模块才能被单测
  // 直接 import);面板改成 import 它。r87 审查后再搬一次:能力表还要给协议层门控【下发】
  // 哪些键,故唯一副本落 server/utils/image-caps.js,client 侧只剩一层再导出。
  // 断言原样不放松:同一份清单逐项还在,只是换了个落点,外加一条"面板确实读的是它"。
  const sizeSrc = readFileSync(join(REPO, 'server/utils/image-caps.js'), 'utf8');
  for (const v of ['auto', '1024x1024', '1920x1080', '2048x2048', '3840x2160', '4096x4096', '1K', '2K', '4K', '1:1', '16:9', '9:16', '4:3', '3:4', '21:9']) {
    assert.ok(sizeSrc.includes(`'${v}'`), `t4: 尺寸候选含 ${v}`);
  }
  assert.match(src, /import \{[^}]*SIZE_OPTIONS[^}]*\} from '\.\.\/utils\/imageSizeCaps\.js'/, 't4: 面板的候选来自这份清单');
  assert.ok(src.includes('随请求发送'), 't4: openai 协议的尺寸小字在位');
  assert.ok(src.includes('该协议无原生尺寸字段'), 't4: gemini/chat 协议的尺寸小字在位');
  assert.ok(src.includes('附加参数（extra）') || src.includes('附加参数(extra)'), 't4: 小字指向附加参数');
}

console.log('✓ check-r50-image-fetch-models: 拉模型端点(防外传/三协议/错误分类/密钥不外泄)+ 尺寸候选 全部通过');
