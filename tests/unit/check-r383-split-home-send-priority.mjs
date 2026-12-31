// r383 白盒回归：多窗格分屏纯图标规则必须位于所有 @container cgui-composer-shell 之后，
// 且选择器覆盖首页 [data-testid="home-send"] 与会话 send-btn/stop-btn 的标签隐藏与宽度收紧，
// 防止 >= 560px 时出现「width: 32px + 文字 display: inline」半生效裁切。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const css = fs.readFileSync(path.join(ROOT, 'client/src/index.css'), 'utf8');

const idx560 = css.indexOf('@container cgui-composer-shell (min-width: 560px)');
const idxLastContainer = css.lastIndexOf('@container cgui-composer-shell');
const splitLabelSel = '[data-cgui-pane-split][data-pane-count]:not([data-pane-count="1"]) .cgui-home-composer .cgui-composer-tools [data-testid="home-send"] .cgui-action-label';
const splitBtnSel = '[data-cgui-pane-split][data-pane-count]:not([data-pane-count="1"]) .cgui-home-composer .cgui-composer-tools [data-testid="home-send"]';
const splitStopSel = '[data-cgui-pane-split][data-pane-count]:not([data-pane-count="1"]) [data-cgui="stop-btn"]';

assert.ok(idx560 > 0 && idxLastContainer >= idx560, '须存在 cgui-composer-shell 容器规则');
const idxSplitLabel = css.indexOf(splitLabelSel);
const idxSplitBtn = css.indexOf(`${splitBtnSel} {`);
const idxSplitStop = css.indexOf(splitStopSel);

assert.ok(idxSplitLabel > idxLastContainer, '分屏隐藏标签规则必须位于所有 cgui-composer-shell 容器规则之后');
assert.ok(idxSplitBtn > idxLastContainer, '分屏收紧 home-send 规则必须位于所有 cgui-composer-shell 容器规则之后');
assert.ok(idxSplitStop > idxLastContainer, '分屏收紧 stop-btn 规则必须覆盖 stop-btn');
assert.equal(css.indexOf('[data-cgui-pane-split][data-pane-count]:not([data-pane-count="1"]) .cgui-action-label'), css.lastIndexOf('[data-cgui-pane-split][data-pane-count]:not([data-pane-count="1"]) .cgui-action-label'), '不得残留重复的顶部旧分屏标签规则');
assert.ok(css.slice(0, idx560).indexOf('[data-cgui-pane-split][data-pane-count]:not([data-pane-count="1"]) [data-testid="home-send"]') === -1, '顶部不得残留会被半覆盖的旧分屏 home-send 规则');
const splitBtnBlock = css.slice(idxSplitBtn, css.indexOf('}', idxSplitBtn) + 1);
assert.ok(splitBtnBlock.includes('overflow: hidden;') && splitBtnBlock.includes('min-width: 32px;'), '分屏收紧须同时声明 min-width: 32px 与 overflow: hidden');

console.log('check-r383-split-home-send-priority: PASS');
