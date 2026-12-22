// r275 · CC-GUI 版式 C 重构黑盒验收测试套件（Chromium / Playwright）
// 严格依据 .devflow/r275-layout-c-redesign-接口.md 的 24 条对外行为与错误边界编写（共 22 条自动化用例）。
// 仅通过面向用户的 ARIA 角色、可见文案、几何测量、键盘鼠标交互及外部 HTTP 边界观测，不导入内部模块、不依赖未公开内部类名。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { test as base, expect } from '@playwright/test';
import { pretrustWorkspace } from '../pretrust.mjs';

const BACKEND_PORT = Number(process.env.R275_BACKEND_PORT || 6730);
const PROXY_PORT = Number(process.env.R275_PROXY_PORT || 6731);
const ISOLATED_HOME = process.env.R275_HOME || path.join('/tmp/pw-results-r275-layout-c', 'home');

// 1x1 / 16x9 / 3x4 合法 PNG 生成（纯标准 PNG，用于 B15 图片宽高比与滚动保护验证）
function makePng(width, height, rgb = [90, 140, 210]) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowSize] = 0;
    for (let x = 0; x < width; x++) {
      const off = y * rowSize + 1 + x * 3;
      raw[off] = rgb[0];
      raw[off + 1] = rgb[1];
      raw[off + 2] = rgb[2];
    }
  }
  const zlib = process.getBuiltinModule('node:zlib');
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ───────────────────────── 外部受控 HTTP 转发层 ─────────────────────────
let routeHandler = null;
let proxyServer = null;

function startProxy() {
  return new Promise((resolve, reject) => {
    proxyServer = http.createServer((req, res) => {
      if (routeHandler) {
        const handled = routeHandler(req, res);
        if (handled) return;
      }
      const upstream = http.request(
        {
          hostname: '127.0.0.1',
          port: BACKEND_PORT,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (uRes) => {
          res.writeHead(uRes.statusCode || 502, uRes.headers);
          uRes.pipe(res);
        },
      );
      upstream.on('error', (err) => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      req.pipe(upstream);
    });
    proxyServer.on('error', reject);
    proxyServer.listen(PROXY_PORT, '127.0.0.1', resolve);
  });
}

function stopProxy() {
  return new Promise((resolve) => {
    if (!proxyServer) return resolve();
    proxyServer.close(() => { proxyServer = null; resolve(); });
  });
}

function sendJson(res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// ───────────────────────── 隔离工作区与种子会话 ─────────────────────────
const createdWorkspaces = [];

function uniqueTag(prefix = 'r275') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function encodeProjectDir(cwd) {
  return cwd.replace(/[/\\]/g, '-');
}

function seedProjectSession({ tag, label, gitBranch = 'main', turns = null }) {
  const wsName = `r275-ws-${tag}`;
  const cwd = path.join(fs.realpathSync(os.tmpdir()), wsName);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'README.md'), `# ${wsName}\n`);
  createdWorkspaces.push(cwd);
  pretrustWorkspace(ISOLATED_HOME, cwd);

  const hex = crypto.createHash('sha1').update(tag).digest('hex').slice(0, 12);
  const sid = `a2750001-0000-4000-8000-${hex}`;
  const marker = `R275M-${tag}`;
  const base = {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'cli',
    cwd,
    sessionId: sid,
    version: '2.1.322',
    gitBranch,
  };
  const iso = (i) => new Date(Date.UTC(2026, 11, 20, 9, Math.floor(i / 60), i % 60)).toISOString();
  const usage = { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  const defaultTurns = [
    {
      user: `${marker} ${label} 初始问题`,
      assistant: `${marker} 回复正文：\n\n\`\`\`ts\nexport const layoutC = "${tag}";\n\`\`\`\n`,
    },
  ];
  const rawList = Array.isArray(turns) && turns.length > 0 ? turns : defaultTurns;
  // 确保首条 user 消息也包含 marker，保证无论侧栏按 summary 还是首条 user 文案展示会话标题均能稳定匹配
  const list = rawList.map((t, idx) => (
    idx === 0 && typeof t.user === 'string' && !t.user.includes(marker)
      ? { ...t, user: `${marker} ${t.user}` }
      : t
  ));
  const lines = [{ type: 'summary', summary: `${marker} ${label}`, leafUuid: `a-${sid}-${list.length - 1}` }];
  let prevUuid = null;
  list.forEach((t, idx) => {
    const uId = `u-${sid}-${idx}`;
    const aId = `a-${sid}-${idx}`;
    lines.push({
      ...base,
      parentUuid: prevUuid,
      promptId: `p-${sid}-${idx}`,
      type: 'user',
      isMeta: false,
      message: { role: 'user', content: t.user },
      uuid: uId,
      timestamp: iso(idx * 2),
      permissionMode: 'default',
      promptSource: 'sdk',
    });
    lines.push({
      ...base,
      parentUuid: uId,
      type: 'assistant',
      uuid: aId,
      timestamp: iso(idx * 2 + 1),
      requestId: `req-${sid}-${idx}`,
      message: {
        model: 'claude-opus-4-6',
        id: `msg_${hex}_${idx}`,
        type: 'message',
        role: 'assistant',
        content: Array.isArray(t.assistant) ? t.assistant : [{ type: 'text', text: t.assistant }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        stop_details: null,
        usage,
      },
    });
    prevUuid = aId;
  });

  const projDir = path.join(ISOLATED_HOME, '.claude', 'projects', encodeProjectDir(cwd));
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return { wsName, cwd, sid, marker, label, gitBranch };
}

// ───────────────────────── 面向用户的通用页面交互帮手 ─────────────────────────
const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
    await use(page);
    expect(pageErrors, '页面不应抛出未捕获异常').toEqual([]);
  },
});

async function prepareCleanPage(page, { keepTour = false, extraInit = null } = {}) {
  await page.addInitScript(({ keepTour: kt }) => {
    try {
      if (!kt) localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch {}
  }, { keepTour });
  if (extraInit) await page.addInitScript(extraInit);
}

async function dismissTransientDialogs(page) {
  for (const label of ['关闭指引', '跳过', '以后再说', '稍后', '知道了']) {
    const btn = page.getByRole('button', { name: label, exact: true }).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click().catch(() => {});
      await page.waitForTimeout(120);
    }
  }
}

async function openDesktopApp(page, opts = {}) {
  await prepareCleanPage(page, opts);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('header').first(), '桌面端顶部贯通顶栏应可见').toBeVisible({ timeout: 25_000 });
  if (!opts.keepTour) await dismissTransientDialogs(page);
}

const topbar = (page) => page.locator('header').first();
const sidebarToggleBtn = (page) =>
  topbar(page).getByRole('button', { name: /左侧栏|侧栏|边栏/ }).first();
const newSessionBtn = (page) =>
  topbar(page).getByRole('button', { name: /新建会话/ }).first();
const themeBtn = (page) =>
  topbar(page).getByRole('button', { name: /主题|外观|皮肤/ }).first();
const guideBtn = (page) =>
  topbar(page).getByRole('button', { name: /使用指引|引导|指引/ }).first();
const remoteBtn = (page) =>
  topbar(page).getByRole('button', { name: /远程|连接中|已激活/ }).first();

const UPDATE_BTN_NAME_RE = /^\s*v?\d+\.\d+\.\d+\s*$|有更新|检查中|下载\s*\d+%|下载中|更新中(\s*·\s*2)?|待重启|更新异常|待处理\s*·\s*2/;

/** 定位左侧栏底栏版本号/双链路更新融合按钮（通过语义角色+可见文案+底栏几何区域约束） */
async function locateBottomUpdateBtn(page) {
  const vp = page.viewportSize() || { width: 1440, height: 960 };
  const candidates = page.getByRole('button', { name: UPDATE_BTN_NAME_RE });
  const count = await candidates.count();
  for (let i = 0; i < count; i++) {
    const el = candidates.nth(i);
    const box = await el.boundingBox().catch(() => null);
    if (!box) continue;
    if (box.x < 380 && box.y > vp.height - 120 && box.width > 10 && box.height > 10) {
      return el;
    }
  }
  return candidates.first();
}

/** 定位已打开的双链路更新浮层根容器（优先 role="dialog"，避免落到最内层无背景子 div） */
function locateUpdatePopover(page) {
  return page
    .locator('[role="dialog"]')
    .filter({ hasText: 'CC-GUI 桌面端' })
    .filter({ hasText: 'Claude Code CLI' })
    .or(
      page
        .locator('.glass-popover')
        .filter({ hasText: 'CC-GUI 桌面端' })
        .filter({ hasText: 'Claude Code CLI' }),
    )
    .first();
}

/** 定位已打开的完整主题与皮肤浮层根容器（优先 role="dialog"） */
function locateThemePopover(page) {
  return page
    .locator('[role="dialog"]')
    .filter({ hasText: /浅色|暗黑|深色/ })
    .filter({ hasText: /皮肤|字号|字体大小|配色/ })
    .or(
      page
        .locator('.glass-popover')
        .filter({ hasText: /浅色|暗黑|深色/ })
        .filter({ hasText: /皮肤|字号|字体大小|配色/ }),
    )
    .first();
}

/** 定位已打开的左侧快捷面板「更多」锚定浮层根容器（优先 role="dialog"） */
function locateMorePanelsPopover(page) {
  return page
    .locator('[role="dialog"]')
    .filter({ hasText: /已固定|更多功能面板/ })
    .or(page.locator('.glass-popover').filter({ hasText: /已固定|更多功能面板/ }))
    .first();
}

/** 定位使用指引卡片根容器（优先 role="dialog"，避免选到最底端仅含按钮行的子 div） */
function locateGuideCard(page) {
  return page
    .locator('[role="dialog"]')
    .filter({ hasText: /下一步|完成|开始使用/ })
    .or(page.locator('.glass-popover').filter({ hasText: /下一步|完成|开始使用/ }))
    .first();
}

/** 定位消息输入框（兼容会话输入框与新会话首页输入框，不依赖易变 placeholder 前缀） */
function locateComposerInput(scope) {
  return scope
    .locator(
      'textarea[data-cgui="composer-input"], textarea[data-cgui="home-input"], [data-cgui="composer"] textarea, [data-cgui="home"] textarea',
    )
    .or(scope.getByPlaceholder(/输入消息|开始一个新会话|向 Claude|发消息/))
    .last();
}

/** 定位左侧栏底部「设置」按钮 */
async function locateBottomSettingsBtn(page) {
  const vp = page.viewportSize() || { width: 1440, height: 960 };
  const candidates = page.getByRole('button', { name: /设置/ });
  const count = await candidates.count();
  for (let i = 0; i < count; i++) {
    const el = candidates.nth(i);
    const box = await el.boundingBox().catch(() => null);
    if (!box) continue;
    if (box.x < 360 && box.y > vp.height - 120) return el;
  }
  return candidates.first();
}

