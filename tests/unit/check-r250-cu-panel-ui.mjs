#!/usr/bin/env node
// r250 T6 —— 前端面板静态守卫(check-r250-cu-panel-ui)。
// 核对 MCPPanel 电脑操控卡片与 CuGrants 面板的 testid、文案与已删入口(INTERFACE §2.1 / §2.2);
// 不跑浏览器(页面验收见 tests/acceptance/r250-cu-embed/ui.spec.mjs)。
// 跑法:node tests/unit/check-r250-cu-panel-ui.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const panel = readFileSync(join(ROOT, 'client', 'src', 'components', 'ComputerUseSettingsCard.jsx'), 'utf8');
const mcpPanel = readFileSync(join(ROOT, 'client', 'src', 'components', 'MCPPanel.jsx'), 'utf8');
const grants = readFileSync(join(ROOT, 'client', 'src', 'components', 'CuGrants.jsx'), 'utf8');
const route = readFileSync(join(ROOT, 'server', 'routes', 'computer-use.js'), 'utf8');

let passed = 0;
let failed = 0;
function check(id, title, fn) {
  try { fn(); passed += 1; console.log(`ok   ${id}${title ? ` ${title}` : ''}`); }
  catch (e) {
    failed += 1;
    const at = e.stack ? e.stack.split('\n').find((l) => l.includes('check-r250-cu-panel-ui')) : '';
    console.log(`FAIL ${id}${title ? ` ${title}` : ''}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}\n     ${at || ''}`);
  }
}

check('U1', '电脑操控卡片 testid 与文案逐字对齐(INTERFACE §2.1)', () => {
  for (const id of ['cu-driver-missing', 'cu-driver-invalid', 'cu-driver-version-warn', 'cu-permission-missing',
    'cu-open-settings', 'cu-recheck', 'cu-session-zero', 'cu-runtime-error', 'cu-enable-note', 'cu-mode-note',
    'cu-thirdparty-toggle']) assert.ok(panel.includes(`data-testid="${id}"`), `缺少 testid ${id}`);
  const texts = [
    '未找到电脑操控驱动（cua-driver）。安装包已自带驱动；从源码运行时请执行 node scripts/fetch-cua-driver.mjs，或设置环境变量 CCGUI_CUA_DRIVER 指向驱动程序。',
    '电脑操控驱动无法使用：',
    '。请检查 CCGUI_CUA_DRIVER 指向的可执行文件。',
    '正在使用自备驱动 ',
    '，与本应用适配的 ',
    ' 不同，部分功能可能不可用。',
    '缺少系统授权：',
    '。请在「系统设置 → 隐私与安全性」中为「',
    '」开启，然后点「重新检测」。',
    '电脑操控需要在已登录的桌面会话中运行，当前后端运行在系统服务会话（Session 0）。',
    '电脑操控运行时启动失败：被另一个本应用实例（进程 ',
    '已启用电脑操控：新开的会话立即生效，已打开的会话需重开后再使用。',
    '默认在后台操作，不移动你的鼠标；需要前台操控时在下方开启。',
    '第三方模型会话也加载电脑操控（每次请求约多 2.7 万 token）',
    '打开系统设置', '重新检测', '环境自检', '卸载', '安装',
  ];
  for (const t of texts) assert.ok(panel.includes(t), `缺少文案:${t}`);
  assert.ok(panel.includes("'辅助功能'") && panel.includes("'屏幕录制'"), '缺授权项顺序应为 辅助功能、屏幕录制');
});

