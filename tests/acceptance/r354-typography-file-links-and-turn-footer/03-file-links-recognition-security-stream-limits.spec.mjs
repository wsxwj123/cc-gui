// r354-typography-file-links-and-turn-footer 纯黑盒验收（三）：B09–B16
// 覆盖：含空格/括号/中文邻接路径识别、非法候选与分层越界防护、互斥优先级/触达优先/惯例短名/截断态、
//       句中裸 file:// 与内联媒体边界、排除子树与防嵌套链接、流式末端精确防抖、
//       块级体量熔断（512/16384/64/500）、公网受限 Fail-Closed 与迟到旧响应隔离
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  startTunnelEdgeProxy,
  makeSolidPng,
  makeMinimalMp4,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  allowExpectedConsoleError,
  urlMatchesPath,
  bootApp,
  openSessionByTitle,
  switchDensity,
  waitImgDecoded,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;

test.beforeAll(async () => {
  srv = await startIsolatedServer({
    tag: 'r354-s3-recog',
    enableFakeCloudflared: true,
  });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

// 追踪指定工作区的 /api/files/search 200 响应，避免打开会话后在工作区索引尚未就绪时抢拍 DOM
function trackWorkspaceIndexReady(page, workspaceName) {
  let readyCount = 0;
  const expectedName = String(workspaceName || '').toLowerCase();
  const onResponse = (res) => {
    if (!urlMatchesPath(res.url(), '/api/files/search') || res.status() !== 200) return;
    try {
      const cwdParam = (new URL(res.url()).searchParams.get('cwd') || '').toLowerCase();
      if (!expectedName || cwdParam.includes(expectedName)) {
        readyCount += 1;
      }
    } catch {
      /* 忽略非标准 URL */
    }
  };
  page.on('response', onResponse);
  return {
    waitReady: async (minCount = 1, timeout = 15_000) => {
      await expect.poll(
        () => readyCount >= minCount,
        { timeout, message: `工作区「${workspaceName}」文件索引 /api/files/search 须返回 200（期望 >= ${minCount} 次）` },
      ).toBe(true);
    },
    dispose: () => page.off('response', onResponse),
  };
}

test('B09 含空格工作区绝对路径、相对含空格、成对括号、外层括号与中文邻接多路径识别', async ({ page }) => {
  const ws = srv.createWorkspace('r354 ws space', { initGit: true, inHome: true, exactName: true });
  const files = [
    ['docs/my notes.md', 'R354_B09_MY_NOTES\n'],
    ['docs/v1.2 notes.md', 'R354_B09_V12_NOTES\n'],
    ['Screenshot (1).png', makeSolidPng(40, 28)],
    ['app/(auth)/page.tsx', 'export default function AuthPage() { return "R354_B09_AUTH"; }\n'],
    ['pages/[id].tsx', 'export default function IdPage() { return "R354_B09_ID"; }\n'],
    ['docs/a.md', 'R354_B09_DOCS_A\n'],
    ['docs/b.md', 'R354_B09_DOCS_B\n'],
    ['资料/报告.md', 'R354_B09_ZH_REPORT\n'],
  ];
  for (const [rel, body] of files) {
    const full = path.join(ws.cwd, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }

  const absSpaced = path.join(ws.cwd, 'docs', 'my notes.md');
  const sess = srv.seedSession(ws, {
    title: 'B09空格括号中文邻接识别会话',
    turns: [
      {
        q: '检验含空格绝对路径、成对括号与中文邻接识别',
        a: [
          'B09_START',
          `1. 绝对含空格：请查看 ${absSpaced} 文件。`,
          '2. 相对与版本号：docs/my notes.md 与 docs/v1.2 notes.md',
          '3. 成对括号路径：Screenshot (1).png、app/(auth)/page.tsx、pages/[id].tsx',
          '4. 外层括号：(见 docs/a.md)',
          '5. 中文邻接：查看资料/报告.md即可',
          '6. 多路径相邻：请打开docs/a.md和docs/b.md',
        ].join('\n\n'),
      },
    ],
  });

  const indexTracker = trackWorkspaceIndexReady(page, ws.name);
  try {
    await bootApp(page, srv.base, { cleanStorage: true });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B09_START' });
    await indexTracker.waitReady(1);

    const expected = [
      'my notes.md',
      'my notes.md',
      'v1.2 notes.md',
      'Screenshot (1).png',
      'page.tsx',
      '[id].tsx',
      'a.md',
      '报告.md',
      'a.md',
      'b.md',
    ];
    let linkTexts = [];
    await expect(async () => {
      linkTexts = await page.locator('.markdown-content [data-link-kind="local-file"]').evaluateAll(
        (els) => els.map((e) => (e.textContent || '').trim()),
      );
      expect(linkTexts, `全部 10 处含空格/括号/中文邻接路径均须精准折叠识别，实测：${JSON.stringify(linkTexts)}`).toEqual(expected);
    }).toPass({ timeout: 10_000 });

    // 中文词尾「即可」「和」及外层括号绝不被吞入任何链接文本
    for (const t of linkTexts) {
      expect(t).not.toMatch(/即可|和|^\(见|\)$/);
    }
  } finally {
    indexTracker.dispose();
  }

  // 抽样点击验证真实打开右侧面板
  const rightPanel = page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first();
  await page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^my notes\.md$/ }).first().click();
  await expect(rightPanel).toContainText('R354_B09_MY_NOTES', { timeout: 10_000 });

  await page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^page\.tsx$/ }).first().click();
  await expect(rightPanel, '点击 page.tsx 须打开右侧文件面板').toBeVisible({ timeout: 10_000 });
  await expect(rightPanel, '右侧文件面板须切换并定位到 page.tsx').toContainText('page.tsx', { timeout: 10_000 });
  const codeViewBtn = rightPanel.getByRole('button', { name: /代码|源码/ })
    .or(rightPanel.getByRole('tab', { name: /代码|源码/ }))
    .first();
  await expect(async () => {
    const hasSource = await rightPanel.evaluate((el) => (el.textContent || '').includes('R354_B09_AUTH'));
    if (!hasSource && await codeViewBtn.isVisible().catch(() => false)) {
      const pressed = await codeViewBtn.getAttribute('aria-pressed').catch(() => null);
      const selected = await codeViewBtn.getAttribute('aria-selected').catch(() => null);
      if (pressed !== 'true' && selected !== 'true') {
        await codeViewBtn.click();
      }
    }
    await expect(rightPanel).toContainText('R354_B09_AUTH', { timeout: 1_500 });
  }).toPass({ timeout: 10_000 });

  await page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^报告\.md$/ }).first().click();
  await expect(rightPanel).toContainText('R354_B09_ZH_REPORT', { timeout: 10_000 });
});