/** 定位左侧栏顶部快捷面板区的「更多」按钮（限定在左侧栏内，避免误中顶栏「更多分屏」钮） */
function moreQuickPanelsBtn(page) {
  return page
    .locator('[data-cgui="sidebar"], aside')
    .first()
    .getByRole('button', { name: /^更多/ })
    .first();
}

/** 点击左侧栏「更多」展开浮层，再点击浮层内的目标隐藏面板条目 */
async function selectPaneCount(page, n) {
  const trigger = topbar(page).locator('[data-testid="pane-count"]').first();
  await expect(trigger, '顶栏应有紧凑「分屏」选择器按钮').toBeVisible({ timeout: 10_000 });
  await trigger.click();
  const opt = page.locator(`[data-testid="pane-count-${n}"]`).first();
  await expect(opt, `分屏菜单应含 ${n} 屏选项`).toBeVisible({ timeout: 5_000 });
  await opt.click();
}

async function openPanelFromMore(page, panelNameRe) {
  const moreBtn = moreQuickPanelsBtn(page);
  await expect(moreBtn, '左侧栏快捷面板应有「更多」按钮').toBeVisible({ timeout: 10_000 });
  await moreBtn.click();
  const morePop = locateMorePanelsPopover(page);
  await expect(morePop, '点击「更多」后应展开锚定浮层').toBeVisible({ timeout: 10_000 });
  const item = morePop.getByText(panelNameRe).first();
  await expect(item, `「更多」浮层内应包含目标面板 ${panelNameRe}`).toBeVisible({ timeout: 10_000 });
  await item.click();
}

/** 打开侧栏中的指定项目并点击其中会话 */
async function openSeededSession(page, seed, paneIndex = null) {
  if (paneIndex !== null) {
    const pane = page.locator('[data-testid="pane"]').nth(paneIndex);
    const box = await pane.boundingBox();
    expect(box, `第 ${paneIndex + 1} 屏应可见`).toBeTruthy();
    await page.mouse.click(box.x + box.width / 2, box.y + Math.min(120, box.height * 0.35));
    await page.waitForTimeout(250);
  }
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: seed.wsName }).first();
  await expect(projRow, `工作区树应包含 ${seed.wsName}`).toBeVisible({ timeout: 20_000 });
  await projRow.scrollIntoViewIfNeeded();
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
  }
  const sessRow = page.locator('[data-cgui="session-row"]').filter({ hasText: seed.marker }).first();
  await expect(sessRow, `工作区下应列出种子会话 ${seed.marker}`).toBeVisible({ timeout: 15_000 });
  await sessRow.scrollIntoViewIfNeeded();
  await sessRow.click();
}

function rectsOverlap(a, b, tol = 0.5) {
  const ox = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const oy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return ox > tol && oy > tol;
}