check('U2', '电脑操控卡片:已删入口与旧字段不再出现，且 MCPPanel 零电脑操控残留', () => {
  for (const bad of ['准备环境', '/computer-use/prepare', 'st.inputMode', 'cu-node-missing', 'st.runtimeReady', 'st.registered',
    'CU_SUBTITLE', 'CU_MODE_NOTE[', 'panel-dock-toggle']) {
    assert.equal(panel.includes(bad), false, `ComputerUseSettingsCard 不应再含 ${bad}`);
  }
  assert.equal(mcpPanel.includes('ComputerUseCard'), false, 'r352 M5: MCPPanel 不得再残留 ComputerUseCard');
  assert.equal(mcpPanel.includes('CuGrants'), false, 'r352 M5: MCPPanel 不得再残留 CuGrants');
  assert.equal(mcpPanel.includes('/api/computer-use/'), false, 'r352 M5: MCPPanel 不得再请求 /api/computer-use/*');
  assert.equal(grants.includes('cu-grant-foreground'), false, 'CuGrants 不应再有每行前台开关');
  assert.equal(grants.includes('准备环境'), false, 'CuGrants 不应再提「准备环境」');
  assert.ok(panel.includes('POST') || panel.includes("method: 'POST'"));
  assert.ok(panel.includes("'/api/computer-use/enable'"), '安装/卸载走 enable 接口');
  assert.ok(panel.includes('JSON.stringify({ enabled: true })'), '安装请求体为 {enabled:true}');
  assert.ok(panel.includes('JSON.stringify({ enabled: false })'), '卸载请求体为 {enabled:false}');
  assert.ok(panel.includes('thirdPartyLoad'), '第三方开关写 state.json.thirdPartyLoad');
});

check('U3', 'CuGrants 面板 testid、确认框与文案逐字对齐(INTERFACE §2.2)', () => {
  for (const id of ['cu-grants', 'cu-grant-row', 'cu-grant-revoke', 'cu-screen-scope-toggle', 'cu-screen-scope-confirm',
    'cu-foreground-toggle', 'cu-foreground-confirm', 'cu-clipboard-toggle', 'cu-clipboard-confirm',
    'cu-browser-profile-toggle', 'cu-browser-profile-confirm', 'cu-grant-add', 'cu-app-option', 'cu-manual-input']) {
    assert.ok(grants.includes(`data-testid="${id}"`) || grants.includes(`testId: '${id}'`), `缺少 ${id}`);
  }
  const texts = [
    '应用授权',
    '允许前台操控',
    '允许前台操控 · 还剩 ',
    ' 分钟内，AI 可在所有已获准的应用里移动真实鼠标、切换前台窗口。',
    '开启后，AI 可在所有会话里读取和改写剪贴板，剪贴板里可能有密码等敏感内容。',
    '开启后，AI 可接管你已登录的 Chrome、Edge 等浏览器，并带着其中的登录状态访问任意网站。',
    '允许读写剪贴板',
    '允许使用已登录的浏览器',
    '只这个会话 · ',
    'data-scope="always"',
    'data-scope="session"',
    '/session-grants/',
    'DELETE',
  ];
  for (const t of texts) assert.ok(grants.includes(t), `缺少文案/属性:${t}`);
  assert.ok(grants.includes('Math.round('), '剩余分钟按 expiresAt 实算(四舍五入)');
  assert.ok(grants.includes('aria-checked'), '开关应为可检查的 role=switch');
  assert.ok(grants.includes("role=\"switch\""), 'role=switch');
  assert.ok(grants.includes('setInterval'), '到期显示定时刷新');
  assert.ok(grants.includes('X-CGUI-Grant-Token') || grants.includes("'X-CGUI-Grant-Token'"), '扩权请求带面板凭证头');
});

check('U4', '后端路由:已删 /prepare,不再返回旧引擎字段', () => {
  assert.equal(route.includes("'/computer-use/prepare'"), false);
  for (const bad of ['helperPath', 'mcpPath', 'registeredNodeMissing', 'uiaReady']) {
    assert.equal(route.includes(bad), false, `路由不应含旧字段 ${bad}`);
  }
  assert.equal(/\bnodePath\s*[:=(]/.test(route), false, '路由不应再返回 nodePath(仅保留稳定的 stableNodePath 导出)');
  assert.equal(route.includes("'/computer-use/session-grants"), false, '会话撤销由 T5 路由提供,本路由不重复');
});

console.log(`\ncheck-r250-cu-panel-ui: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
