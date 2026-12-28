import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(HERE, '../../..');

async function loadRegistry() {
  return import(pathToFileURL(path.join(WORKTREE, 'server/utils/builtin-providers.js')).href);
}
async function loadPricingSources() {
  return import(pathToFileURL(path.join(WORKTREE, 'server/services/pricing-sources.js')).href);
}
async function loadProviderQuota() {
  return import(pathToFileURL(path.join(WORKTREE, 'server/services/provider-quota.js')).href);
}

const REQUIRED_NEW_PRESETS = [
  // 本地模型一键预设
  { id: 'ollama-local', type: 'openai', baseURL: 'http://127.0.0.1:11434/v1', planOnly: true },
  { id: 'lmstudio-local', type: 'openai', baseURL: 'http://127.0.0.1:1234/v1', planOnly: true },
  // 国内 Token Plan / Coding Plan 套餐
  { id: 'minimax-tokenplan', type: 'openai', baseURL: 'https://api.minimax.cn/v1', planOnly: true },
  { id: 'minimax-tokenplan-anthropic', type: 'anthropic', baseURL: 'https://api.minimax.cn/anthropic', planOnly: true },
  { id: 'volc-coding', type: 'openai', baseURL: 'https://ark.cn-beijing.volces.com/api/coding/v3', planOnly: true },
  { id: 'volc-coding-anthropic', type: 'anthropic', baseURL: 'https://ark.cn-beijing.volces.com/api/coding', planOnly: true },
  { id: 'tencent-tokenhub-coding', type: 'openai', baseURL: 'https://api.lkeap.cloud.tencent.com/coding/v3', planOnly: true },
  { id: 'tencent-tokenhub-coding-anthropic', type: 'anthropic', baseURL: 'https://api.lkeap.cloud.tencent.com/coding/anthropic', planOnly: true },
  { id: 'qianfan-coding', type: 'openai', baseURL: 'https://qianfan.baidubce.com/v2/coding', planOnly: true },
  { id: 'qianfan-coding-anthropic', type: 'anthropic', baseURL: 'https://qianfan.baidubce.com/anthropic/coding', planOnly: true },
  { id: 'qianfan-tokenplan', type: 'openai', baseURL: 'https://qianfan.baidubce.com/v2/tokenplan/personal', planOnly: true },
  { id: 'qianfan-tokenplan-anthropic', type: 'anthropic', baseURL: 'https://qianfan.baidubce.com/anthropic/tokenplan/personal', planOnly: true },
  // 国内按量 API 与国际站补缺
  { id: 'mimo-payg', type: 'openai', baseURL: 'https://api.xiaomimimo.com/v1', planOnly: false },
  { id: 'mimo-payg-anthropic', type: 'anthropic', baseURL: 'https://api.xiaomimimo.com/anthropic', planOnly: false },
  { id: 'moonshot-anthropic', type: 'anthropic', baseURL: 'https://api.moonshot.cn/anthropic', planOnly: false },
  { id: 'moonshot-intl', type: 'openai', baseURL: 'https://api.moonshot.ai/v1', planOnly: false },
  { id: 'moonshot-intl-anthropic', type: 'anthropic', baseURL: 'https://api.moonshot.ai/anthropic', planOnly: false },
  { id: 'minimax-intl', type: 'openai', baseURL: 'https://api.minimax.io/v1', planOnly: false },
  { id: 'minimax-intl-anthropic', type: 'anthropic', baseURL: 'https://api.minimax.io/anthropic', planOnly: false },
  { id: 'ernie-qianfan-anthropic', type: 'anthropic', baseURL: 'https://qianfan.baidubce.com/anthropic', planOnly: false },
  { id: 'hunyuan-anthropic', type: 'anthropic', baseURL: 'https://api.hunyuan.cloud.tencent.com/anthropic', planOnly: false },
  // 海外主流补缺
  { id: 'deepinfra', type: 'openai', baseURL: 'https://api.deepinfra.com/v1/openai', planOnly: false },
  { id: 'nvidia-nim', type: 'openai', baseURL: 'https://integrate.api.nvidia.com/v1', planOnly: false },
  { id: 'cohere', type: 'openai', baseURL: 'https://api.cohere.ai/compatibility/v1', planOnly: false },
];