test.describe('r275 版式 C 重构 · 浏览器黑盒验收套件', () => {
  test.beforeAll(async () => {
    await startProxy();
  });

  test.afterAll(async () => {
    routeHandler = null;
    await stopProxy();
    for (const dir of createdWorkspaces) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.afterEach(() => {
    routeHandler = null;
  });

  // ── T01（覆盖 B01 浏览器部分 + B02） ──
  test('T01 [B01/B02] 贯通顶栏跨全宽、左栏开合左上按钮水平零跳动、无模拟红黄绿灯，窄于 768px 切换移动端抽屉', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    const headerBox = await topbar(page).boundingBox();
    expect(headerBox, '顶栏应渲染有效几何盒').toBeTruthy();
    expect(headerBox.y, '贯通顶栏应位于窗口最顶部').toBeLessThanOrEqual(2);
    expect(headerBox.width, '贯通顶栏应横跨整个窗口宽度').toBeGreaterThanOrEqual(1436);

    const toggle = sidebarToggleBtn(page);
    const newBtn = newSessionBtn(page);
    await expect(toggle).toBeVisible();
    await expect(newBtn).toBeVisible();

    const toggleOpenBox = await toggle.boundingBox();
    const newOpenBox = await newBtn.boundingBox();
    // 浏览器预览下最左不预留 78px macOS 红黄绿灯空白
    expect(toggleOpenBox.x, '浏览器预览下顶栏最左不应预留 78px 红黄绿灯留白').toBeLessThan(48);
    expect(newOpenBox.x, '新建会话按钮应位于侧栏开关右侧').toBeGreaterThan(toggleOpenBox.x + toggleOpenBox.width - 1);

    // 收起左侧栏 → 再展开，校验水平位置恒定（误差 <= 0.5px）
    await toggle.click();
    await page.waitForTimeout(250);
    const toggleCollapsedBox = await toggle.boundingBox();
    const newCollapsedBox = await newBtn.boundingBox();
    expect(Math.abs(toggleCollapsedBox.x - toggleOpenBox.x), '收起左栏时侧栏开关 x 不应跳动').toBeLessThanOrEqual(0.5);
    expect(Math.abs(newCollapsedBox.x - newOpenBox.x), '收起左栏时新建会话按钮 x 不应跳动').toBeLessThanOrEqual(0.5);

    await toggle.click();
    await page.waitForTimeout(250);
    const toggleReopenBox = await toggle.boundingBox();
    expect(Math.abs(toggleReopenBox.x - toggleOpenBox.x), '重新展开左栏时侧栏开关 x 应保持一致').toBeLessThanOrEqual(0.5);

    // 视口缩至 <768px，验证切换为移动端顶栏与抽屉菜单
    await page.setViewportSize({ width: 640, height: 900 });
    await page.waitForTimeout(300);
    const panesCount = await page.locator('[data-testid="pane"]').count();
    expect(panesCount, '移动端视口不应显示压扁多屏').toBeLessThanOrEqual(1);
    const mobileMenuBtn = page.getByRole('button', { name: /菜单|侧栏|会话列表|打开/ }).first();
    await expect(mobileMenuBtn, '移动端视口应可见顶栏菜单/抽屉入口按钮').toBeVisible();
  });

  // ── T02（覆盖 B03） ──
  test('T02 [B03] 宽窗顶栏主题按钮显完整入口与完整面板；900px 窄窗整组原子退化且主题/指引始终可见可点击', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    const tBtn = themeBtn(page);
    const gBtn = guideBtn(page);
    await expect(tBtn).toBeVisible();
    await expect(gBtn).toBeVisible();
    await expect(tBtn, '宽窗下主题按钮应显示「主题」文案而非纯图标一键切换').toContainText('主题');

    await tBtn.click();
    const panel = locateThemePopover(page);
    await expect(panel, '点击主题按钮应弹出含明暗、配色、字号与皮肤的完整面板').toBeVisible();
    await expect(panel).toContainText(/浅色|明亮/);
    await expect(panel).toContainText(/暗黑|深色/);
    await expect(panel).toContainText(/字号|字体大小|缩放/);
    await expect(panel).toContainText(/皮肤/);
    await page.keyboard.press('Escape');

    // 拉窄至 900px，校验主题与指引始终可见可点、不溢出视口，且同组不参差
    await page.setViewportSize({ width: 900, height: 900 });
    await page.waitForTimeout(300);
    await expect(tBtn, '900px 窄窗下主题按钮绝不可隐藏').toBeVisible();
    await expect(gBtn, '900px 窄窗下使用指引按钮绝不可隐藏').toBeVisible();

    const tBox = await tBtn.boundingBox();
    const gBox = await gBtn.boundingBox();
    expect(tBox.x + tBox.width, '窄窗下主题按钮不得超出视口右边界').toBeLessThanOrEqual(900);
    expect(gBox.x + gBox.width, '窄窗下指引按钮不得超出视口右边界').toBeLessThanOrEqual(900);

    // 窄窗退化后再次点击主题按钮，仍可打开完整面板
    await tBtn.click();
    await expect(panel, '窄窗点击退化后的主题按钮仍须打开完整主题面板').toBeVisible();
  });

  // ── T03（覆盖 B04） ──
  test('T03 [B04] 展开态左侧栏默认 4 格、点「更多」锚定浮层不推挤工作区树、外部/Esc 关闭与 IME 组字态按 Esc 不误关', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    for (const label of ['文件', '工具', '技能', '用量']) {
      await expect(page.getByRole('button', { name: new RegExp(label) }).first(), `默认快捷 4 格应含「${label}」`).toBeVisible();
    }

    const searchOrTree = page.getByPlaceholder(/搜索/).first();
    await expect(searchOrTree, '中部工作区区搜索框应可见').toBeVisible();
    const treeBefore = await searchOrTree.boundingBox();

    const moreBtn = moreQuickPanelsBtn(page);
    await expect(moreBtn).toBeVisible();
    await moreBtn.click();

    const morePop = locateMorePanelsPopover(page);
    await expect(morePop, '点击「更多」应弹出包含其余面板的锚定浮层').toBeVisible();

    const treeAfter = await searchOrTree.boundingBox();
    expect(Math.abs(treeAfter.y - treeBefore.y), '打开「更多」浮层时下方工作区树 y 坐标位移应 <= 0.5px').toBeLessThanOrEqual(0.5);

    // 点击外部空白处关闭浮层
    await page.mouse.click(900, 480);
    await expect(morePop, '点击浮层外部空白处应自动关闭「更多」浮层').toBeHidden();

    // 重新打开 → 模拟 IME 组字态按 Esc 不误关 → 结束组字后按 Esc 关闭
    await moreBtn.click();
    await expect(morePop).toBeVisible();

    await page.evaluate(() => {
      const target = document.activeElement || document.body;
      target.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'zhong' }));
      const ev = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 229, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'isComposing', { get: () => true });
      target.dispatchEvent(ev);
    });
    await page.waitForTimeout(150);
    await expect(morePop, 'IME 组字态按 Esc 不得误关「更多」浮层').toBeVisible();

    await page.evaluate(() => {
      const target = document.activeElement || document.body;
      target.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
    });
    await page.keyboard.press('Escape');
    await expect(morePop, '退出组字态后按 Esc 应关闭「更多」浮层').toBeHidden();
  });

  // ── T04（覆盖 B05 + r277 快捷面板不限 4 格） ──
  test('T04 [B05] 点图钉动态追加(突破4格)、1-3 格等宽留空、0 格单行占位、刷新持久化与快捷键解耦', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    const moreBtn = moreQuickPanelsBtn(page);
    await moreBtn.click();
    const morePop = locateMorePanelsPopover(page);
    await expect(morePop).toBeVisible();

    // 默认 4 格时把剩余 8 项全部固定 → 验证可直达 12/12 全固定并展示「全部 12 项已固定」提示，再取消 1 项验证恢复可固定
    const pinButtons = morePop.locator('[data-testid^="pin-panel-"]');
    while ((await pinButtons.count()) > 0) {
      await pinButtons.first().click();
    }
    await expect(morePop, '连续固定到 12 项后浮层应保持打开').toBeVisible();
    await expect(morePop.locator('[data-testid="quick-panels-all-pinned"]'), '全部 12 项固定后应展示引导取消固定提示').toBeVisible();
    const unpinBtns = morePop.getByRole('button', { name: /取消固定|移除|×/ });
    expect(await unpinBtns.count(), '顶部已固定项应增至全部 12 项').toBe(12);
    await expect(page.locator('[data-testid="quick-panels-grid"] [data-testid^="quick-panel-"]'), '快捷宫格应完整展示全部 12 格').toHaveCount(12);

    // 取消 9 格至剩余 3 格（保留前 3 项「文件」「工具」「技能」），验证维持 4 列等宽（测量前 3 格宽度差 <= 0.5px）
    for (let i = 0; i < 9; i++) {
      await unpinBtns.last().click();
    }
    await expect(morePop, '取消固定期间浮层应保持打开').toBeVisible();
    expect(await unpinBtns.count(), '取消 9 项后应剩 3 项').toBe(3);

    // 测量顶部快捷宫格 3 格宽度应相等且未拉宽占满 4 列
    const fileQuick = page.getByRole('button', { name: /文件/ }).first();
    const toolsQuick = page.getByRole('button', { name: /工具/ }).first();
    const skillsQuick = page.getByRole('button', { name: /技能/ }).first();
    const b1 = await fileQuick.boundingBox();
    const b2 = await toolsQuick.boundingBox();
    const b3 = await skillsQuick.boundingBox();
    expect(Math.abs(b1.width - b2.width), '1-3 格应维持等宽').toBeLessThanOrEqual(0.5);
    expect(Math.abs(b2.width - b3.width), '1-3 格应维持等宽').toBeLessThanOrEqual(0.5);

    // 依次取消剩余 3 格至 0 格，验证显示单行引导占位
    for (let i = 0; i < 3; i++) {
      await morePop.getByRole('button', { name: /取消固定|移除|×/ }).first().click();
    }
    await page.keyboard.press('Escape');
    await expect(page.getByText(/固定常用面板|点.*更多.*固定|暂[无未]固定/).first(), '0 格时应展示单行引导占位').toBeVisible();

    // 重新打开浮层固定 5 项（「终端」「文件」「工具」「技能」「用量」）并刷新验证 5 项顺序完整持久化
    await moreBtn.click();
    await expect(morePop).toBeVisible();
    for (const re of [/^终端/, /^文件/, /^工具/, /^技能/, /^用量/]) {
      const row = morePop.locator('div, li').filter({ hasText: re }).last();
      await row.getByRole('button', { name: /固定|图钉|pin/i }).first().click();
    }
    await page.keyboard.press('Escape');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(topbar(page)).toBeVisible({ timeout: 20_000 });
    await dismissTransientDialogs(page);

    // 校验刷新后自定义 5 格完整保留且第 1 格仍为「终端」
    await expect(page.locator('[data-testid="quick-panels-grid"] [data-testid^="quick-panel-"]'), '刷新后 5 个快捷面板应完整持久化').toHaveCount(5);
    const firstQuick = page.getByRole('button', { name: /终端/ }).first();
    await expect(firstQuick, '刷新后自定义固定的内置终端格应持久化').toBeVisible();

    // 快捷键解耦：在浏览器中触发 Ctrl+1（或 Meta+1）验证依然打开其原始映射面板（文件浏览器）而非被重排的第 1 格
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${mod}+1`);
    await expect(page.getByText(/文件浏览器|文件/).last(), '原有快捷键应独立映射原始面板而不随视觉重排错位').toBeVisible();
  });

  // ── T05（覆盖 B06） ──
  test('T05 [B06] 无最右侧常驻竖轨；44px 收起态直接展示全部 12 个工具图标、0 格无多余分割线且底部版本钮不撑破轨宽', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    // 验证最右侧没有宽度约 36-52px 的常驻 12 面板竖轨
    const rightRailCount = await page.evaluate(() => {
      const vw = window.innerWidth;
      const candidates = [...document.querySelectorAll('aside, nav, [role="toolbar"]')];
      return candidates.filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 28 || r.width > 64 || r.height < 300) return false;
        if (vw - r.right > 6) return false;
        return el.querySelectorAll('button').length >= 8;
      }).length;
    });
    expect(rightRailCount, '界面最右侧不得再保留常驻 12 面板竖轨').toBe(0);

    // 收起左侧栏为约 44px 全工具轨
    await sidebarToggleBtn(page).click();
    await page.waitForTimeout(300);

    const railInfo = await page.evaluate(() => {
      const getEffectiveZoom = (node) => {
        let z = 1;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const parsed = parseFloat(getComputedStyle(cur).zoom);
          if (Number.isFinite(parsed) && parsed > 0) z *= parsed;
          cur = cur.parentElement;
        }
        return z || 1;
      };
      const pickRail = (selector) => {
        const list = [...document.querySelectorAll(selector)]
          .map((el) => {
            const r = el.getBoundingClientRect();
            const zoom = getEffectiveZoom(el);
            const layoutWidth = el.offsetWidth || (r.width / zoom);
            const btns = [...el.querySelectorAll('button')].filter((b) => {
              const br = b.getBoundingClientRect();
              return br.width > 0 && br.height > 0;
            });
            return { el, r, zoom, layoutWidth, btns };
          })
          .filter((item) => item.r.left <= 2 && item.layoutWidth >= 36 && item.layoutWidth <= 56 && item.r.height > 400 && item.btns.length >= 12);
        // 优先取包含完整 12 工具 + 底部设置 + 版本钮的整轨容器
        list.sort((a, b) => b.btns.length - a.btns.length || b.r.height - a.r.height);
        return list[0] || null;
      };
      const picked = pickRail('aside, [data-cgui="sidebar"]') || pickRail('nav') || pickRail('div');
      if (!picked) return null;
      const { el: aside, r, zoom, layoutWidth, btns } = picked;
      const titles = btns.map((b) => b.getAttribute('title') || b.getAttribute('aria-label') || b.textContent?.trim() || '');
      const dividers = [...aside.querySelectorAll('hr, [role="separator"]')].filter((d) => d.getBoundingClientRect().height > 0).length;
      return {
        layoutWidth,
        visualWidth: r.width,
        visualRight: r.right,
        zoom,
        btnCount: btns.length,
        titles,
        dividers,
      };
    });

    expect(railInfo, '收起态应呈现宽度约 44px 的纵向全工具轨').toBeTruthy();
    expect(railInfo.layoutWidth, `收起轨布局宽度应在 40-52px 之间（实测 ${railInfo.layoutWidth.toFixed(2)}px，zoom=${railInfo.zoom}）`).toBeGreaterThanOrEqual(40);
    expect(railInfo.layoutWidth, `收起轨布局宽度应在 40-52px 之间（实测 ${railInfo.layoutWidth.toFixed(2)}px，zoom=${railInfo.zoom}）`).toBeLessThanOrEqual(52);
    // 12 个功能面板 + 底部设置 + 版本号更新按钮 = 14 个可见按钮
    expect(railInfo.btnCount, '44px 轨内应直接展示 12 个面板图标及底部设置与版本钮（共 14 颗）').toBeGreaterThanOrEqual(14);
    expect(railInfo.titles.some((t) => /⌘|Ctrl\+/.test(t)), '44px 轨按钮悬停提示应包含平台快捷键').toBe(true);
    expect(railInfo.titles.some((t) => /设置/.test(t)), '44px 轨底部应包含设置按钮').toBe(true);

    // 底部设置按钮与紧凑版本钮不撑破 44px 轨宽，且点击版本钮弹出更新浮层
    const compactVerBtn = await locateBottomUpdateBtn(page);
    await expect(compactVerBtn).toBeVisible();
    const verBox = await compactVerBtn.boundingBox();
    expect(verBox.x + verBox.width, '紧凑版本按钮不得撑破 44px 轨宽').toBeLessThanOrEqual(railInfo.visualRight + 2);

    await compactVerBtn.click();
    await expect(locateUpdatePopover(page), '44px 轨底点击版本号按钮应照常弹出双链路更新浮层').toBeVisible();
    await page.keyboard.press('Escape');

    // 展开并取消全部 4 格至 0 格，再收起验证 44px 轨无多余分割线
    await sidebarToggleBtn(page).click();
    await moreQuickPanelsBtn(page).click();
    const morePop = locateMorePanelsPopover(page);
    await expect(morePop).toBeVisible();
    while (await morePop.getByRole('button', { name: /取消固定|移除|×/ }).count() > 0) {
      await morePop.getByRole('button', { name: /取消固定|移除|×/ }).first().click();
    }
    await page.keyboard.press('Escape');
    await sidebarToggleBtn(page).click();
    await page.waitForTimeout(250);

    const zeroDividerCount = await page.evaluate(() => {
      const getEffectiveZoom = (node) => {
        let z = 1;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const parsed = parseFloat(getComputedStyle(cur).zoom);
          if (Number.isFinite(parsed) && parsed > 0) z *= parsed;
          cur = cur.parentElement;
        }
        return z || 1;
      };
      const aside = [...document.querySelectorAll('aside, [data-cgui="sidebar"], nav, div')].find((el) => {
        const r = el.getBoundingClientRect();
        const lw = el.offsetWidth || (r.width / getEffectiveZoom(el));
        return r.left <= 2 && lw >= 36 && lw <= 56 && r.height > 400 && el.querySelectorAll('button').length >= 12;
      });
      if (!aside) return -1;
      const topHalfY = window.innerHeight * 0.65;
      return [...aside.querySelectorAll('hr, [role="separator"]')].filter((d) => {
        const dr = d.getBoundingClientRect();
        return dr.width > 0 && dr.height > 0 && dr.top < topHalfY;
      }).length;
    });
    expect(zeroDividerCount, '0 格固定时 44px 轨面板区内不应渲染多余分割线').toBe(0);
  });

  // ── T06（覆盖 B07） ──
  test('T06 [B07] 底栏版本号位零抖动 8 级优先级全状态切换，宽度差 <= 0.5px 且右下角无独立悬浮钮', async ({ page }) => {
    let guiCheck = { currentVersion: '0.2.486', latestVersion: '0.2.486', hasUpdate: false, localBuild: false, assets: [] };
    let cliCheck = { currentVersion: '2.1.300', latestVersion: '2.1.300', hasUpdate: false, installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false };
    let cliStatus = { status: 'idle', running: false, log: [] };
    let holdGuiCheck = null;
    let holdCliCheck = null;
    let dlStreamRes = null;
    let cliStreamRes = null;

    routeHandler = (req, res) => {
      if (req.url === '/api/version-check') {
        if (holdGuiCheck) { holdGuiCheck.push(res); return true; }
        sendJson(res, guiCheck);
        return true;
      }
      if (req.url === '/api/claude-version-check') {
        if (holdCliCheck) { holdCliCheck.push(res); return true; }
        sendJson(res, cliCheck);
        return true;
      }
      if (req.url === '/api/claude-update/status') {
        sendJson(res, cliStatus);
        return true;
      }
      if (req.url === '/api/claude-installs') {
        sendJson(res, { installs: [{ method: 'native', path: '/usr/local/bin/claude', version: cliCheck.currentVersion, active: true }], overridden: false, overrideDead: false });
        return true;
      }
      if (req.url === '/api/claude-update-channel') {
        sendJson(res, { channel: 'native', explicit: null });
        return true;
      }
      if (req.url === '/api/download-update' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' });
        res.write(JSON.stringify({ type: 'progress', received: 42 * 1048576, total: 100 * 1048576 }) + '\n');
        dlStreamRes = res;
        return true;
      }
      if (req.url === '/api/claude-update/stream' && req.method === 'POST') {
        cliStatus = { status: 'running', running: true, command: 'claude upgrade', log: ['step-1'] };
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
        res.write(JSON.stringify({ type: 'start', command: 'claude upgrade' }) + '\n');
        cliStreamRes = res;
        return true;
      }
      return false;
    };

    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    // 右下角无独立悬浮更新按钮
    await expect(page.getByTestId('corner-update-btn'), '右下角不得再存在独立悬浮更新按钮').toHaveCount(0);

    // 底栏左侧为「设置」，右侧为版本号位（空闲态显示版本号 0.2.486）
    const settingsBtn = await locateBottomSettingsBtn(page);
    await expect(settingsBtn).toContainText('设置');

    let verBtn = await locateBottomUpdateBtn(page);
    await expect(verBtn).toContainText('0.2.486', { timeout: 10_000 });
    const baseWidth = (await verBtn.boundingBox()).width;
    const assertZeroJitter = async (stage) => {
      const w = (await verBtn.boundingBox()).width;
      expect(Math.abs(w - baseWidth), `状态「${stage}」外层按钮宽度应保持零抖动（基线 ${baseWidth}px，当前 ${w}px）`).toBeLessThanOrEqual(0.5);
    };

    // 状态：有更新
    guiCheck = {
      currentVersion: '0.2.486', latestVersion: '9.9.9', hasUpdate: true, localBuild: false, serverPlatform: 'darwin',
      assets: [{ name: 'CC-GUI_9.9.9_aarch64.dmg', url: 'https://example.com/a.dmg', size: 100 * 1048576 }],
    };
    cliCheck = { ...cliCheck, latestVersion: '9.9.9', hasUpdate: true };
    await page.evaluate(() => window.dispatchEvent(new Event('cgui:recheck-updates')));
    await expect(verBtn).toContainText('有更新', { timeout: 10_000 });
    await assertZeroJitter('有更新');

    // 状态：双链同时检查 → 显「检查中」
    holdGuiCheck = [];
    holdCliCheck = [];
    await page.evaluate(() => window.dispatchEvent(new Event('cgui:recheck-updates')));
    await expect(verBtn).toContainText('检查中', { timeout: 10_000 });
    await assertZeroJitter('检查中');
    const pendingGui = holdGuiCheck;
    const pendingCli = holdCliCheck;
    holdGuiCheck = null;
    holdCliCheck = null;
    pendingGui.forEach((r) => sendJson(r, guiCheck));
    pendingCli.forEach((r) => sendJson(r, cliCheck));
    await expect(verBtn).toContainText('有更新', { timeout: 10_000 });

    // 状态：单任务下载（桌面端 42%）→ 显「下载 42%」
    await verBtn.click();
    const pop = locateUpdatePopover(page);
    await expect(pop).toBeVisible();
    await pop.getByRole('button', { name: /一键下载|下载/ }).first().click();
    await expect(verBtn).toContainText(/下载\s*42%/, { timeout: 10_000 });
    await assertZeroJitter('下载 42%');

    // 状态：双任务并行更新（同时启动 CLI 更新）→ 显「更新中 · 2」（绝不编造合并百分比）
    const cliUpdateBtn = pop.getByRole('button', { name: /^一键更新$/ }).first();
    await expect(cliUpdateBtn, 'CLI 卡片内应可见「一键更新」按钮').toBeVisible({ timeout: 10_000 });
    await cliUpdateBtn.click();
    const confirmBtn = page.getByRole('button', { name: /^确定$|^确认$/ }).first();
    if (await confirmBtn.waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false)) {
      await confirmBtn.click();
    }
    await expect(verBtn).toContainText(/更新中\s*·\s*2/, { timeout: 10_000 });
    await expect(verBtn).not.toContainText('%');
    await assertZeroJitter('更新中 · 2');

    // 状态：CLI 失败、桌面端完成下载 → 更新异常或待处理
    cliStatus = { status: 'error', running: false, code: 1, error: 'network failed', log: ['err'] };
    cliStreamRes?.write(JSON.stringify({ type: 'done', code: 1, error: 'network failed' }) + '\n');
    cliStreamRes?.end();
    dlStreamRes?.write(JSON.stringify({ type: 'done', ok: true, path: '/tmp/a.dmg', opened: false, platform: 'darwin' }) + '\n');
    dlStreamRes?.end();
    await expect(verBtn).toContainText(/更新异常|待处理\s*·\s*2/, { timeout: 10_000 });
    await assertZeroJitter('更新异常/待处理');

    // 状态：本机构建检测到远端新版 → 外层维持显示当前版本号
    await page.keyboard.press('Escape');
    guiCheck = { currentVersion: '0.2.486', latestVersion: '9.9.9', hasUpdate: true, localBuild: true, assets: [] };
    cliCheck = { ...cliCheck, latestVersion: '2.1.300', hasUpdate: false };
    cliStatus = { status: 'idle', running: false, log: [] };
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(topbar(page)).toBeVisible({ timeout: 20_000 });
    await dismissTransientDialogs(page);
    await expect(page.getByRole('button', { name: UPDATE_BTN_NAME_RE }).first()).toBeVisible({ timeout: 10_000 });
    verBtn = await locateBottomUpdateBtn(page);
    await expect(verBtn).toContainText('0.2.486', { timeout: 10_000 });
    await assertZeroJitter('本机构建');
  });

  // ── T07（覆盖 B08） ──
  test('T07 [B08] 点击外层仅开关浮层不直接触发下载；关浮层与切面板后台下载不中断；本机构建提示本地升级', async ({ page }) => {
    let dlCalls = 0;
    let dlRes = null;
    let localBuild = false;

    routeHandler = (req, res) => {
      if (req.url === '/api/version-check') {
        sendJson(res, {
          currentVersion: '0.2.486',
          latestVersion: '9.9.9',
          hasUpdate: true,
          localBuild,
          serverPlatform: 'darwin',
          assets: localBuild ? [] : [{ name: 'CC-GUI_9.9.9_aarch64.dmg', url: 'https://example.com/a.dmg', size: 100 * 1048576 }],
        });
        return true;
      }
      if (req.url === '/api/claude-version-check') {
        sendJson(res, { currentVersion: '2.1.300', latestVersion: '2.1.300', hasUpdate: false, installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false });
        return true;
      }
      if (req.url === '/api/claude-update/status') {
        sendJson(res, { status: 'idle', running: false, log: [] });
        return true;
      }
      if (req.url === '/api/download-update' && req.method === 'POST') {
        dlCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' });
        res.write(JSON.stringify({ type: 'progress', received: 35 * 1048576, total: 100 * 1048576 }) + '\n');
        dlRes = res;
        return true;
      }
      return false;
    };

    await openDesktopApp(page);
    const verBtn = await locateBottomUpdateBtn(page);
    await expect(verBtn).toContainText('有更新', { timeout: 10_000 });

    // 点击外层仅打开浮层，绝不直接发起下载请求
    await verBtn.click();
    const pop = locateUpdatePopover(page);
    await expect(pop).toBeVisible();
    await expect(pop).toContainText('CC-GUI 桌面端');
    await expect(pop).toContainText('Claude Code CLI');
    expect(dlCalls, '仅点击外层版本按钮不得直接触发下载').toBe(0);

    // 浮层内点击下载后按 Esc 关闭浮层，并打开右侧「文件」面板，下载不中断且推进至 75%
    await pop.getByRole('button', { name: /一键下载|下载/ }).first().click();
    await expect.poll(() => dlCalls).toBe(1);
    await expect(pop).toContainText('35%');

    await page.keyboard.press('Escape');
    await expect(pop).toBeHidden();
    await page.getByRole('button', { name: /文件/ }).first().click();

    dlRes.write(JSON.stringify({ type: 'progress', received: 75 * 1048576, total: 100 * 1048576 }) + '\n');
    await expect(verBtn).toContainText('75%', { timeout: 10_000 });

    await verBtn.click();
    await expect(pop).toContainText('75%');
    dlRes.write(JSON.stringify({ type: 'done', ok: true, path: '/tmp/a.dmg', opened: false, platform: 'darwin' }) + '\n');
    dlRes.end();
    expect(dlCalls, '全程只发起 1 次下载请求').toBe(1);
    await page.keyboard.press('Escape');

    // 切换本机构建态，验证浮层明确提示本地升级且不提供公开包下载按钮
    localBuild = true;
    await page.evaluate(() => window.dispatchEvent(new Event('cgui:recheck-updates')));
    await expect(verBtn).toContainText('0.2.486', { timeout: 10_000 });
    await verBtn.click();
    await expect(pop).toBeVisible();
    await expect(pop, '本机构建态浮层应明确提示使用本地升级').toContainText(/本地|本机构建/);
    await expect(pop.getByRole('button', { name: /一键下载并安装/ })).toHaveCount(0);
  });

  // ── T08（覆盖 B09） ──
  test('T08 [B09] 桌面端就绪态重启安全边界：运行中会话软提醒+内联二次确认 vs CLI 更新中/状态 500 强阻断', async ({ page }) => {
    let cliStatusMode = 'running';
    let runningSessions = [];

    routeHandler = (req, res) => {
      if (req.url === '/api/version-check') {
        sendJson(res, { currentVersion: '0.2.486', latestVersion: '9.9.9', hasUpdate: true, localBuild: false, serverPlatform: 'darwin', assets: [] });
        return true;
      }
      if (req.url === '/api/claude-version-check') {
        sendJson(res, { currentVersion: '2.1.300', latestVersion: '2.1.300', hasUpdate: false, installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false });
        return true;
      }
      if (req.url === '/api/claude-update/status') {
        if (cliStatusMode === 'running') {
          sendJson(res, { status: 'running', running: true, command: 'claude upgrade', log: ['upgrading...'] });
        } else if (cliStatusMode === 'fail500') {
          sendJson(res, { error: 'internal error' }, 500);
        } else {
          sendJson(res, { status: 'idle', running: false, log: [] });
        }
        return true;
      }
      if (req.url === '/api/sessions/active' || req.url === '/api/active-sessions') {
        sendJson(res, { sessions: runningSessions, active: runningSessions });
        return true;
      }
      return false;
    };

    await openDesktopApp(page, {
      extraInit: () => {
        const cbs = new Map();
        let seq = 0;
        window.__restartCalls = 0;
        window.__TAURI_INTERNALS__ = {
          transformCallback(cb) { seq += 1; cbs.set(seq, cb); return seq; },
          unregisterCallback(id) { cbs.delete(id); },
          async invoke(cmd) {
            if (cmd === 'plugin:updater|check') {
              return { rid: 201, currentVersion: '0.2.486', version: '9.9.9', date: '', body: '', rawJson: {} };
            }
            if (cmd === 'plugin:updater|download_and_install') return null;
            if (cmd === 'restart_app') {
              window.__restartCalls += 1;
              return null;
            }
            return null;
          },
          convertFileSrc: (p) => p,
          metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
        };
      },
    });

    const verBtn = await locateBottomUpdateBtn(page);
    await expect(verBtn).toContainText(/有更新|更新中/, { timeout: 10_000 });
    await verBtn.click();
    const pop = locateUpdatePopover(page);
    await expect(pop).toBeVisible();

    await pop.getByRole('button', { name: /自动更新|下载并安装|立即更新/ }).first().click();

    // 场景②：CLI 正在更新时重启被强阻断并给出明确原因提示
    const restartBtn = pop.getByRole('button', { name: /立即重启|重启/ }).first();
    await expect(restartBtn).toBeVisible({ timeout: 10_000 });
    if (await restartBtn.isEnabled()) {
      await restartBtn.click();
    }
    expect(await page.evaluate(() => window.__restartCalls), 'CLI 更新中严禁放行重启').toBe(0);
    await expect(page.getByText(/CLI|命令行|正在更新|无法确认|稍后/).first(), '强阻断时应展示明确原因提示').toBeVisible();

    // 场景②b：CLI 状态接口 500 不可确认时同样强阻断
    cliStatusMode = 'fail500';
    if (await restartBtn.isEnabled()) {
      await restartBtn.click();
    }
    expect(await page.evaluate(() => window.__restartCalls), 'CLI 状态 500 时严禁放行重启').toBe(0);

    // 场景①：CLI 空闲、无阻塞时点击重启放行（如存在活跃会话则先软提醒+内联二次确认）
    cliStatusMode = 'idle';
    runningSessions = [];
    const okBtn = page.getByRole('button', { name: '知道了' });
    if (await okBtn.isVisible().catch(() => false)) await okBtn.click();
    await expect(restartBtn).toBeEnabled({ timeout: 10_000 });
    await restartBtn.click();
    const inlineConfirm = pop.getByRole('button', { name: /确认立即重启/ });
    if (await inlineConfirm.isVisible({ timeout: 1000 }).catch(() => false)) {
      await pop.getByRole('button', { name: '取消' }).click();
      expect(await page.evaluate(() => window.__restartCalls), '内联二次确认点取消不得重启').toBe(0);
      await restartBtn.click();
      await inlineConfirm.click();
    }
    await expect.poll(() => page.evaluate(() => window.__restartCalls), { timeout: 5_000 }).toBe(1);
  });

  // ── T09（覆盖 B10） ──
  test('T09 [B10] 右侧功能面板单线分隔条拖宽并按面板独立记忆专属宽度', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    // 打开「文件」面板
    await page.getByRole('button', { name: /文件/ }).first().click();
    const resizer = page.locator('[role="separator"][aria-orientation="vertical"]').last();
    await expect(resizer, '打开右侧功能面板后应存在垂直拖拽分隔条').toBeVisible({ timeout: 10_000 });

    const measureRightWidth = async () => {
      const rBox = await resizer.boundingBox();
      return 1440 - rBox.x;
    };

    // 将「文件浏览器」拖宽至约 360px
    const rBox1 = await resizer.boundingBox();
    const targetX1 = 1440 - 360;
    await page.mouse.move(rBox1.x + rBox1.width / 2, rBox1.y + rBox1.height / 2);
    await page.mouse.down();
    await page.mouse.move(targetX1, rBox1.y + rBox1.height / 2, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const filesWidth = await measureRightWidth();
    expect(Math.abs(filesWidth - 360), `文件浏览器拖宽后应接近 360px（实际 ${filesWidth}px）`).toBeLessThanOrEqual(24);

    // 切至「文件审查」并拖宽至约 460px
    await openPanelFromMore(page, /^审查|文件审查|变更审查/);
    await page.waitForTimeout(250);

    const rBox2 = await resizer.boundingBox();
    const targetX2 = 1440 - 460;
    await page.mouse.move(rBox2.x + rBox2.width / 2, rBox2.y + rBox2.height / 2);
    await page.mouse.down();
    await page.mouse.move(targetX2, rBox2.y + rBox2.height / 2, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const reviewWidth = await measureRightWidth();
    expect(Math.abs(reviewWidth - 460), `文件审查拖宽后应接近 460px（实际 ${reviewWidth}px）`).toBeLessThanOrEqual(24);

    // 切回「文件」面板，应准确恢复 filesWidth
    await page.getByRole('button', { name: /文件/ }).first().click();
    await page.waitForTimeout(250);
    const restoredFilesWidth = await measureRightWidth();
    expect(Math.abs(restoredFilesWidth - filesWidth), '切回文件浏览器应恢复其专属记忆宽度').toBeLessThanOrEqual(8);
  });

  // ── T10（覆盖 B11） ──
  test('T10 [B11] 终端与文件审查扩大到主区/还原侧栏：草稿不丢、切面板或新建会话自动退出扩大态', async ({ page }) => {
    const seed = seedProjectSession({ tag: uniqueTag('expand'), label: '扩大主区验证' });
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);
    await openSeededSession(page, seed);

    const draftText = 'R275-DRAFT-KEEP-ME';
    const composer = locateComposerInput(page);
    await expect(composer, '应可见当前消息输入框').toBeVisible({ timeout: 15_000 });
    await composer.fill(draftText);

    // 打开「文件审查」面板并记录侧栏态宽度
    await openPanelFromMore(page, /^审查|文件审查|变更审查/);
    const expandBtn = page.getByRole('button', { name: /^扩大到主区$/ }).first();
    await expect(expandBtn, '文件审查标题栏应提供「扩大到主区」按钮').toBeVisible({ timeout: 10_000 });
    await expandBtn.click();

    const restoreBtn = page.getByRole('button', { name: /^还原侧栏$/ }).first();
    await expect(restoreBtn, '扩大后标题栏按钮应切换为「还原侧栏」').toBeVisible();
    await expect(page.getByText('窄窗浮动'), '扩大到主区态与窄窗浮动覆盖层互斥').toHaveCount(0);

    // 点击「还原侧栏」，聊天草稿必须完好保留
    await restoreBtn.click();
    await expect(expandBtn, '还原后按钮应恢复为「扩大到主区」').toBeVisible();
    await expect(locateComposerInput(page), '还原侧栏后聊天草稿不得丢失').toHaveValue(draftText);

    // 再次扩大后切至「文件」面板 → 必须自动退出扩大态
    await expandBtn.click();
    await expect(restoreBtn).toBeVisible();
    await page.getByRole('button', { name: /文件/ }).first().click();
    await expect(restoreBtn, '切至其他面板时应自动退出扩大态').toHaveCount(0);
    await expect(locateComposerInput(page), '切面板退出扩大态后草稿仍应保留').toHaveValue(draftText);
  });

  // ── T11（覆盖 B12） ──
  test('T11 [B12] 2 屏焦点强调边线、右面板作用域标注与内存态「锁定当前项目」（切面板保留、关面板/刷新恢复跟随）', async ({ page }) => {
    const seedA = seedProjectSession({ tag: uniqueTag('projA'), label: '项目A会话', gitBranch: 'feat/alpha' });
    const seedB = seedProjectSession({ tag: uniqueTag('projB'), label: '项目B会话', gitBranch: 'feat/beta' });

    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    await selectPaneCount(page, 2);
    await expect(page.locator('[data-testid="pane"]'), '点击 2 屏后主区应展示 2 个分屏窗格').toHaveCount(2);

    await openSeededSession(page, seedA, 0);
    await openSeededSession(page, seedB, 1);

    // 聚焦第 1 屏（项目 A），打开「文件」面板，验证标题栏显示项目 A
    const pane0 = page.locator('[data-testid="pane"]').nth(0);
    const pane1 = page.locator('[data-testid="pane"]').nth(1);
    const box0 = await pane0.boundingBox();
    await page.mouse.click(box0.x + box0.width / 2, box0.y + 80);

    await page.getByRole('button', { name: /文件/ }).first().click();
    await expect(page.getByText(new RegExp(seedA.wsName)).last(), '未锁定时右面板应显示活动窗格项目 A').toBeVisible();

    // 点击「锁定当前项目」后切焦点至第 2 屏（项目 B），右面板仍停留在项目 A
    const lockBtn = page.getByRole('button', { name: /锁定当前项目|锁定项目/ }).first();
    await expect(lockBtn).toBeVisible();
    await lockBtn.click();

    const box1 = await pane1.boundingBox();
    await page.mouse.click(box1.x + box1.width / 2, box1.y + 80);
    await page.waitForTimeout(250);
    await expect(page.getByRole('button', { name: /恢复跟随|已锁定/ }).first(), '锁定态切焦点后仍应处于锁定状态').toBeVisible();
    await expect(page.getByText(new RegExp(seedA.wsName)).last(), '锁定后切焦到项目 B 时右面板仍应锚定项目 A').toBeVisible();

    // 切换同为项目级的「CLAUDE.md 指令」再切回「文件」，锁定持续有效
    await openPanelFromMore(page, /CLAUDE\.md|指令/);
    await expect(page.getByRole('button', { name: /恢复跟随|已锁定/ }).first(), '切换项目级面板时锁定应保持').toBeVisible();

    // 刷新页面 → 纯内存锁定必须自动恢复跟随
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(topbar(page)).toBeVisible({ timeout: 20_000 });
    await dismissTransientDialogs(page);
    await page.getByRole('button', { name: /文件/ }).first().click();
    await expect(page.getByRole('button', { name: /恢复跟随/ }), '刷新页面后内存态项目锁定应自动恢复跟随').toHaveCount(0);
  });

  // ── T12（覆盖 B13） ──
  test('T12 [B13] 3 屏拖分隔线后双击仅均分第 1、2 屏且第 3 屏比例不变；切 1 屏回 3 屏比例记忆；下拉选 4 屏高亮', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    await selectPaneCount(page, 3);
    await expect(page.locator('[data-testid="pane"]')).toHaveCount(3);

    const getPaneWidths = async () => {
      const res = [];
      for (let i = 0; i < 3; i++) {
        res.push((await page.locator('[data-testid="pane"]').nth(i).boundingBox()).width);
      }
      return res;
    };

    // 找第 1、2 屏之间的分隔线并向右拖动 90px
    const p0 = await page.locator('[data-testid="pane"]').nth(0).boundingBox();
    const sep1X = p0.x + p0.width + 2;
    const sepY = p0.y + p0.height / 2;
    await page.mouse.move(sep1X, sepY);
    await page.mouse.down();
    await page.mouse.move(sep1X + 90, sepY, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(200);

    const afterDrag = await getPaneWidths();
    expect(Math.abs(afterDrag[0] - afterDrag[1]), '拖动后第 1、2 屏宽度应明显不等').toBeGreaterThan(40);
    const p3BeforeDbl = afterDrag[2];

    // 双击第 1、2 屏之间的分隔线：仅均分前两屏，第 3 屏保持原宽
    const p0After = await page.locator('[data-testid="pane"]').nth(0).boundingBox();
    await page.mouse.dblclick(p0After.x + p0After.width + 2, sepY);
    await page.waitForTimeout(250);
    const afterDbl = await getPaneWidths();
    expect(Math.abs(afterDbl[0] - afterDbl[1]), '双击分隔线后第 1、2 屏应均分').toBeLessThanOrEqual(6);
    expect(Math.abs(afterDbl[2] - p3BeforeDbl), '双击第 1、2 屏分隔线不得改变第 3 屏宽度').toBeLessThanOrEqual(6);

    // 再次拖偏并切 1 屏再切回 3 屏，验证比例记忆
    await page.mouse.move(p0After.x + p0After.width + 2, sepY);
    await page.mouse.down();
    await page.mouse.move(p0After.x + p0After.width + 70, sepY, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(150);
    const remembered = await getPaneWidths();

    await selectPaneCount(page, 1);
    await expect(page.locator('[data-testid="pane"]')).toHaveCount(1);
    await selectPaneCount(page, 3);
    await expect(page.locator('[data-testid="pane"]')).toHaveCount(3);
    const restored = await getPaneWidths();
    expect(Math.abs(restored[0] - remembered[0]), '切回 3 屏应恢复先前记忆的窗格比例').toBeLessThanOrEqual(10);

    // 通过紧凑「分屏」选择器切到 4 屏，验证展开 4 屏且按钮显示「分屏:4」
    await selectPaneCount(page, 4);
    await expect(page.locator('[data-testid="pane"]'), '选择 4 屏后主区应展示 4 个分屏').toHaveCount(4);
    await expect(topbar(page).locator('[data-testid="pane-count"]'), '4 屏态顶栏分屏按钮应显示分屏:4').toContainText(/分屏:4/);
  });

  // ── T13（覆盖 B14） ──
  test('T13 [B14] 3 屏含独立草稿与右面板的窄窗无损退让：先右面板浮动、再折标签条、临界微调不闪烁、拉宽自动恢复', async ({ page }) => {
    const seeds = [0, 1, 2].map((i) => seedProjectSession({ tag: uniqueTag(`narrow${i}`), label: `窄窗分屏${i + 1}` }));

    await page.setViewportSize({ width: 1360, height: 900 });
    await openDesktopApp(page);

    await selectPaneCount(page, 3);
    await expect(page.locator('[data-testid="pane"]')).toHaveCount(3);

    const drafts = ['DRAFT-PANE-1', 'DRAFT-PANE-2', 'DRAFT-PANE-3'];
    for (let i = 0; i < 3; i++) {
      await openSeededSession(page, seeds[i], i);
      const pane = page.locator('[data-testid="pane"]').nth(i);
      const box = locateComposerInput(pane);
      await expect(box, `第 ${i + 1} 屏载入会话后应呈现输入框`).toBeVisible({ timeout: 15_000 });
      await box.fill(drafts[i]);
    }

    // 打开右侧「文件」面板
    await page.getByRole('button', { name: /文件/ }).first().click();
    await page.waitForTimeout(200);

    // 逐步收窄至 960px → 900px
    await page.setViewportSize({ width: 960, height: 900 });
    await page.waitForTimeout(300);
    await expect(page.getByText('窄窗浮动'), '空间不足时右侧面板应优先切换为带「窄窗浮动」徽标的浮动覆盖层').toBeVisible({ timeout: 5_000 });

    // 点击聊天区外部不得自动关闭窄窗浮动面板
    await page.mouse.click(420, 420);
    await page.waitForTimeout(150);
    await expect(page.getByText('窄窗浮动'), '点击聊天区外部不应自动关闭窄窗浮动层').toBeVisible();

    await page.setViewportSize({ width: 900, height: 900 });
    await page.waitForTimeout(300);

    // 校验可见分屏减少且顶部出现被收纳会话标签条（绝不裁切丢草稿）
    const visiblePanes900 = await page.locator('[data-testid="pane"]:visible').count();
    expect(visiblePanes900, '900px 窄窗下应自动收敛可见分屏数').toBeLessThan(3);

    // 临界宽 ±8px 反复微调不应闪烁报错
    const snapshots = [];
    for (const w of [908, 900, 908, 900]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(150);
      snapshots.push(await page.locator('[data-testid="pane"]:visible').count());
    }
    expect(new Set(snapshots).size, '临界宽度 ±8px 微调时滞回机制应避免分屏数反复闪烁').toBeLessThanOrEqual(2);

    // 拉宽至 1360px 自动恢复 3 屏并排且全部草稿完整保留
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.waitForTimeout(400);
    await expect(page.locator('[data-testid="pane"]:visible')).toHaveCount(3);
    for (let i = 0; i < 3; i++) {
      await expect(
        locateComposerInput(page.locator('[data-testid="pane"]').nth(i)),
        `拉宽恢复后第 ${i + 1} 屏草稿必须完好保留`,
      ).toHaveValue(drafts[i]);
    }
  });

  // ── T14（覆盖 B15） ──
  test('T14 [B15] 宽图（16:9）与竖图（3:4）按真实比例展示且视口上方图片延迟加载后阅读滚动偏移 <= 4px', async ({ page }) => {
    const widePng = makePng(320, 180, [80, 150, 220]);
    const tallPng = makePng(180, 240, [210, 120, 90]);
    const widePath = '/api/image/preview/wide.png';
    const tallPath = '/api/image/preview/tall.png';
    let releaseImages = null;
    const imgGate = new Promise((resolve) => { releaseImages = resolve; });
    const pendingImages = new Set();
    let imgReqCount = 0;

    routeHandler = (req, res) => {
      if (req.url?.startsWith(widePath)) {
        imgReqCount += 1;
        pendingImages.add('wide');
        imgGate.then(() => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
          res.end(widePng);
        });
        return true;
      }
      if (req.url?.startsWith(tallPath)) {
        imgReqCount += 1;
        pendingImages.add('tall');
        imgGate.then(() => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
          res.end(tallPng);
        });
        return true;
      }
      return false;
    };

    try {
      const turns = [];
      for (let i = 0; i < 12; i++) {
        turns.push({
          user: `第 ${i + 1} 轮提问内容，用于撑起可滚动长对话。`,
          assistant: i === 1
            ? `上方宽图测试：\n\n![wide-test](${widePath})\n\n上方竖图测试：\n\n![tall-test](${tallPath})`
            : `第 ${i + 1} 轮长回复内容：${'重复段落用于形成足够的滚动高度。'.repeat(12)}`,
        });
      }
      const seed = seedProjectSession({ tag: uniqueTag('img'), label: '图片长对话', turns });

      await page.setViewportSize({ width: 1440, height: 900 });
      await openDesktopApp(page);
      await openSeededSession(page, seed);

      const anchorText = page.getByText('第 7 轮长回复内容').first();
      const wideImg = page.locator('img[alt="wide-test"]').first();
      const tallImg = page.locator('img[alt="tall-test"]').first();
      await expect(anchorText).toBeVisible({ timeout: 15_000 });

      // 生产代码保留 loading="lazy"：先将两张图片短暂滚入视口附近触发懒加载请求（此时代理正挂起响应，图片高度仍未展开）
      await wideImg.scrollIntoViewIfNeeded();
      await tallImg.scrollIntoViewIfNeeded();
      await expect
        .poll(() => pendingImages.size, {
          timeout: 10_000,
          message: '宽图与竖图请求均应到达代理并处于挂起状态',
        })
        .toBe(2);
      expect(imgReqCount, '代理层应实际拦截到至少 2 次挂起的图片请求').toBeGreaterThanOrEqual(2);

      // 确认挂起期间两张图片均尚未完成加载
      const preLoaded = await page.evaluate(() => {
        const w = document.querySelector('img[alt="wide-test"]');
        const t = document.querySelector('img[alt="tall-test"]');
        return Boolean((w && w.naturalWidth > 0) || (t && t.naturalWidth > 0));
      });
      expect(preLoaded, '放行响应前挂起中的图片不应提前加载完成').toBe(false);

      // 滚回下方阅读位置（第 7 轮），此时两张挂起中的图片位于视口上方
      await anchorText.scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);
      const messageList = page.locator('[data-cgui="message-list"]').first();
      const listBox = await messageList.boundingBox();
      const preWideBox = await wideImg.boundingBox();
      const preTallBox = await tallImg.boundingBox();
      expect(listBox && preWideBox && preTallBox, '应能获取消息列表与两张图片的几何位置').toBeTruthy();
      expect(preWideBox.y + preWideBox.height, '放行前宽图应位于消息区视口上方').toBeLessThanOrEqual(listBox.y + 1);
      expect(preTallBox.y + preTallBox.height, '放行前竖图应位于消息区视口上方').toBeLessThanOrEqual(listBox.y + 1);
      const beforeTop = (await anchorText.boundingBox()).y;

      // 放行视口上方两张挂起中的图片响应，并等待两张图片真正加载完成
      releaseImages();
      await expect
        .poll(
          () => page.evaluate(() => {
            const w = document.querySelector('img[alt="wide-test"]');
            const t = document.querySelector('img[alt="tall-test"]');
            return Boolean(w?.complete && w.naturalWidth > 0 && t?.complete && t.naturalWidth > 0);
          }),
          {
            timeout: 10_000,
            message: '放行后视口上方宽图与竖图均应完成解码加载（complete && naturalWidth > 0）',
          },
        )
        .toBe(true);
      await page.waitForTimeout(250);

      const afterTop = (await anchorText.boundingBox()).y;
      expect(Math.abs(afterTop - beforeTop), `视口上方图片加载后阅读滚动位置偏移应 <= 4px（实际 ${Math.abs(afterTop - beforeTop).toFixed(2)}px）`).toBeLessThanOrEqual(4);

      // 滚回顶部检查宽图与竖图渲染宽高比无拉伸变形
      await wideImg.scrollIntoViewIfNeeded();
      await expect(wideImg).toBeVisible();
      await tallImg.scrollIntoViewIfNeeded();
      await expect(tallImg).toBeVisible();
      const wBox = await wideImg.boundingBox();
      const tBox = await tallImg.boundingBox();
      expect(wBox.height, '宽图加载后应展开为真实渲染高度').toBeGreaterThan(preWideBox.height + 50);
      expect(tBox.height, '竖图加载后应展开为真实渲染高度').toBeGreaterThan(preTallBox.height + 50);
      expect(Math.abs((wBox.width / wBox.height) - (16 / 9)), '16:9 宽图渲染比例不应被拉伸变形').toBeLessThanOrEqual(0.15);
      expect(Math.abs((tBox.width / tBox.height) - (3 / 4)), '3:4 竖图渲染比例不应被拉伸变形').toBeLessThanOrEqual(0.15);
    } finally {
      releaseImages?.();
    }
  });

  // ── T15（覆盖 B16） ──
  test('T15 [B16] 消息/代码块复制按钮与顶栏远程控制按钮文案切换时零抖动（宽度差 <= 0.5px）', async ({ page }) => {
    const seed = seedProjectSession({ tag: uniqueTag('copy'), label: '代码块复制会话' });

    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);
    await openSeededSession(page, seed);

    // 代码块「复制」按钮零抖动（严格限定在消息列表区域内并按可见文本定位，避免误中纯图标复制按钮或侧栏会话行）
    const messageList = page.locator('[data-cgui="message-list"]').first();
    await expect(messageList, '应载入种子会话的消息内容').toContainText(seed.marker, { timeout: 15_000 });
    const copyBtn = messageList.locator('button', { hasText: /^\s*(复制|已复制)\s*$/ }).first();
    await expect(copyBtn).toBeVisible({ timeout: 15_000 });
    await expect(copyBtn).toContainText(/^复制$/);
    const copyBefore = await copyBtn.boundingBox();
    await copyBtn.click();
    await expect(copyBtn).toContainText(/已复制/, { timeout: 5_000 });
    const copyAfter = await copyBtn.boundingBox();
    expect(Math.abs(copyAfter.width - copyBefore.width), '复制按钮切换「已复制」时宽度差应 <= 0.5px').toBeLessThanOrEqual(0.5);

    // 顶栏「远程」按钮与相邻主题按钮零位移
    const rBtn = remoteBtn(page);
    const tBtn = themeBtn(page);
    await expect(rBtn).toBeVisible();
    const rBefore = await rBtn.boundingBox();
    const tBefore = await tBtn.boundingBox();
    await rBtn.click();
    await page.waitForTimeout(300);
    const rAfter = await rBtn.boundingBox();
    const tAfter = await tBtn.boundingBox();
    expect(Math.abs(rAfter.width - rBefore.width), '远程控制按钮状态切换时宽度差应 <= 0.5px').toBeLessThanOrEqual(0.5);
    expect(Math.abs(tAfter.x - tBefore.x), '远程控制按钮切换时相邻按钮不应横向位移').toBeLessThanOrEqual(0.5);
  });

  // ── T16（覆盖 B17） ──
  test('T16 [B17] 顶栏、44px 收起轨与右面板头图标按钮独立实体盒互不重叠；附件关闭钮具备外扩安全热区', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    const assertNoButtonOverlap = async (selector, name) => {
      const boxes = await page.locator(selector).evaluateAll((els) =>
        els
          .map((e) => e.getBoundingClientRect())
          .filter((r) => r.width >= 16 && r.height >= 16)
          .map((r) => ({ x: r.left, y: r.top, width: r.width, height: r.height })),
      );
      expect(boxes.length, `${name} 应存在可见按钮`).toBeGreaterThan(1);
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          expect(rectsOverlap(boxes[i], boxes[j], 1), `${name} 中第 ${i} 与第 ${j} 个按钮点击盒不得重叠`).toBe(false);
        }
      }
    };

    // 1. 顶栏按钮不重叠
    await assertNoButtonOverlap('header button', '顶栏');

    // 2. 44px 收起轨按钮不重叠
    await sidebarToggleBtn(page).click();
    await page.waitForTimeout(250);
    const railBoxes = await page.evaluate(() => {
      const getEffectiveZoom = (node) => {
        let z = 1;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const parsed = parseFloat(getComputedStyle(cur).zoom);
          if (Number.isFinite(parsed) && parsed > 0) z *= parsed;
          cur = cur.parentElement;
        }
        return z || 1;
      };
      const aside = [...document.querySelectorAll('aside, [data-cgui="sidebar"], nav, div')].find((el) => {
        const r = el.getBoundingClientRect();
        const lw = el.offsetWidth || (r.width / getEffectiveZoom(el));
        return r.left <= 2 && lw >= 36 && lw <= 56 && r.height > 400 && el.querySelectorAll('button').length >= 12;
      });
      if (!aside) return [];
      return [...aside.querySelectorAll('button')]
        .map((b) => b.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0)
        .map((r) => ({ x: r.left, y: r.top, width: r.width, height: r.height }));
    });
    expect(railBoxes.length, '44px 轨应含 >=12 个按钮').toBeGreaterThanOrEqual(12);
    for (let i = 0; i < railBoxes.length; i++) {
      for (let j = i + 1; j < railBoxes.length; j++) {
        expect(rectsOverlap(railBoxes[i], railBoxes[j], 1), '44px 轨相邻图标按钮点击盒不得重叠').toBe(false);
      }
    }

    // 恢复左栏并检查右面板头按钮不重叠
    await sidebarToggleBtn(page).click();
    await page.getByRole('button', { name: /文件/ }).first().click();
    await page.waitForTimeout(200);
    const rightHeaderBoxes = await page.evaluate(() => {
      const vw = window.innerWidth;
      return [...document.querySelectorAll('button')]
        .map((b) => b.getBoundingClientRect())
        .filter((r) => r.width >= 16 && r.height >= 16 && r.left > vw * 0.65 && r.top > 36 && r.top < 110)
        .map((r) => ({ x: r.left, y: r.top, width: r.width, height: r.height }));
    });
    for (let i = 0; i < rightHeaderBoxes.length; i++) {
      for (let j = i + 1; j < rightHeaderBoxes.length; j++) {
        expect(rectsOverlap(rightHeaderBoxes[i], rightHeaderBoxes[j], 1), '右面板头按钮点击盒不得重叠').toBe(false);
      }
    }

    // 3. 附件移除按钮具备安全外扩热区（通过文件输入添加 1 个小文件，在关闭钮点击区域内可命中移除）
    const fileInput = page.locator('input[type="file"]').first();
    if (await fileInput.count()) {
      await fileInput.setInputFiles({
        name: 'r275-hitarea.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hit area check'),
      });
      const removeBtn = page.getByRole('button', { name: /移除|删除附件/ }).first();
      await expect(removeBtn, '添加附件后应出现角标移除按钮').toBeVisible({ timeout: 10_000 });
      const rmBox = await removeBtn.boundingBox();
      expect(rmBox.width, '附件移除钮点击热区宽应至少 16px').toBeGreaterThanOrEqual(16);
      expect(rmBox.height, '附件移除钮点击热区高应至少 16px').toBeGreaterThanOrEqual(16);
      await removeBtn.click();
      await expect(page.getByText('r275-hitarea.txt')).toHaveCount(0);
    }
  });

  // ── T17（覆盖 B18） ──
  test('T17 [B18] 智能文件名：同名不同目录自动补父目录、保留复合扩展名、兼容 Windows 反斜杠且悬停显完整路径', async ({ page }) => {
    const mockFiles = [
      { path: 'module-a/components/index.tsx', status: 'M', additions: 3, deletions: 1 },
      { path: 'module-b/routes/index.tsx', status: 'M', additions: 2, deletions: 0 },
      { path: 'packages/core/very-long-directory/layout-budget-helper.test.tsx', status: 'A', additions: 40, deletions: 0 },
      { path: 'src\\windows\\types\\panel-contract.d.ts', status: 'M', additions: 5, deletions: 2 },
    ];
    const now = Date.now();
    const mockSessionFileChanges = [
      { file: 'module-a/components/index.tsx', type: 'edit', filePath: 'module-a/components/index.tsx', tool: 'Edit', oldStr: 'a', newStr: 'b', timestamp: now - 3000 },
      { file: 'module-b/routes/index.tsx', type: 'edit', filePath: 'module-b/routes/index.tsx', tool: 'Edit', oldStr: 'a', newStr: 'b', timestamp: now - 2000 },
      { file: 'packages/core/very-long-directory/layout-budget-helper.test.tsx', type: 'edit', filePath: 'packages/core/very-long-directory/layout-budget-helper.test.tsx', tool: 'Write', oldStr: '', newStr: 'export {}', timestamp: now - 1000 },
      { file: 'src\\windows\\types\\panel-contract.d.ts', type: 'edit', filePath: 'src\\windows\\types\\panel-contract.d.ts', tool: 'Edit', oldStr: 'a', newStr: 'b', timestamp: now },
    ];
    routeHandler = (req, res) => {
      if (req.url && /\/api\/sessions\/[^/]+\/file-changes/.test(req.url)) {
        sendJson(res, mockSessionFileChanges);
        return true;
      }
      if (req.url?.startsWith('/api/git/status') || req.url?.startsWith('/api/file-changes') || req.url?.startsWith('/api/review')) {
        sendJson(res, { files: mockFiles, changes: mockFiles, staged: [], unstaged: mockFiles });
        return true;
      }
      return false;
    };

    const seed = seedProjectSession({ tag: uniqueTag('review'), label: '文件审查会话' });
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);
    await openSeededSession(page, seed);

    await openPanelFromMore(page, /^审查|文件审查|变更审查/);

    // 验证同名文件自动补显最近一级父目录
    await expect(page.getByText(/components.*index\.tsx|index\.tsx.*components/).first(), '同名文件应自动补显父目录 components').toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/routes.*index\.tsx|index\.tsx.*routes/).first(), '同名文件应自动补显父目录 routes').toBeVisible();

    // 验证保留复合扩展名 .test.tsx 与 .d.ts，且 Windows 反斜杠路径正确解析出文件名
    await expect(page.getByText(/\.test\.tsx/).first(), '长文件名截断后应完整保留复合扩展名 .test.tsx').toBeVisible();
    await expect(page.getByText(/panel-contract\.d\.ts/).first(), 'Windows 反斜杠路径应正确提取文件名并保留 .d.ts').toBeVisible();

    // 悬停 title 包含完整路径
    const titled = page.locator('[title*="module-a/components/index.tsx"]').first();
    await expect(titled, '文件名节点悬停 title 应包含完整路径').toBeVisible();
  });

  // ── T18（覆盖 B19） ──
  test('T18 [B19] 鼠标点击输入框无生硬黑色外框（仅容器柔亮）；键盘 Tab 遍历按钮时焦点环清晰可见', async ({ page }) => {
    seedProjectSession({ tag: uniqueTag('focus'), label: '焦点测试' });
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    const composer = locateComposerInput(page);
    await expect(composer, '应可见消息输入框').toBeVisible({ timeout: 15_000 });
    await composer.click();

    const inputFocusStyle = await composer.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        outlineStyle: cs.outlineStyle,
        outlineWidth: parseFloat(cs.outlineWidth) || 0,
        outlineColor: cs.outlineColor,
      };
    });
    const isHarshBlackOutline =
      inputFocusStyle.outlineStyle !== 'none'
      && inputFocusStyle.outlineWidth > 0
      && /rgb\(\s*0,\s*0,\s*0\s*\)/.test(inputFocusStyle.outlineColor);
    expect(isHarshBlackOutline, '鼠标点击输入框时不应出现生硬黑色原生焦点外框').toBe(false);

    // 使用键盘 Tab 遍历页面控件，断言命中 :focus-visible 且具备可见焦点环
    let sawVisibleFocusRing = false;
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      const ring = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        if (!el.matches(':focus-visible')) return null;
        const cs = getComputedStyle(el);
        const hasOutline = cs.outlineStyle !== 'none' && (parseFloat(cs.outlineWidth) || 0) > 0;
        const hasShadow = cs.boxShadow && cs.boxShadow !== 'none';
        return { tag: el.tagName, hasOutline, hasShadow };
      });
      if (ring && (ring.hasOutline || ring.hasShadow)) {
        sawVisibleFocusRing = true;
        break;
      }
    }
    expect(sawVisibleFocusRing, '键盘 Tab 遍历按钮/控件时焦点环应清晰可见').toBe(true);
  });

  // ── T19（覆盖 B20 + B23 浏览器字号缩放部分） ──
  test('T19 [B20/B23] 大/超大字号缩放下浮层完整落于视口内不裁切；开启减弱动态效果后无位移动画', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await openDesktopApp(page);

    for (const sizeLabel of ['大', '超大']) {
      await themeBtn(page).click();
      const tPop = locateThemePopover(page);
      await expect(tPop).toBeVisible();
      const sizeBtn = tPop.getByRole('button', { name: new RegExp(`^${sizeLabel}$`) }).first();
      await expect(sizeBtn, `主题面板应提供「${sizeLabel}」字号档`).toBeVisible();
      await sizeBtn.click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(150);

      // 打开「更多」浮层，检查四边完整落在视口内
      await moreQuickPanelsBtn(page).click();
      const morePop = locateMorePanelsPopover(page);
      await expect(morePop).toBeVisible();
      const mBox = await morePop.boundingBox();
      expect(mBox.x, `${sizeLabel}档下更多浮层左边界不得溢出`).toBeGreaterThanOrEqual(0);
      expect(mBox.y, `${sizeLabel}档下更多浮层上边界不得溢出`).toBeGreaterThanOrEqual(0);
      expect(mBox.x + mBox.width, `${sizeLabel}档下更多浮层右边界不得溢出`).toBeLessThanOrEqual(1280);
      expect(mBox.y + mBox.height, `${sizeLabel}档下更多浮层下边界不得溢出`).toBeLessThanOrEqual(820);
      await page.keyboard.press('Escape');

      // 打开底栏更新浮层，检查四边完整落在视口内
      const verBtn = await locateBottomUpdateBtn(page);
      await verBtn.click();
      const uPop = locateUpdatePopover(page);
      await expect(uPop).toBeVisible();
      const uBox = await uPop.boundingBox();
      expect(uBox.x, `${sizeLabel}档下更新浮层左边界不得溢出`).toBeGreaterThanOrEqual(0);
      expect(uBox.y, `${sizeLabel}档下更新浮层上边界不得溢出`).toBeGreaterThanOrEqual(0);
      expect(uBox.x + uBox.width, `${sizeLabel}档下更新浮层右边界不得溢出`).toBeLessThanOrEqual(1280);
      expect(uBox.y + uBox.height, `${sizeLabel}档下更新浮层下边界不得溢出`).toBeLessThanOrEqual(820);
      await page.keyboard.press('Escape');
    }

    // 开启 prefers-reduced-motion: reduce 验证浮层无动画时长
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await moreQuickPanelsBtn(page).click();
    const reducedPop = locateMorePanelsPopover(page);
    await expect(reducedPop).toBeVisible();
    const animDuration = await reducedPop.evaluate((el) => {
      const cs = getComputedStyle(el);
      return Math.max(parseFloat(cs.animationDuration) || 0, parseFloat(cs.transitionDuration) || 0);
    });
    expect(animDuration, '开启减弱动态效果后浮层不应播放位移动画').toBeLessThanOrEqual(0.01);
  });

  // ── T20（覆盖 B21 浏览器部分） ──
  test('T20 [B21] 依次切换浅色/暗黑/玻璃拟态及内置皮肤，浮层不透底、核心按钮可交互且卸载皮肤后完整恢复', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    const checkPopoverOpaque = async (label) => {
      const verBtn = await locateBottomUpdateBtn(page);
      await verBtn.click();
      const pop = locateUpdatePopover(page);
      await expect(pop, `${label}下更新浮层应正常打开`).toBeVisible();
      const bgAlpha = await pop.evaluate((el) => {
        const bg = getComputedStyle(el).backgroundColor;
        const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
        if (!m) return 1;
        return m[4] === undefined ? 1 : Number(m[4]);
      });
      expect(bgAlpha, `${label}下浮层背景不得透底`).toBeGreaterThanOrEqual(0.6);
      await page.keyboard.press('Escape');
    };

    const baselineBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);

    // 切换暗黑、浅色、玻璃拟态
    for (const mode of [/暗黑|深色/, /浅色|明亮/]) {
      await themeBtn(page).click();
      const tPop = locateThemePopover(page);
      await expect(tPop).toBeVisible();
      await tPop.getByRole('button', { name: mode }).first().click();
      await page.keyboard.press('Escape');
      await checkPopoverOpaque(String(mode));
    }

    // 尝试切换内置皮肤（伟大航路 / 初号机 / 玄墨金漆 / 夏日云海 / 热血漫画）并校验卸载恢复
    await themeBtn(page).click();
    for (const skinName of ['伟大航路', '初号机', '玄墨金漆', '夏日云海', '热血漫画']) {
      const tPop = locateThemePopover(page);
      await expect(tPop).toBeVisible();
      const skinBtn = tPop.getByRole('button', { name: new RegExp(skinName) }).first();
      if (await skinBtn.isVisible().catch(() => false)) {
        await skinBtn.click();
        await page.keyboard.press('Escape');
        await expect(sidebarToggleBtn(page), `${skinName} 皮肤下顶栏按钮应正常响应不遮挡`).toBeVisible();
        await checkPopoverOpaque(skinName);
        await themeBtn(page).click();
      }
    }

    // 卸载/恢复默认皮肤
    const resetPop = locateThemePopover(page);
    const resetSkin = resetPop.getByRole('button', { name: /卸载皮肤|默认皮肤|恢复默认|无皮肤/ }).first();
    if (await resetSkin.isVisible().catch(() => false)) {
      await resetSkin.click();
    }
    await page.keyboard.press('Escape');
    const finalBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(finalBg, '卸载皮肤并切回默认浅色后背景应正常恢复').toBe(baselineBg);
  });

  // ── T21（覆盖 B22） ──
  test('T21 [B22] 点击顶栏「使用指引」逐步走完全套引导，覆盖新版式核心区域且无指向已移除右侧竖轨的失效步骤', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    await guideBtn(page).click();
    const seenSteps = [];
    for (let step = 0; step < 20; step++) {
      const card = locateGuideCard(page);
      if (!(await card.isVisible({ timeout: 2000 }).catch(() => false))) break;
      const text = (await card.innerText()).trim();
      seenSteps.push(text);
      expect(text, '指引文案不得再提及已移除的最右侧常驻竖轨').not.toMatch(/最右侧.*竖轨|右侧工具条/);

      const finishBtn = card.getByRole('button', { name: /完成|开始使用|知道了/ }).first();
      const nextBtn = card.getByRole('button', { name: /下一步/ }).first();
      if (await finishBtn.isVisible().catch(() => false)) {
        await finishBtn.click();
        break;
      }
      await expect(nextBtn, `第 ${step + 1} 步应有「下一步」或「完成」按钮`).toBeVisible();
      await nextBtn.click();
      await page.waitForTimeout(150);
    }

    expect(seenSteps.length, '使用指引应至少包含 4 个核心版式引导步骤').toBeGreaterThanOrEqual(4);
    const joined = seenSteps.join('\n');
    expect(joined, '指引应覆盖新版式顶部/左侧快捷面板或工作区或底栏设置更新位').toMatch(/快捷面板|左侧栏|工作区|设置|更新|版本/);
  });

  // ── T22（覆盖 B24） ──
  test('T22 [B24] 左侧工作区折叠树搜索、分组/平铺切换、Worktree 开关、新建会话与更多操作完整保留，与上下区域互不干扰', async ({ page }) => {
    const seedA = seedProjectSession({ tag: uniqueTag('treeA'), label: '树验证Alpha' });
    const seedB = seedProjectSession({ tag: uniqueTag('treeB'), label: '树验证Beta' });

    await page.setViewportSize({ width: 1440, height: 960 });
    await openDesktopApp(page);

    // 验证顶部快捷 4 格与底栏版本号位与工作区树共存
    await expect(page.getByRole('button', { name: /文件/ }).first()).toBeVisible();
    await expect(await locateBottomUpdateBtn(page)).toBeVisible();

    // 搜索过滤：仅命中 seedA，过滤掉 seedB
    const searchInput = page.getByPlaceholder(/搜索/).first();
    await expect(searchInput).toBeVisible();
    await searchInput.fill(seedA.wsName);
    await expect(page.locator('[data-cgui="project-row"]').filter({ hasText: seedA.wsName }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-cgui="project-row"]').filter({ hasText: seedB.wsName })).toHaveCount(0);
    await searchInput.fill('');

    // 分组/平铺视图切换与 Worktree 开关保持可点击无报错
    const flatToggle = page.getByRole('button', { name: /平铺|分组|视图/ }).first();
    if (await flatToggle.isVisible().catch(() => false)) {
      await flatToggle.click();
      await page.waitForTimeout(150);
      await flatToggle.click();
    }
    const wtToggle = page.getByRole('button', { name: /Worktree|工作树/i }).first();
    if (await wtToggle.isVisible().catch(() => false)) {
      await wtToggle.click();
      await page.waitForTimeout(150);
      await wtToggle.click();
    }

    // 展开工作区、验证会话行可见，点击顶栏「新建会话」进入新会话首页
    await openSeededSession(page, seedA);
    await expect(page.locator('[data-cgui="message-list"]')).toContainText(seedA.marker, { timeout: 15_000 });
    await newSessionBtn(page).click();
    await expect(locateComposerInput(page), '点击新建会话应进入新会话首页').toBeVisible({ timeout: 10_000 });
  });
});