test('B10 非法候选整体拒绝、命令拦截、显式越界前端零请求拦截与软链逃逸服务端拦截', async ({ page }) => {
  allowExpectedConsoleError(page, /403|Forbidden|files\/read|outside|symlink|escape/i);

  const ws = srv.createWorkspace('r354-b10-sec', { initGit: true, inHome: true });
  fs.writeFileSync(path.join(ws.cwd, 'a.ts'), 'export const safeA = 1;\n');
  fs.writeFileSync(path.join(ws.cwd, 'foo.txt'), 'safe foo\n');
  fs.mkdirSync(path.join(ws.cwd, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(ws.cwd, 'docs', 'a.md'), '# safe\n');

  // 在工作区外创建目标文件与相邻前缀目录（/ws2/a.ts）
  const outsidePath = path.join(path.dirname(ws.cwd), 'outside.ts');
  fs.writeFileSync(outsidePath, 'export const SECRET = "R354_OUTSIDE_SECRET_DO_NOT_LEAK";\n');

  const siblingDir = `${ws.cwd}2`;
  fs.mkdirSync(siblingDir, { recursive: true });
  const siblingFile = path.join(siblingDir, 'a.ts');
  fs.writeFileSync(siblingFile, 'export const SIBLING = "R354_SIBLING_SECRET";\n');

  // 工作区内符号链接指向工作区外 outside.ts
  const symlinkPath = path.join(ws.cwd, 'escape-link.ts');
  if (process.platform !== 'win32') {
    try { fs.unlinkSync(symlinkPath); } catch { /* 忽略 */ }
    fs.symlinkSync(outsidePath, symlinkPath);
  }

  const sess = srv.seedSession(ws, {
    title: 'B10非法候选与越界防护会话',
    turns: [
      {
        q: '检验非法裸候选全部整段拒绝',
        a: [
          'B10_ILLEGAL_ONLY_TURN',
          '非法列表：../outside.ts 、 a/../../outside.ts 、 foo.txt:stream 、 foo.txt:0 、 foo.txt:10-5 、 CON.txt 、 ./test.sh a.ts:5 、 foo() 、 arr[0] 、 $(cat a.ts) 、 UI/UX 、 a/b 、 /etc/passwd 、 ' + siblingFile + ' 、 javascript:alert(1) 、 data:text/html,hi 、 vbscript:msgbox(1) 。',
          '非法反引号：`../outside.ts`、`a/../../outside.ts`、`foo.txt:stream`、`CON.txt`、`UI/UX`。',
        ].join('\n\n'),
      },
      {
        q: '检验显式越界链接前端即拦与工作区内软链逃逸服务端拦截',
        a: [
          'B10_EXPLICIT_TURN',
          '- 显式相对越界：[点击越界相对](../outside.ts)',
          `- 显式相邻前缀：[点击相邻前缀](${siblingFile})`,
          '- 显式编码分隔符：[点击编码分隔](./docs%2fa.md)',
          '- 软链逃逸：[点击软链逃逸](./escape-link.ts)',
        ].join('\n'),
      },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B10_EXPLICIT_TURN' });

  const assertFirstTurnZeroLinks = async (phaseLabel) => {
    const turn1Links = await page.evaluate(() => {
      const bubbles = [...document.querySelectorAll('[data-cgui="message-assistant"]')];
      const b1 = bubbles.find((b) => (b.textContent || '').includes('B10_ILLEGAL_ONLY_TURN'));
      if (!b1) return { found: false, locals: [], badHrefs: [] };
      const locals = [...b1.querySelectorAll('[data-link-kind="local-file"]')].map((e) => (e.textContent || '').trim());
      const badHrefs = [...b1.querySelectorAll('a[href]')].map((a) => a.getAttribute('href') || '').filter((h) => /^(javascript|data|vbscript):/i.test(h.trim()));
      return { found: true, locals, badHrefs };
    });
    expect(turn1Links.found, `[${phaseLabel}] 须定位第 1 轮非法候选消息`).toBe(true);
    expect(turn1Links.locals, `[${phaseLabel}] 全部非法/越界裸候选与反引号候选须整段保持纯文本，严禁局部子串点亮：${JSON.stringify(turn1Links.locals)}`).toEqual([]);
    expect(turn1Links.badHrefs, `[${phaseLabel}] 严禁渲染危险协议 href`).toEqual([]);
  };

  // 1) 完整态检验第 1 轮零局部子串点亮
  await assertFirstTurnZeroLinks('完整态');

  // 2) 显式越界链接前端静态即拦：弹出明确拦截提示且 0 次 /api/files/read 请求
  const fileReadUrls = [];
  page.on('request', (req) => {
    if (urlMatchesPath(req.url(), '/api/files/read')) fileReadUrls.push(req.url());
  });

  const linkNotice = page.locator('[data-testid="chat-link-notice"]').first();
  const securityNoticeRe = /越界|禁止|安全|工作区|不允许|符号链接|拒绝|拦截|超出|非法|不可访问|无权|无法打开/;

  for (const label of ['点击越界相对', '点击相邻前缀', '点击编码分隔']) {
    const countBefore = fileReadUrls.length;
    const el = page.locator('.markdown-content').getByText(label, { exact: false }).first();
    await expect(el).toBeVisible({ timeout: 6_000 });
    await el.click();
    await expect(
      linkNotice,
      `显式越界链接「${label}」点击须立刻弹出安全拦截提示条`,
    ).toBeVisible({ timeout: 6_000 });
    await expect(
      linkNotice,
      `显式越界链接「${label}」拦截提示条须包含明确安全拒绝语义`,
    ).toContainText(securityNoticeRe, { timeout: 6_000 });
    expect(fileReadUrls.length, `显式静态越界链接「${label}」严禁发出 /api/files/read 网络请求，实测新增：${JSON.stringify(fileReadUrls.slice(countBefore))}`).toBe(countBefore);
  }

  // 3) 工作区内符号链接逃逸：服务端实路径校验拒绝并弹安全提示，绝不泄露目标文件内容
  if (process.platform !== 'win32') {
    const symEl = page.locator('.markdown-content').getByText('点击软链逃逸', { exact: false }).first();
    await expect(symEl).toBeVisible({ timeout: 6_000 });
    await symEl.click();
    await expect(
      linkNotice,
      '软链逃逸点击后须由服务端拒绝并在界面弹出安全拦截提示条',
    ).toBeVisible({ timeout: 8_000 });
    await expect(
      linkNotice,
      '软链逃逸安全拦截提示条须包含明确拒绝语义',
    ).toContainText(securityNoticeRe, { timeout: 8_000 });
    await page.waitForTimeout(250);
    const bodyText = await page.locator('body').innerText();
    expect(bodyText, '软链逃逸绝不得泄露工作区外文件内容').not.toContain('R354_OUTSIDE_SECRET_DO_NOT_LEAK');
  }

  // 4) 截断态复验第 1 轮：../outside.ts 等越界候选在截断态同样整段拒绝零局部点亮
  await page.route((u) => urlMatchesPath(u.toString(), '/api/files/search'), (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ files: ['a.ts', 'foo.txt'], truncated: true }),
  }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B10_ILLEGAL_ONLY_TURN' });
  await page.waitForTimeout(200);
  await assertFirstTurnZeroLinks('截断态');
});

test('B11 互斥优先级、本轮唯一触达优先、惯例无扩展名短名与截断态降级边界', async ({ page }) => {
  allowExpectedConsoleError(page, /404|ENOENT|files\/read|not found/i);

  const ws = srv.createWorkspace('r354-b11-prio', { initGit: true, inHome: true });
  const touchFiles = [
    ['a/b', 'real extensionless file a/b\n'],
    ['build/Makefile', 'all:\n\techo ok\n'],
    ['pkg1/index.ts', 'export const p1 = 1;\n'],
    ['pkg2/index.ts', 'export const p2 = 2;\n'],
    ['docs/my notes.md', '# My Notes\n'],
    ['src/deep/new.ts', 'export const deepNew = 1;\n'],
    ['src/App.jsx', 'export default function App() { return null; }\n'],
    ['Screenshot (1).png', makeSolidPng(24, 24)],
    ['my notes.md', '# Root Spaced Notes\n'],
  ];
  for (const [rel, body] of touchFiles) {
    const full = path.join(ws.cwd, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }

  const pkg2Index = path.join(ws.cwd, 'pkg2', 'index.ts');
  const absRootSpaced = path.join(ws.cwd, 'my notes.md');

  const sess = srv.seedSession(ws, {
    title: 'B11优先级与截断态边界会话',
    turns: [
      {
        q: '第 1 轮未触达任何文件',
        a: [
          'B11_TURN1',
          '- 真实无后缀：a/b',
          '- 唯一扩展名短名：Screenshot (1).png 与 App.jsx',
          '- 裸惯例名：Makefile ；反引号惯例名：`Makefile`',
          '- 重名未触达：index.ts',
          '- 已收录含空格：docs/my notes.md',
          '- 无空格深层显式：src/deep/new.ts',
          `- 根目录绝对含空格：${absRootSpaced}`,
          '- 缺失显式路径：src/deep/missing-ghost.ts',
        ].join('\n'),
      },
      {
        q: '第 2 轮仅触达 pkg2/index.ts',
        tools: [
          { id: 'toolu_b11_t2', name: 'Edit', input: { file_path: pkg2Index, old_string: '2', new_string: '22' }, result: 'Edited pkg2/index.ts' },
        ],
        a: 'B11_TURN2 本轮唯一触达重名短名：index.ts 。',
      },
    ],
  });

  const collectTurnLinks = async (marker) => page.evaluate((mk) => {
    const bubble = [...document.querySelectorAll('[data-cgui="message-assistant"]')].find((b) => (b.textContent || '').includes(mk));
    if (!bubble) return [];
    return [...bubble.querySelectorAll('[data-link-kind="local-file"]')].map((e) => ({
      text: (e.textContent || '').trim(),
      title: e.getAttribute('title') || '',
    }));
  }, marker);

  const indexTracker = trackWorkspaceIndexReady(page, ws.name);
  try {
    await bootApp(page, srv.base, { cleanStorage: true });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B11_TURN2' });
    await indexTracker.waitReady(1);

    // 1) 完整态校验（等待索引就绪并完成 React 渲染后在同一快照下严格校验全部正反向断言）
    await expect(async () => {
      const fullT1 = await collectTurnLinks('B11_TURN1');
      const fullT1Texts = fullT1.map((x) => x.text);
      expect(fullT1Texts, '完整态真实无扩展名 a/b 须点亮').toContain('b');
      expect(fullT1Texts, '完整态唯一扩展名短名 Screenshot (1).png 须点亮').toContain('Screenshot (1).png');
      expect(fullT1Texts, '完整态唯一扩展名短名 App.jsx 须点亮').toContain('App.jsx');
      const makeLinks = fullT1.filter((x) => x.text === 'Makefile');
      expect(makeLinks.length, `裸文本 Makefile 须保持纯文本、仅反引号 \`Makefile\` 点亮（共 1 处），实测 ${JSON.stringify(makeLinks)}`).toBe(1);
      expect(makeLinks[0].title, '反引号 Makefile 须指向唯一 build/Makefile').toContain('build/Makefile');
      expect(fullT1.filter((x) => x.text === 'index.ts'), '第 1 轮未触达的重名 index.ts 须拒绝不猜').toEqual([]);

      const fullT2 = await collectTurnLinks('B11_TURN2');
      expect(fullT2.length, '第 2 轮本轮唯一触达重名短名 index.ts 须优先点亮').toBe(1);
      expect(fullT2[0].text).toBe('index.ts');
      expect(fullT2[0].title, '本轮触达 index.ts 须解析到 pkg2/index.ts').toContain('pkg2/index.ts');
    }).toPass({ timeout: 10_000 });

    // 2) 截断态（files 仅收录 a/b 与 docs/my notes.md，truncated: true）
    let truncSearchServed = 0;
    await page.route((u) => urlMatchesPath(u.toString(), '/api/files/search'), (route) => {
      truncSearchServed += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ files: ['a/b', 'docs/my notes.md'], truncated: true }),
      });
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B11_TURN2' });
    await expect.poll(() => truncSearchServed >= 1, { timeout: 15_000, message: '截断态须触发 /api/files/search 路由响应' }).toBe(true);

    await expect(async () => {
      const truncT1 = await collectTurnLinks('B11_TURN1');
      const truncT1Texts = truncT1.map((x) => x.text);
      expect(truncT1Texts, '截断态已收录含空格 docs/my notes.md 须点亮').toContain('my notes.md');
      expect(truncT1Texts, '截断态未收录无空格合规显式路径 src/deep/new.ts 须降级点亮').toContain('new.ts');
      expect(truncT1Texts, '截断态未触达短名 App.jsx 须保持纯文本').not.toContain('App.jsx');
      expect(truncT1Texts, '截断态未触达短名 Screenshot (1).png 须保持纯文本').not.toContain('Screenshot (1).png');
      expect(truncT1.some((x) => x.text === 'my' || /\/my$/.test(x.title)), `截断态未收录含空格绝对路径 ${absRootSpaced} 须整段拒绝，绝不截断成 /my 点亮：${JSON.stringify(truncT1)}`).toBe(false);

      const truncT2 = await collectTurnLinks('B11_TURN2');
      expect(truncT2.length, '截断态下第 2 轮本轮唯一触达 index.ts 仍须不受截断影响优先点亮').toBe(1);
      expect(truncT2[0].title).toContain('pkg2/index.ts');
    }).toPass({ timeout: 10_000 });
  } finally {
    indexTracker.dispose();
  }

  // 3) 截断态点击降级点亮但磁盘不存在的 src/deep/missing-ghost.ts -> 清晰「文件不存在」可读提示，页面不报错
  const ghostLink = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^missing-ghost\.ts$/ }).first();
  await expect(ghostLink, '截断态未收录合规无空格显式路径 missing-ghost.ts 应降级点亮').toBeVisible({ timeout: 6_000 });
  await ghostLink.click();
  await expect(
    page.locator('[data-testid="chat-link-notice"]').first().or(page.getByText(/不存在|找不到|未找到/).first()),
    '点击磁盘不存在文件须给出清晰的「文件不存在」可读提示',
  ).toBeVisible({ timeout: 8_000 });
});

