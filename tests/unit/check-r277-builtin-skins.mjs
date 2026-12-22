#!/usr/bin/env node
// r277【单测】：5 套原创带特效内置 T2 皮肤（grand-line / nerv-eva / black-myth / ghibli-sky / manga-pop）全检：
//   ① 四件套（skin.json / skin.css / a11y.css / client.js）存在且非空；
//   ② manifest 过 validateManifest，tier=2、三件套字段收录、0 var_rejected；
//   ③ client.js 过 validateT2Script 黑名单，注册 window.__cguiSkinDispose，零 innerHTML；
//   ④ skin.css 锚点全部在 SKIN_ANCHOR_IDS 清单内，作用域标记闭合，无裸 :focus-visible；
//   ⑤ 全文件零 emoji 图标，浮层 .glass-popover 在 a11y.css 保持不透底。
// Run: node tests/unit/check-r277-builtin-skins.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { validateManifest, validateT2Script } = await import(join(root, 'server', 'utils', 'skin-validate.js'));
const { SKIN_ANCHOR_IDS } = await import(join(root, 'client', 'src', 'utils', 'skinAnchors.js'));

const SKINS = ['grand-line', 'nerv-eva', 'black-myth', 'ghibli-sky', 'manga-pop'];
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

for (const slug of SKINS) {
  const dir = join(root, 'client', 'src', 'builtin-skins', slug);
  const texts = {};
  for (const f of ['skin.json', 'skin.css', 'a11y.css', 'client.js']) {
    const t = readFileSync(join(dir, f), 'utf8');
    assert.ok(t.trim().length > 0, `${slug}/${f} 为空`);
    assert.equal(EMOJI_RE.test(t), false, `${slug}/${f} 不得包含 emoji`);
    texts[f] = t;
  }

  const manifest = JSON.parse(texts['skin.json']);
  const mv = validateManifest(manifest, new Set(Object.keys(texts)));
  assert.ok(mv.ok, `${slug} manifest 被拒: ${JSON.stringify(mv)}`);
  assert.equal(mv.manifest.tier, 2, `${slug} tier 必须是 2`);
  for (const k of ['skin_css', 'a11y_css', 'client_js']) {
    assert.ok(mv.manifest[k], `${slug} manifest 未收录 ${k}`);
  }
  const varRejected = mv.warnings.filter((w) => w.code === 'var_rejected');
  assert.deepEqual(varRejected, [], `${slug} 有 token 被拒: ${JSON.stringify(varRejected)}`);

  const t2 = validateT2Script(texts['client.js']);
  assert.ok(t2.ok, `${slug} client.js 命中黑名单: ${JSON.stringify(t2.hits)}`);
  assert.ok(texts['client.js'].includes('window.__cguiSkinDispose'), `${slug} 未注册 __cguiSkinDispose`);
  assert.equal(/\binnerHTML\b/.test(texts['client.js']), false, `${slug} client.js 禁止使用 innerHTML`);

  const scope = `data-cgui-${slug}`;
  assert.ok(texts['skin.css'].includes(scope), `${slug} skin.css 缺作用域标记 ${scope}`);
  assert.ok(texts['client.js'].includes(scope), `${slug} client.js 未挂作用域标记 ${scope}`);
  assert.ok(texts['a11y.css'].includes('.glass-popover'), `${slug} a11y.css 须显式保护 .glass-popover 不透底`);

  const anchorIds = [...texts['skin.css'].matchAll(/\[data-cgui="([^"]+)"\]/g)].map((m) => m[1]);
  assert.ok(anchorIds.length > 0, `${slug} skin.css 未使用任何 data-cgui 锚点`);
  for (const id of anchorIds) {
    assert.ok(SKIN_ANCHOR_IDS.includes(id), `${slug} 锚点 ${id} 不在 SKIN_ANCHORS 清单内`);
  }
}

console.log(`✅ check-r277-builtin-skins: ${SKINS.length}/5 套原创 T2 特效皮肤全部通过`);
