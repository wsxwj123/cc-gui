// r28/r277:内置皮肤 gallery 注册表 —— 5 套带轻量互动特效的原创世界观真 T2 皮肤
// (grand-line / nerv-eva / black-myth / ghibli-sky / manga-pop，四件套 = skin.json + skin.css + a11y.css + client.js)。
// 四件套文本经 vite ?raw import 直进 bundle(内置皮肤不走服务端资源端点);
// skin.json 同走 ?raw + JSON.parse(避免 JSON import attributes 的双端口径差)。
// ⚠️ 本模块含 ?raw import,只能在 vite 下加载,node 单测禁止直接 import
// (node 侧由 tests/unit/helpers/vite-raw-hooks.mjs 的 module hooks 兜底);
// skins.js 因此不反向 import 本模块,改由本模块 import skins.js 并自注册
// (registerBuiltinSkins),保持 skins.js 为 node 可测纯模块(同 iconOverrides 惯例)。
import { registerBuiltinSkins } from '../utils/skins.js';

import grandLineManifestRaw from './grand-line/skin.json?raw';
import grandLineCss from './grand-line/skin.css?raw';
import grandLineA11y from './grand-line/a11y.css?raw';
import grandLineJs from './grand-line/client.js?raw';

import nervEvaManifestRaw from './nerv-eva/skin.json?raw';
import nervEvaCss from './nerv-eva/skin.css?raw';
import nervEvaA11y from './nerv-eva/a11y.css?raw';
import nervEvaJs from './nerv-eva/client.js?raw';

import blackMythManifestRaw from './black-myth/skin.json?raw';
import blackMythCss from './black-myth/skin.css?raw';
import blackMythA11y from './black-myth/a11y.css?raw';
import blackMythJs from './black-myth/client.js?raw';

import ghibliSkyManifestRaw from './ghibli-sky/skin.json?raw';
import ghibliSkyCss from './ghibli-sky/skin.css?raw';
import ghibliSkyA11y from './ghibli-sky/a11y.css?raw';
import ghibliSkyJs from './ghibli-sky/client.js?raw';

import mangaPopManifestRaw from './manga-pop/skin.json?raw';
import mangaPopCss from './manga-pop/skin.css?raw';
import mangaPopA11y from './manga-pop/a11y.css?raw';
import mangaPopJs from './manga-pop/client.js?raw';

/** 四件套 → gallery 行。row 形状与 activateSkin 契约对齐:{ id, name, source, manifest, t2Texts }。 */
function row(id, manifestRaw, css, a11y, js) {
  const manifest = JSON.parse(manifestRaw);
  return {
    id,
    name: manifest.name || id,
    source: 'builtin',
    manifest,
    t2Texts: { 'skin.css': css, 'a11y.css': a11y, 'client.js': js },
  };
}

export const BUILTIN_GALLERY = [
  row('builtin-grand-line', grandLineManifestRaw, grandLineCss, grandLineA11y, grandLineJs),
  row('builtin-nerv-eva', nervEvaManifestRaw, nervEvaCss, nervEvaA11y, nervEvaJs),
  row('builtin-black-myth', blackMythManifestRaw, blackMythCss, blackMythA11y, blackMythJs),
  row('builtin-ghibli-sky', ghibliSkyManifestRaw, ghibliSkyCss, ghibliSkyA11y, ghibliSkyJs),
  row('builtin-manga-pop', mangaPopManifestRaw, mangaPopCss, mangaPopA11y, mangaPopJs),
];

// 自注册:把 gallery 推进 skins.js 的 BUILTIN_SKINS(reconcile/FOUC/明暗联动统一查它)。
registerBuiltinSkins(BUILTIN_GALLERY);