test('B12 句中裸 file:// 协议识别与整行无空格内联大图 vs 含空格/句中/列表/反引号媒体链接边界', async ({ page }) => {
  const ws = srv.createWorkspace('r354-b12-media', { initGit: true, inHome: true });
  const mediaDir = path.join(ws.cwd, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });
  const soloPng = path.join(mediaDir, 'solo.png');
  const spacedPng = path.join(mediaDir, 'spaced photo.png');
  const inlinePng = path.join(mediaDir, 'inline.png');
  const clipMp4 = path.join(mediaDir, 'clip.mp4');
  fs.writeFileSync(soloPng, makeSolidPng(64, 48, [0x06, 0xb6, 0xd4, 255]));
  fs.writeFileSync(spacedPng, makeSolidPng(48, 36, [0x10, 0xb9, 0x81, 255]));
  fs.writeFileSync(inlinePng, makeSolidPng(48, 36, [0x3b, 0x82, 0xf6, 255]));
  fs.writeFileSync(clipMp4, makeMinimalMp4());

  const outsidePng = path.join(srv.runDir, 'outside-b12.png');
  fs.writeFileSync(outsidePng, makeSolidPng(32, 32));

  const sess = srv.seedSession(ws, {
    title: 'B12内联媒体与裸file协议会话',
    turns: [
      {
        q: '检验整行无空格图片、含空格图片、句中/列表音视频与裸 file:// 路径边界',
        a: [
          'B12_START',
          '',
          soloPng,
          '',
          'media/spaced photo.png',
          '',
          '- 列表图片见 media/inline.png 预览',
          '句中视频见 media/clip.mp4 以及反引号 `media/inline.png`',
          `句中协议：合规 file://${inlinePng} 与越界 file://${outsidePng} 以及非法 file:///etc/passwd`,
        ].join('\n'),
      },
    ],
  });

  const indexTracker = trackWorkspaceIndexReady(page, ws.name);
  try {
    await bootApp(page, srv.base, { cleanStorage: true });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B12_START' });
    await indexTracker.waitReady(1);
  } finally {
    indexTracker.dispose();
  }

  // 1) 整行独立无空格图片路径继续以内联大图渲染
  const soloImg = page.locator('.markdown-content img, [data-testid="inline-media-image"] img').first();
  await waitImgDecoded(soloImg, '整行独立无空格图片 solo.png 须以内联大图渲染');

  // 2) 整行含空格图片、列表/句中/反引号图片与视频均渲染为带图标的可点击短名链接
  const spacedLink = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^spaced photo\.png$/ }).first();
  await expect(spacedLink, '含空格图片路径须渲染为可点击短名链接 spaced photo.png').toBeVisible({ timeout: 8_000 });
  await expect(spacedLink.locator('svg').first()).toBeVisible();

  const videoLink = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^clip\.mp4$/ }).first();
  await expect(videoLink, '句中视频路径须渲染为可点击短名链接 clip.mp4').toBeVisible({ timeout: 8_000 });
  await expect(videoLink.locator('svg').first()).toBeVisible();

  // 列表 + 反引号 + 工作区内合规 file:// => 共 3 处 inline.png 链接
  const inlineLinks = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^inline\.png$/ });
  await expect(inlineLinks, '列表、反引号与工作区内合规裸 file:// 共应生成 3 处 inline.png 链接').toHaveCount(3, { timeout: 8_000 });

  // 工作区外与非法 file:// 整体保持纯文本
  await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /outside-b12\.png|passwd/ }), '工作区外或非法 file:// 严禁点亮').toHaveCount(0);

  // 点击含空格图片链接 -> 在右侧面板打开预览
  await spacedLink.click();
  await expect(page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first(), '点击含空格图片链接须在右侧面板预览').toBeVisible({ timeout: 10_000 });
});