test('T01 既有 45 条预设（含 r122 快照）零破坏且全部新增 24 条预设准确存在', async () => {
  const { BUILTIN_PROVIDERS } = await loadRegistry();
  assert.ok(Array.isArray(BUILTIN_PROVIDERS), 'BUILTIN_PROVIDERS 必须是数组');
  assert.ok(BUILTIN_PROVIDERS.length >= 69, `预设总数应 >= 69，实际 ${BUILTIN_PROVIDERS.length}`);

  // 既有 r122 快照（43 条）+ dmxapi + yunwu 一个都不能变
  const snapPath = path.join(WORKTREE, 'tests/acceptance/r122-ui-batch/helpers/builtin-providers.snapshot.json');
  const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
  assert.ok(Array.isArray(snap.providers) && snap.providers.length === 43, `r122 快照 providers 应为 43 条，实际 ${snap.providers?.length}`);
  const byId = new Map(BUILTIN_PROVIDERS.map((p) => [p.id, p]));
  for (const old of [...snap.providers, { id: 'dmxapi', type: 'openai', baseURL: 'https://www.dmxapi.cn/v1' }, { id: 'yunwu', type: 'openai', baseURL: 'https://yunwu.ai/v1' }]) {
    const cur = byId.get(old.id);
    assert.ok(cur, `既有预设 ${old.id} 丢失`);
    assert.equal(cur.type, old.type, `既有预设 ${old.id} 的 type 不可改变`);
    assert.equal(cur.baseURL, old.baseURL, `既有预设 ${old.id} 的 baseURL 不可改变`);
  }

  // 新增 24 条全部存在且字段合法
  for (const req of REQUIRED_NEW_PRESETS) {
    const item = byId.get(req.id);
    assert.ok(item, `缺少新增预设 ${req.id}`);
    assert.equal(item.type, req.type, `${req.id} 的 type 应为 ${req.type}`);
    assert.equal(item.baseURL, req.baseURL, `${req.id} 的 baseURL 应为 ${req.baseURL}`);
    assert.ok(typeof item.name === 'string' && item.name.trim().length > 0, `${req.id} 必须有非空中文/清晰名称`);
    assert.ok(typeof item.note === 'string' && item.note.trim().length > 0, `${req.id} 必须有说明 note`);
    assert.ok(typeof item.docs === 'string' && /^https:\/\//.test(item.docs), `${req.id} 必须提供 https 官方文档链接`);
  }
});

test('T02 全部预设 id 唯一、无重复 (type, baseURL)、无明文凭据与非法协议', async () => {
  const { BUILTIN_PROVIDERS } = await loadRegistry();
  const seenIds = new Set();
  const seenPairs = new Set();
  for (const p of BUILTIN_PROVIDERS) {
    assert.ok(!seenIds.has(p.id), `重复预设 id: ${p.id}`);
    seenIds.add(p.id);
    assert.ok(['openai', 'anthropic', 'gemini'].includes(p.type), `非法协议类型: ${p.id} -> ${p.type}`);
    const u = new URL(p.baseURL);
    assert.equal(u.username, '', `${p.id} URL 不得包含用户名`);
    assert.equal(u.password, '', `${p.id} URL 不得包含密码`);
    const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    if (!isLoopback) {
      assert.equal(u.protocol, 'https:', `公网预设 ${p.id} 必须使用 https`);
    } else {
      assert.equal(u.protocol, 'http:', `本机模型预设 ${p.id} 应使用 http`);
    }
    const pairKey = `${p.type}|${p.baseURL}`;
    assert.ok(!seenPairs.has(pairKey), `重复的 (type, baseURL): ${pairKey}`);
    seenPairs.add(pairKey);
  }
});

test('T03 matchPresetByBaseURL 自反命中且回环地址按端口隔离，不误撞用户自建本地服务', async () => {
  const { BUILTIN_PROVIDERS, matchPresetByBaseURL } = await loadRegistry();
  for (const p of BUILTIN_PROVIDERS) {
    const r = matchPresetByBaseURL(p.baseURL, { type: p.type });
    assert.equal(r.matched, true, `${p.id} (${p.baseURL}) 必须命中自己`);
    assert.ok(r.candidates.some((c) => c.id === p.id), `${p.id} 必须在 candidates 中`);
    assert.equal(r.host, new URL(p.baseURL).hostname.toLowerCase(), `${p.id} 的 host 需为归一化 hostname`);
  }

  // 回环端口精准隔离：11434 只命中 ollama-local，1234 只命中 lmstudio-local，8000 不误命中
  const ol = matchPresetByBaseURL('http://127.0.0.1:11434/v1', { type: 'openai' });
  assert.equal(ol.matched, true);
  assert.deepEqual(ol.candidates.map((c) => c.id), ['ollama-local']);
  assert.equal(ol.preset.id, 'ollama-local');

  const olLocalhost = matchPresetByBaseURL('http://localhost:11434/v1', { type: 'openai' });
  assert.equal(olLocalhost.matched, true);
  assert.equal(olLocalhost.preset.id, 'ollama-local');

  const lms = matchPresetByBaseURL('http://127.0.0.1:1234/v1', { type: 'openai' });
  assert.equal(lms.matched, true);
  assert.deepEqual(lms.candidates.map((c) => c.id), ['lmstudio-local']);

  const customLocal = matchPresetByBaseURL('http://127.0.0.1:8000/v1', { type: 'openai' });
  assert.equal(customLocal.matched, false, '用户自建本机端口 8000 绝不得误撞 Ollama 或 LM Studio 预设');

  const customLocalhost = matchPresetByBaseURL('http://localhost:8788', { type: 'openai' });
  assert.equal(customLocalhost.matched, false, '本机代理端口 8788 绝不得误撞本地模型预设');
});

test('T04 pricing-sources 正确标记新增套餐/本地预设为 planOnly，且额度分派不向本地模型发公网请求', async () => {
  const { PRESET_SOURCES } = await loadPricingSources();
  const { pickCandidates } = await loadProviderQuota();

  for (const req of REQUIRED_NEW_PRESETS) {
    if (req.planOnly) {
      const meta = PRESET_SOURCES[req.id];
      assert.ok(meta, `套餐/本地预设 ${req.id} 须在 PRESET_SOURCES 登记`);
      assert.equal(meta.planOnly, true, `${req.id} 须标 planOnly: true，避免被误判按量计价`);
    }
  }

  // 本地模型不得触发 oneapi / 公网余额探测
  assert.deepEqual(pickCandidates({ baseURL: 'http://127.0.0.1:11434/v1', type: 'openai' }), [], 'Ollama 本地不走额度探测');
  assert.deepEqual(pickCandidates({ baseURL: 'http://127.0.0.1:1234/v1', type: 'openai' }), [], 'LM Studio 本地不走额度探测');

  // MiniMax 国内 Token Plan (api.minimax.cn) 与国际站 (api.minimax.io) 各自只访问自身域，不跨法人主体发凭证
  const mmCn = pickCandidates({ baseURL: 'https://api.minimax.cn/v1', type: 'openai' });
  assert.ok(mmCn.every((c) => c.urls.every((u) => u.startsWith('https://api.minimax.cn/'))), 'MiniMax CN Token Plan 凭证只发 api.minimax.cn');
  const mmIntl = pickCandidates({ baseURL: 'https://api.minimax.io/v1', type: 'openai' });
  assert.ok(mmIntl.every((c) => c.urls.every((u) => u.startsWith('https://api.minimax.io/'))), 'MiniMax 国际站凭证只发 api.minimax.io');
});
