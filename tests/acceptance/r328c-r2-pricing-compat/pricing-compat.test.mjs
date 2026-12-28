import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(HERE, '../../..');

const VALID_BILLING_MODES = ['payg', 'subscription', 'points', 'contract'];

test('T01 全量内置预设 billingMode 严守既有四值闭集且本地模型保持 planOnly:true', async () => {
  const { BUILTIN_PROVIDERS } = await import(pathToFileURL(path.join(WORKTREE, 'server/utils/builtin-providers.js')).href);
  const { PRESET_SOURCES, metaFor } = await import(pathToFileURL(path.join(WORKTREE, 'server/services/pricing-sources.js')).href);

  for (const p of BUILTIN_PROVIDERS) {
    const meta = metaFor(p.id);
    assert.ok(
      VALID_BILLING_MODES.includes(meta.billingMode),
      `预设 ${p.id} 的 billingMode=${meta.billingMode} 超出既有四值闭集 ${VALID_BILLING_MODES.join('/')}`,
    );
  }
  assert.equal(PRESET_SOURCES['ollama-local']?.planOnly, true);
  assert.equal(PRESET_SOURCES['lmstudio-local']?.planOnly, true);
});

test('T02 matchPresetByBaseURL 严守 http(s) 协议白名单、69 条自反精准命中与边界隔离', async () => {
  const { BUILTIN_PROVIDERS, matchPresetByBaseURL } = await import(pathToFileURL(path.join(WORKTREE, 'server/utils/builtin-providers.js')).href);

  // 非 http/https 协议一律拒绝
  assert.equal(matchPresetByBaseURL('ws://127.0.0.1:11434/v1', { type: 'openai' }).matched, false);
  assert.equal(matchPresetByBaseURL('ftp://api.deepseek.com/v1', { type: 'openai' }).matched, false);
  assert.equal(matchPresetByBaseURL('file://api.deepseek.com/v1', { type: 'openai' }).matched, false);

  // 全部 69 条预设自反精确命中自身 preset.id
  for (const p of BUILTIN_PROVIDERS) {
    const r = matchPresetByBaseURL(p.baseURL, { type: p.type });
    assert.equal(r.matched, true, `${p.id} 必须命中`);
    assert.equal(r.preset.id, p.id, `${p.id} 的首选 preset.id 必须精准为自身，实际 ${r.preset.id}`);
  }

  // 路径段边界与回环默认端口边界
  const extraPath = matchPresetByBaseURL('https://qianfan.baidubce.com/v2/coding-extra', { type: 'openai' });
  assert.equal(extraPath.matched, true);
  assert.notEqual(extraPath.preset.id, 'qianfan-coding', '/v2/coding-extra 不得误命中 qianfan-coding');
  assert.equal(matchPresetByBaseURL('http://127.0.0.1:80/v1', { type: 'openai' }).matched, false);
  assert.equal(matchPresetByBaseURL('https://127.0.0.1:443/v1', { type: 'openai' }).matched, false);
});

test('T03 provider-quota 正确归一化尾点 FQDN，api.minimax.cn. 仍走同源 minimax 探测', async () => {
  const { pickCandidates } = await import(pathToFileURL(path.join(WORKTREE, 'server/services/provider-quota.js')).href);
  const cands = pickCandidates({ baseURL: 'https://api.minimax.cn./v1', type: 'openai' });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].vendor, 'minimax');
  assert.ok(cands[0].urls.every((u) => u.startsWith('https://api.minimax.cn./')));
});