test('B13 围栏代码块、缩进代码块、行内命令、数学公式与外部链接嵌套格式防嵌套链接', async ({ page }) => {
  const ws = srv.createWorkspace('r354-b13-excl', { initGit: true, inHome: true });
  fs.mkdirSync(path.join(ws.cwd, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws.cwd, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(ws.cwd, 'src', 'a.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(ws.cwd, 'docs', 'a.md'), '# A\n');

  const sess = srv.seedSession(ws, {
    title: 'B13排除子树与防嵌套链接会话',
    turns: [
      {
        q: '检验代码块、公式、命令与外部链接嵌套零嵌套 <a>',
        a: [
          'B13_START',
          '',
          '```ts',
          '// 围栏代码块内不得链接化',
          'const f = "src/a.ts";',
          'const d = "docs/a.md";',
          '```',
          '',
          '    // 缩进代码块内不得链接化: src/a.ts docs/a.md',
          '',
          '行内命令：`node src/a.ts` 与行内公式 $src/a.ts$',
          '',
          '$$',
          'docs/a.md',
          '$$',
          '',
          '外部链接嵌套：[加粗 **src/a.ts**](https://example.com/bold) | [_docs/a.md_](https://example.com/italic) | [`src/a.ts`](https://example.com/code)',
          '',
          '对照正常链接：src/a.ts',
        ].join('\n'),
      },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B13_START' });

  const audit = await page.evaluate(() => {
    const md = document.querySelector('[data-cgui="message-assistant"] .markdown-content');
    if (!md) return null;
    const preLinks = md.querySelectorAll('pre [data-link-kind="local-file"]').length;
    const mathLinks = md.querySelectorAll('.katex [data-link-kind="local-file"], .katex-display [data-link-kind="local-file"], math [data-link-kind="local-file"]').length;
    const nestedAnchors = md.querySelectorAll('a a').length;
    const extLinks = [...md.querySelectorAll('a[href^="https://example.com"]')].map((a) => ({
      href: a.getAttribute('href'),
      innerLocalCount: a.querySelectorAll('[data-link-kind="local-file"]').length,
    }));
    const allLocals = [...md.querySelectorAll('[data-link-kind="local-file"]')].map((el) => (el.textContent || '').trim());
    return { preLinks, mathLinks, nestedAnchors, extLinks, allLocals };
  });

  expect(audit, '须渲染 Markdown 容器').toBeTruthy();
  expect(audit.preLinks, '围栏与缩进代码块内不得生成本地文件链接').toBe(0);
  expect(audit.mathLinks, '数学公式内不得生成本地文件链接').toBe(0);
  expect(audit.nestedAnchors, '整条消息严禁出现嵌套 <a>').toBe(0);
  expect(audit.extLinks.length, '3 个外部链接均须完整保留').toBe(3);
  for (const ext of audit.extLinks) {
    expect(ext.innerLocalCount, `外部链接 ${ext.href} 内部严禁生成本地文件链接`).toBe(0);
  }
  // 只有最后一行「对照正常链接：src/a.ts」的 1 个合法链接
  expect(audit.allLocals, `除对照正常链接外，排除子树均不得产生本地文件链接，实测：${JSON.stringify(audit.allLocals)}`).toEqual(['a.ts']);
});

test('B14 流式输出精确末端防抖（前序/闭合尾部/非末尾即时点亮，仅最末未闭合片段 ~150ms 稳定延迟）', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const ws = srv.createWorkspace('r354-b14-stream', { initGit: true, inHome: true });
  const docs = path.join(ws.cwd, 'docs');
  fs.mkdirSync(docs, { recursive: true });
  for (const n of ['p1.md', 'p2.md', 'p3.md', 'p4.md', 'stream-target.md']) {
    fs.writeFileSync(path.join(docs, n), `# ${n}\n`);
  }

  const sess = srv.seedSession(ws, {
    title: 'B14流式精确末端防抖会话',
    turns: [{ q: '初始化会话', a: 'B14_INIT_READY' }],
  });

  srv.writeScript('b14-stream-debounce', [
    {
      streamText: [
        {
          text: '前序已完成段落见 docs/p1.md\n\n- 列表项见 docs/p2.md\n\n末尾已被格式符闭合：**docs/p3.md**',
          touchFile: 'b14-stage1.flag',
          waitFile: 'b14-go2.flag',
          timeoutMs: 25_000,
        },
        {
          text: '\n\n前序见 docs/p4.md 末尾外链 [外链](https://example.com)\n\n正在输出半截路径 docs/stream-tar',
          touchFile: 'b14-stage2.flag',
          waitFile: 'b14-go3.flag',
          timeoutMs: 25_000,
        },
        {
          text: 'get.md',
          touchFile: 'b14-stage3.flag',
          waitFile: 'b14-finish.flag',
          timeoutMs: 25_000,
        },
      ],
    },
  ]);

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B14_INIT_READY' });

  const input = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
  await input.fill('验证流式精确末端防抖 R354_SCRIPT:b14-stream-debounce');
  await input.press('Enter');

  // 阶段 1：前序已完成段落、列表项与已被 **...** 闭合的尾部在流式期间立即稳定点亮
  expect(await waitFor(() => srv.hasCtl('b14-stage1.flag'), 15_000), '假 CLI 须推流到 stage1').toBeTruthy();
  const lastAssistant = page.locator('[data-cgui="message-assistant"]').last();
  await expect(lastAssistant.locator('[data-link-kind="local-file"]').filter({ hasText: /^p1\.md$/ }), '流式期间前序已完成段落 p1.md 须立即点亮').toHaveCount(1, { timeout: 5_000 });
  await expect(lastAssistant.locator('[data-link-kind="local-file"]').filter({ hasText: /^p2\.md$/ }), '流式期间列表项 p2.md 须立即点亮').toHaveCount(1, { timeout: 5_000 });
  await expect(lastAssistant.locator('[data-link-kind="local-file"]').filter({ hasText: /^p3\.md$/ }), '流式期间已闭合加粗尾部 **docs/p3.md** 须立即点亮').toHaveCount(1, { timeout: 5_000 });

  // 阶段 2：末尾为外部链接时的前序 p4.md 立即点亮，末尾半截 docs/stream-tar 不误点亮
  srv.touchCtl('b14-go2.flag');
  expect(await waitFor(() => srv.hasCtl('b14-stage2.flag'), 15_000), '假 CLI 须推流到 stage2').toBeTruthy();
  await expect(lastAssistant.locator('[data-link-kind="local-file"]').filter({ hasText: /^p4\.md$/ }), '末尾为外链时的前序 p4.md 须立即点亮').toHaveCount(1, { timeout: 5_000 });
  await expect(lastAssistant.locator('[data-link-kind="local-file"]').filter({ hasText: /stream-tar/ }), '半截路径 docs/stream-tar 严禁误点亮').toHaveCount(0);

  // 阶段 3：补齐末尾未闭合路径 get.md -> 经过 ~150ms 稳定防抖后点亮，且完成回合后无闪烁丢失
  srv.touchCtl('b14-go3.flag');
  expect(await waitFor(() => srv.hasCtl('b14-stage3.flag'), 15_000), '假 CLI 须推流到 stage3').toBeTruthy();
  await expect(lastAssistant.locator('[data-link-kind="local-file"]').filter({ hasText: /^stream-target\.md$/ }), '最末未闭合路径在 ~150ms 稳定后须点亮为 stream-target.md').toHaveCount(1, { timeout: 3_000 });

  srv.touchCtl('b14-finish.flag');
  await page.waitForTimeout(300);
  for (const expectedName of ['p1.md', 'p2.md', 'p3.md', 'p4.md', 'stream-target.md']) {
    await expect(lastAssistant.locator('[data-link-kind="local-file"]').filter({ hasText: new RegExp(`^${expectedName.replace('.', '\\.')}$`) }), `流式结束后 ${expectedName} 须稳定保留无回溯闪烁`).toHaveCount(1, { timeout: 6_000 });
  }
});

test('B15 最外层块级体量熔断（512 跨边界 / 16384 字符 / 64 链接跨嵌套共享 / 500 含空格加速表上限）', async ({ page }) => {
  const ws = srv.createWorkspace('r354-b15-limits', { initGit: true, inHome: true });
  fs.mkdirSync(path.join(ws.cwd, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(ws.cwd, 'notes.md'), '# Notes\n');
  fs.writeFileSync(path.join(ws.cwd, 'docs', 'a.md'), '# A\n');
  fs.writeFileSync(path.join(ws.cwd, 'docs', 'b.md'), '# B\n');

  // 创建 600 个含空格根目录唯一文件 f0001 notes.md .. f0600 notes.md
  for (let i = 1; i <= 600; i += 1) {
    const fname = `f${String(i).padStart(4, '0')} notes.md`;
    fs.writeFileSync(path.join(ws.cwd, fname), `# File ${i}\n`);
  }

  // ① 513 字符前缀 + 空格 + notes.md
  const prefix513 = `${'dir/'.repeat(128)}x`;
  expect(prefix513.length).toBe(513);
  const case1 = `CASE1_LONG_CANDIDATE ${prefix513} notes.md`;

  // ② 超 16,384 字符：普通 9000 + 加粗 8000 同段落，及两个各 9000 子段落的引用块
  const pad9kA = `docs/a.md ${'a'.repeat(9000)}`;
  const pad8kB = `**docs/b.md ${'b'.repeat(8000)}**`;
  const case2Para = `CASE2_PARA ${pad9kA} ${pad8kB}`;
  const case2Quote = `> CASE2_QUOTE_1 docs/a.md ${'q'.repeat(9000)}\n>\n> CASE2_QUOTE_2 docs/b.md ${'w'.repeat(9000)}`;

  // ③ 单块累计 64 处上限：混合格式段落（35 普通 + 25 加粗 + 10 斜体 = 70），以及两各 35 处子段落的引用块
  const mixPlain = Array.from({ length: 35 }, () => 'docs/a.md').join(' ');
  const mixBold = Array.from({ length: 25 }, () => '**docs/a.md**').join(' ');
  const mixItalic = Array.from({ length: 10 }, () => '*docs/a.md*').join(' ');
  const case3Para = `CASE3_MIXED ${mixPlain} ${mixBold} ${mixItalic}`;

  const q35A = Array.from({ length: 35 }, () => 'docs/b.md').join(' ');
  const q35B = Array.from({ length: 35 }, () => 'docs/b.md').join(' ');
  const case3Quote = `> CASE3_Q1 ${q35A}\n>\n> CASE3_Q2 ${q35B}`;

  const f0501Full = path.join(ws.cwd, 'f0501 notes.md');

  const sess = srv.seedSession(ws, {
    title: 'B15体量熔断与500含空格上限会话',
    turns: [
      {
        q: '第 1 轮检验 512 / 16384 / 64 与 500 含空格未触达边界',
        a: [
          case1,
          '',
          case2Para,
          '',
          case2Quote,
          '',
          case3Para,
          '',
          case3Quote,
          '',
          'CASE4_SPACED_LIMIT 裸文本第500条 f0500 notes.md ；裸文本第501条 f0501 notes.md ；反引号第501条 `f0501 notes.md` 。',
        ].join('\n'),
      },
      {
        q: '第 2 轮工具触达 f0501 notes.md 后裸文本放行',
        tools: [
          { id: 'toolu_b15_touch501', name: 'Read', input: { file_path: f0501Full }, result: '# File 501' },
        ],
        a: 'CASE4_TOUCHED_501 本轮触达后裸文本 f0501 notes.md 须立即点亮。',
      },
    ],
  });

  const indexTracker = trackWorkspaceIndexReady(page, ws.name);
  try {
    await bootApp(page, srv.base, { cleanStorage: true });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'CASE4_TOUCHED_501' });
    await indexTracker.waitReady(1);

    const inspectBlocks = async () => page.evaluate(() => {
      const bubbles = [...document.querySelectorAll('[data-cgui="message-assistant"]')];
      const b1 = bubbles.find((b) => (b.textContent || '').includes('CASE1_LONG_CANDIDATE'));
      const b2 = bubbles.find((b) => (b.textContent || '').includes('CASE4_TOUCHED_501'));
      if (!b1 || !b2) return null;

      const findBlock = (root, tag, needle) => [...root.querySelectorAll(tag)].find((el) => (el.textContent || '').includes(needle));
      const countLocal = (el) => (el ? el.querySelectorAll('[data-link-kind="local-file"]').length : -1);

      const pCase1 = findBlock(b1, 'p', 'CASE1_LONG_CANDIDATE');
      const pCase2 = findBlock(b1, 'p', 'CASE2_PARA');
      const bqCase2 = findBlock(b1, 'blockquote', 'CASE2_QUOTE_1');
      const pCase3 = findBlock(b1, 'p', 'CASE3_MIXED');
      const bqCase3 = findBlock(b1, 'blockquote', 'CASE3_Q1');
      const bqCase3Ps = bqCase3 ? [...bqCase3.querySelectorAll('p')] : [];
      const pCase4 = findBlock(b1, 'p', 'CASE4_SPACED_LIMIT');

      const c4Links = pCase4 ? [...pCase4.querySelectorAll('[data-link-kind="local-file"]')].map((e) => ({
        text: (e.textContent || '').trim(),
        inCode: Boolean(e.closest('code') || e.querySelector('code')),
      })) : [];
      const b2Links = [...b2.querySelectorAll('[data-link-kind="local-file"]')].map((e) => (e.textContent || '').trim());

      return {
        case1Links: countLocal(pCase1),
        case2ParaLinks: countLocal(pCase2),
        case2QuoteLinks: countLocal(bqCase2),
        case3ParaLinks: countLocal(pCase3),
        case3QuoteTotal: countLocal(bqCase3),
        case3QuoteP1: countLocal(bqCase3Ps[0]),
        case3QuoteP2: countLocal(bqCase3Ps[1]),
        c4Links,
        b2Links,
      };
    });

    const assertBlockSnapshot = (snap, phaseLabel) => {
      expect(snap, `[${phaseLabel}] 须定位 B15 各块级测试样例`).toBeTruthy();

      // ① 513 字符前缀 + 空格 + notes.md 整段纯文本，尾段 notes.md 绝不被二次点亮
      expect(snap.case1Links, `[${phaseLabel}] 跨 512 字符边界超长候选整段保持纯文本，尾段 notes.md 绝不二次点亮`).toBe(0);

      // ② 超 16,384 字符整段与整个引用块保持纯文本
      expect(snap.case2ParaLinks, `[${phaseLabel}] 普通+加粗累计超 16,384 字符整段须保持纯文本`).toBe(0);
      expect(snap.case2QuoteLinks, `[${phaseLabel}] 两段累计超 16,384 字符整个引用块须保持纯文本`).toBe(0);

      // ③ 单块累计严格 64 处上限（跨嵌套子段落共享外层同一上限）
      expect(snap.case3ParaLinks, `[${phaseLabel}] 普通 35+加粗 25+斜体 10 混合格式段落须严格仅前 64 处点亮`).toBe(64);
      expect(snap.case3QuoteTotal, `[${phaseLabel}] 嵌套两子段落引用块合计须严格 64 处点亮`).toBe(64);
      expect(snap.case3QuoteP1, `[${phaseLabel}] 引用块第 1 子段落应点亮全部 35 处`).toBe(35);
      expect(snap.case3QuoteP2, `[${phaseLabel}] 引用块第 2 子段落应仅点亮剩余 29 处（最后 6 处纯文本）`).toBe(29);

      // ④ 600 个含空格文件第 500 vs 第 501 条边界
      const c4_500 = snap.c4Links.filter((x) => x.text === 'f0500 notes.md');
      const c4_501 = snap.c4Links.filter((x) => x.text === 'f0501 notes.md');
      expect(c4_500.length, `[${phaseLabel}] 裸文本第 500 条 f0500 notes.md 须点亮`).toBe(1);
      expect(c4_501.length, `[${phaseLabel}] 未触达第 501 条仅反引号点亮（裸文本保持纯文本），共应为 1 处，实测：${JSON.stringify(snap.c4Links)}`).toBe(1);
      expect(snap.b2Links, `[${phaseLabel}] 第 2 轮本轮触达 f0501 notes.md 后裸文本须正常点亮`).toContain('f0501 notes.md');
    };

    // 等待 603 文件完整索引返回并完成前端重渲染后再校验完整快照
    let snap1 = null;
    await expect(async () => {
      snap1 = await inspectBlocks();
      assertBlockSnapshot(snap1, '初始渲染');
    }).toPass({ timeout: 10_000 });

    // 触发重渲染后再次核验 64 处上限、分布与第 500/501 含空格边界严格一致
    await switchDensity(page, '宽松');
    await switchDensity(page, '标准');
    const snap2 = await inspectBlocks();
    assertBlockSnapshot(snap2, '重渲染后');
    expect(snap2, '重渲染后全部块级体量与含空格边界结果须与初始就绪快照严格一致').toEqual(snap1);
  } finally {
    indexTracker.dispose();
  }
});

test('B16 公网受限态 Fail-Closed、未确认→本机→受限→本机连续切换与迟到旧响应隔离', async ({ page }) => {
  allowExpectedConsoleError(page, /403|LOCAL_ONLY|TUNNEL_SCOPE_RESTRICTED/i);

  const ws = srv.createWorkspace('r354-b16-gate', { initGit: true, inHome: true });
  fs.mkdirSync(path.join(ws.cwd, 'docs'), { recursive: true });
  const touchedFile = path.join(ws.cwd, 'docs', 'touched.md');
  const freshFile = path.join(ws.cwd, 'docs', 'fresh-ok.md');
  fs.writeFileSync(touchedFile, '# Touched\n');
  fs.writeFileSync(freshFile, '# Fresh OK\n');

  const sess = srv.seedSession(ws, {
    title: 'B16受限态与迟到响应隔离会话',
    turns: [
      {
        q: '读取 touched.md 并引用工作区路径',
        tools: [
          { id: 'toolu_b16_r', name: 'Read', input: { file_path: touchedFile }, result: '# Touched' },
        ],
        a: 'B16_BODY 本轮触达 docs/touched.md ，反引号 `docs/fresh-ok.md` ，过期幽灵 `docs/stale-ghost.md` 。',
      },
    ],
  });

  // 1) 真实公网受限代理：零 /api/files/search 请求，正文（含本轮触达）全保持纯文本
  const tun = await srv.startTunnelAndLogin('standard', 'r354-b16-remote', 'R354!B16Remote#2026', '203.0.113.86');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  try {
    let remoteSearchCalls = 0;
    const onRemoteReq = (req) => {
      if (urlMatchesPath(req.url(), '/api/files/search')) remoteSearchCalls += 1;
    };
    page.on('request', onRemoteReq);
    await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B16_BODY' });
    await page.waitForTimeout(350);
    page.off('request', onRemoteReq);

    expect(remoteSearchCalls, '公网受限态严禁发出任何 /api/files/search 网络请求').toBe(0);
    await expect(page.locator('.markdown-content [data-link-kind="local-file"]'), '公网受限态正文反引号/裸路径（含本轮触达）须全部保持纯文本').toHaveCount(0);
  } finally {
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }

  // 2) 同一会话页面内按序验证「未确认 → 本机 → 受限 → 本机」连续切换与迟到旧响应丢弃
  const AUTH_LOCAL_BODY = JSON.stringify({
    required: false,
    authed: true,
    isLocal: true,
    viaTunnel: false,
    accessProfile: 'local',
  });
  const AUTH_RESTRICTED_BODY = JSON.stringify({
    required: true,
    authed: true,
    isLocal: false,
    viaTunnel: true,
    accessProfile: 'standard',
  });

  let stage = 'pending'; // 'pending' | 'local-first' | 'restricted' | 'local-restored'
  const pendingAuthResolvers = [];
  const staleSearchResolvers = [];
  let authReqTotal = 0;
  let authResRestricted = 0;
  let authResLocalAfterRestricted = 0;
  let searchCountPending = 0;
  let searchCountRestricted = 0;
  let restoredSearchCount = 0;

  const releaseResolvers = (list) => {
    while (list.length > 0) {
      const fn = list.shift();
      try { fn(); } catch { /* 忽略 */ }
    }
  };

  const authStatusMatcher = (u) => urlMatchesPath(u.toString(), '/api/auth-status');
  const fileSearchMatcher = (u) => urlMatchesPath(u.toString(), '/api/files/search');

  await page.route(authStatusMatcher, async (route) => {
    authReqTotal += 1;
    if (stage === 'pending') {
      await new Promise((resolve) => { pendingAuthResolvers.push(resolve); });
    }
    const curStage = stage;
    const isRestricted = curStage === 'restricted';
    try {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: isRestricted ? AUTH_RESTRICTED_BODY : AUTH_LOCAL_BODY,
      });
    } catch {
      return;
    }
    if (isRestricted) authResRestricted += 1;
    else if (curStage === 'local-restored') authResLocalAfterRestricted += 1;
  });

  await page.route(fileSearchMatcher, async (route) => {
    if (stage === 'pending') searchCountPending += 1;
    if (stage === 'restricted') searchCountRestricted += 1;
    if (stage === 'local-first') {
      // 挂起受限前本机搜索，等切到受限再重回本机拿到新响应后才放行（模拟迟到旧响应含 stale-ghost.md）
      await new Promise((resolve) => { staleSearchResolvers.push(resolve); });
      try {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: ['docs/stale-ghost.md'], truncated: false }),
        });
      } catch { /* 前端切域主动中止旧在途请求属预期 */ }
      return;
    }
    if (stage === 'local-restored') restoredSearchCount += 1;
    try {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ files: ['docs/fresh-ok.md', 'docs/touched.md'], truncated: false }),
      });
    } catch { /* 忽略已中止请求 */ }
  });

  const waitAuthReconcile = async (getCount, label) => {
    const before = getCount();
    await expect.poll(async () => {
      if (getCount() > before) return true;
      await page.evaluate(() => {
        window.dispatchEvent(new Event('blur'));
        try {
          Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
          Object.defineProperty(document, 'hidden', { value: true, configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
        } catch {
          /* 部分引擎不允许覆写只读属性，忽略并继续派发恢复前台事件 */
        } finally {
          try { delete document.visibilityState; } catch { /* 忽略 */ }
          try { delete document.hidden; } catch { /* 忽略 */ }
        }
        window.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('pageshow'));
        window.dispatchEvent(new Event('online'));
      });
      await page.waitForTimeout(80);
      return getCount() > before;
    }, {
      timeout: 12_000,
      intervals: [150, 300, 500, 1000, 1000],
      message: `${label} 须重新向 /api/auth-status 对账`,
    }).toBe(true);
  };

  try {
    await bootApp(page, srv.base, { cleanStorage: true });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B16_BODY' });
    await page.waitForTimeout(300);

    // 阶段 A：未确认身份阶段 -> 确认已拦截 /api/auth-status，零 /api/files/search 请求，零文件链接
    expect(authReqTotal, '应用初始化须请求公开端点 /api/auth-status').toBeGreaterThanOrEqual(1);
    expect(searchCountPending, '未确认本机身份阶段零 /api/files/search 请求').toBe(0);
    await expect(page.locator('.markdown-content [data-link-kind="local-file"]'), '未确认身份阶段正文须保持纯文本').toHaveCount(0);

    // 阶段 B：放行确认进入本机 -> 发出第 1 次 /api/files/search（被挂起为迟到旧响应）
    stage = 'local-first';
    releaseResolvers(pendingAuthResolvers);
    await expect.poll(() => staleSearchResolvers.length > 0, { timeout: 8_000, message: '进入本机态后应发出第 1 次文件列表请求' }).toBe(true);

    // 阶段 C：切换到受限态并触发前台认证对账 -> 零新请求，零文件链接，零报错
    stage = 'restricted';
    await waitAuthReconcile(() => authResRestricted, '阶段 C 切至公网受限态');
    await page.waitForTimeout(250);
    expect(searchCountRestricted, '切至受限态期间严禁发出新的 /api/files/search 请求').toBe(0);
    await expect(page.locator('.markdown-content [data-link-kind="local-file"]'), '切至受限态后正文须保持纯文本').toHaveCount(0);

    // 阶段 D：切回本机态并完成认证对账 -> 发出新请求返回 fresh-ok.md；随后才放行迟到旧响应（stale-ghost.md）
    stage = 'local-restored';
    await waitAuthReconcile(() => authResLocalAfterRestricted, '阶段 D 重回本机态');
    await page.waitForTimeout(250);
    if (restoredSearchCount === 0) {
      await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B16_BODY' });
    }
    await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^fresh-ok\.md$/ }).first(), '重回本机后 fresh-ok.md 须正常点亮').toBeVisible({ timeout: 10_000 });

    // 放行受限前发出的迟到旧响应 -> 必须被静默丢弃，绝不覆写当前工作区结果
    releaseResolvers(staleSearchResolvers);
    await page.waitForTimeout(300);
    await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^fresh-ok\.md$/ }).first(), '迟到旧响应到达后当前 fresh-ok.md 须仍保持点亮').toBeVisible();
    await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^stale-ghost\.md$/ }), '迟到旧响应中的 stale-ghost.md 须被静默丢弃，绝不得覆写点亮').toHaveCount(0);

    // 阶段 E：本机配置项变更后刷新，文件链接保持正常
    await switchDensity(page, '宽松');
    await switchDensity(page, '标准');
    await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^fresh-ok\.md$/ }).first()).toBeVisible();
  } finally {
    stage = 'local-restored';
    releaseResolvers(pendingAuthResolvers);
    releaseResolvers(staleSearchResolvers);
    await page.unroute(authStatusMatcher).catch(() => {});
    await page.unroute(fileSearchMatcher).catch(() => {});
  }
});
