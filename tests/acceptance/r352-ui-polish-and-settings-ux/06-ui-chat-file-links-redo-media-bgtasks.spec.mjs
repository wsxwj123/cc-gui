// r352-ui-polish-and-settings-ux 纯黑盒 UI 验收（五）：T20–T24（覆盖 B37–B40, B46–B56）
// 1) 正文冒号行号跳转与 ADS 拦截、反引号真实路径微标链接、四级短名消歧与防误判安全矩阵、公网静默降级
// 2) 回复「重做」跳过打断标记定位、两类 SESSION_NOT_FOUND 提示区分与横幅零 Emoji
// 3) 内联媒体 SendUserFile/15 分钟 Read 新鲜窗/老图拦截/用户原图不回贴/子代理与技能产出与防噪音
// 4) 同名覆写立显最新画面、工作区外安全兜底卡（本机只读双钮 vs 公网脱敏禁操作）、灯箱 1:1/分辨率/复制图片/引用到输入框
// 5) 后台任务终态收口与耗时冻结、「终止」遇进程已结束立即同步终态并隐藏按钮、接口真失败保留重试
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  startTunnelEdgeProxy,
  makeSolidPng,
  makeSvg,
  newUuid,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  EMOJI_RE,
  allowExpectedConsoleError,
  urlMatchesPath,
  bootApp,
  openSessionByTitle,
  waitImgDecoded,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({
    tag: 'r352-ui-links-media-bg',
    enableFakeCloudflared: true,
  });
  ws = srv.createWorkspace('工作区 R352 链路', { initGit: true, inHome: true, exactName: true });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T20 [B37 / B38 / B39 / B40] 冒号行号跳转与 ADS 拦截、反引号真实路径微标、四级短名消歧、防误判矩阵与截断保守降级', async ({ page }) => {
  // 准备真实工作区文件：多行代码文件、Markdown、无后缀 Dockerfile、唯一短名与重名文件
  const longLines = Array.from({ length: 160 }, (_, i) => `export const line_${i + 1} = ${i + 1}; // R352_LINE_${i + 1}`).join('\n');
  const targetTs = path.join(ws.cwd, 'src', 'TargetFile.ts');
  const uniqueUtil = path.join(ws.cwd, 'src', 'onlyUniqueHelper.ts');
  const dupA = path.join(ws.cwd, 'pkgA', 'index.ts');
  const dupB = path.join(ws.cwd, 'pkgB', 'index.ts');
  const roundRead = path.join(ws.cwd, 'modR', 'shared.ts');
  const roundEdit = path.join(ws.cwd, 'modE', 'shared.ts');
  const dockerFile = path.join(ws.cwd, 'Dockerfile');
  const numFile = path.join(ws.cwd, '200'); // 纯数字文件：无论是否存在均不得被误链接化

  for (const [f, c] of [
    [targetTs, longLines],
    [uniqueUtil, 'export const uniqueOk = true;\n'],
    [dupA, 'export const fromA = 1;\n'],
    [dupB, 'export const fromB = 2;\n'],
    [roundRead, 'export const sharedRead = true;\n'],
    [roundEdit, 'export const sharedEdit = true;\n'],
    [dockerFile, 'FROM node:22-alpine\n'],
    [numFile, 'numeric filename decoy\n'],
  ]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, c);
  }

  const sess = srv.seedSession(ws, {
    title: 'T20文件链接与防误判矩阵会话',
    turns: [
      {
        q: '检验冒号行号、反引号路径、短名消歧与防误判矩阵',
        tools: [
          { id: 'toolu_t20_r', name: 'Read', input: { file_path: roundRead }, result: 'export const sharedRead = true;' },
          { id: 'toolu_t20_e', name: 'Edit', input: { file_path: roundEdit, old_string: 'true', new_string: 'false' }, result: 'Edited' },
        ],
        a: [
          '### 冒号行号测试',
          '- 合法冒号：[单行冒号](src/TargetFile.ts:120) | [行列冒号](src/TargetFile.ts:120:5) | [区间冒号](src/TargetFile.ts:120-130) | [带L区间](src/TargetFile.ts:120-L125) | [行列区间](src/TargetFile.ts:120:5-124:10) | [裸井号区间](src/TargetFile.ts#120-126)',
          '- 非法拦截：[盘符冒号](C:120) | [空名冒号](:120) | [ADS流](src/TargetFile.ts:stream) | [Zone流](src/TargetFile.ts:Zone.Identifier) | [零行号](src/TargetFile.ts:0) | [零列号](src/TargetFile.ts:120:0) | [越界行号](src/TargetFile.ts:9999999)',
          '',
          '### 反引号真实路径与短名消歧',
          `请查看 \`src/TargetFile.ts:120\`、\`${targetTs}\`、\`Dockerfile\`、本轮改过优先 \`shared.ts\`、唯一短名 \`onlyUniqueHelper.ts\`、以及重名保守 \`index.ts\`。`,
          '',
          '### 防误判安全矩阵',
          '禁止点亮：`0`、`200`、`403`、`console.log`、`res.json`、`process.env`、`array.map`、`./test.sh a.ts`、`--watch`、`@scope/pkg`、`https://example.com`、`v0.2.509`、`127.0.0.1`、`./`、`../`、[`src/TargetFile.ts`](https://example.com/keep-web)。',
          '',
          '```ts',
          '// 围栏代码块内路径不得误链接化: src/TargetFile.ts:120',
          'const p = "onlyUniqueHelper.ts";',
          '```',
        ].join('\n'),
      },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: '冒号行号测试' });

  const rightPanel = page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first();

  // 1) 合法冒号行号链接 -> 直接打开右侧文件面板滚动高亮第 120 行，不触发拦截提示
  const colonLink = page.locator('[data-link-kind="local-file"]').filter({ hasText: '单行冒号' }).first();
  await expect(colonLink, '合法冒号行号链接须渲染为 local-file').toBeVisible({ timeout: 10_000 });
  await colonLink.click();
  await expect(rightPanel.locator('[data-comment-line="120"]').first(), '点击 :120 链接须打开 TargetFile.ts 并定位第 120 行').toBeVisible({ timeout: 10_000 });
  await expect(rightPanel.locator('[data-comment-line="120"]').first()).toContainText('R352_LINE_120');

  // 2) 非法盘符/空名/ADS/越界冒号 -> 严禁发出 /api/files/read 请求且维持安全拦截
  let illegalReadRequests = 0;
  page.on('request', (req) => {
    if (req.url().includes('/api/files/read') && /stream|Zone\.Identifier|C%3A120|9999999/i.test(req.url())) {
      illegalReadRequests += 1;
    }
  });
  for (const label of ['盘符冒号', '空名冒号', 'ADS流', 'Zone流', '零行号', '零列号', '越界行号']) {
    const el = page.locator('.markdown-content').getByText(label, { exact: false }).first();
    await expect(el).toBeVisible();
    const isLocal = await el.evaluate((n) => Boolean(n.closest('[data-link-kind="local-file"]')));
    if (isLocal) {
      await el.click();
      await expect(page.locator('[data-testid="chat-link-notice"]').first(), `非法链接「${label}」须展示安全拦截提示`).toBeVisible({ timeout: 5_000 });
    }
  }
  expect(illegalReadRequests, '非法盘符/ADS/越界冒号链接绝不得触发 /api/files/read').toBe(0);

  // 3) 反引号真实路径与四级短名消歧（r354 新契约：带目录反引号路径折叠显示短文件名+行号，完整路径存 title）
  for (const expectedClickable of ['TargetFile.ts:120', 'Dockerfile', 'shared.ts', 'onlyUniqueHelper.ts']) {
    const link = page.locator('.markdown-content [data-link-kind="local-file"], .markdown-content a, .markdown-content button')
      .filter({ hasText: expectedClickable }).first();
    await expect(link, `反引号真实路径/确定短名「${expectedClickable}」须自动转为可点击微标链接`).toBeVisible({ timeout: 10_000 });
  }
  const targetShortLink = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^TargetFile\.ts:120$/ }).first();
  const targetShortTitle = (await targetShortLink.getAttribute('title')) || '';
  expect(targetShortTitle, `折叠后的 TargetFile.ts:120 悬停 title 须包含完整路径 src/TargetFile.ts，实测 title="${targetShortTitle}"`).toContain('src/TargetFile.ts');
  // 本轮改过优先于读过：悬停 shared.ts 的 title 须指向 modE/shared.ts 而非 modR/shared.ts
  const sharedLink = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: 'shared.ts' }).first();
  const sharedTitle = (await sharedLink.getAttribute('title')) || '';
  expect(sharedTitle, `shared.ts 须优先消歧为本轮 Edit 过的 modE/shared.ts，实测 title="${sharedTitle}"`).toContain('modE/shared.ts');

  // 重名未涉及短名 index.ts 保持普通不可点行内代码
  await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^index\.ts$/ }), '重名短名 index.ts 不得误亮').toHaveCount(0);

  // 4) 防误判矩阵：全部纯数字/代码词/命令/参数/URL/版本号/围栏块内代码零误亮
  const neverClickable = ['0', '200', '403', 'console.log', 'res.json', 'process.env', 'array.map', './test.sh a.ts', '--watch', '@scope/pkg', 'v0.2.509', '127.0.0.1', './', '../'];
  for (const token of neverClickable) {
    const falselyLinked = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: new RegExp(`^\\s*${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) });
    await expect(falselyLinked, `易混词「${token}」绝不得被误判为可点击本地文件链接`).toHaveCount(0);
  }
  await expect(page.locator('.markdown-content pre [data-link-kind="local-file"]'), '围栏代码块内部路径不得被链接化').toHaveCount(0);

  // 5) 索引返回 truncated: true 时，未涉及的唯一短名 onlyUniqueHelper.ts 保守不亮（不猜错不闪烁）
  await page.route((u) => urlMatchesPath(u.toString(), '/api/files/search'), (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ files: ['src/TargetFile.ts', 'src/onlyUniqueHelper.ts'], truncated: true }),
  }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: '冒号行号测试' });
  await page.waitForTimeout(250);
  await expect(
    page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^onlyUniqueHelper\.ts$/ }),
    '索引 truncated=true 时严禁对本轮未涉及短名做工作区全局唯一推断',
  ).toHaveCount(0);
  // 但本轮涉及的 shared.ts 与显式路径 src/TargetFile.ts:120 仍可点击
  await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: 'shared.ts' }).first()).toBeVisible();
});

test('T21 [B46 / B47 / B48] 回复「重做」自动跳过打断标记定位真实提问、区分两类缺失提示与界面零 Emoji', async ({ page }) => {
  allowExpectedConsoleError(page, /404|SESSION_NOT_FOUND|trim/i);

  const realUserUuid = newUuid();
  const sessWithInterrupt = srv.seedSession(ws, {
    title: 'T21打断标记重做会话',
    turns: [
      {
        uUuid: realUserUuid,
        q: 'R352_REAL_USER_PROMPT_TO_REDO 请帮我总结方案',
        extraUserInterrupts: [
          { content: '[Request interrupted by user for tool use]', isMeta: false },
          { content: '<local-command-caveat>synthetic system note</local-command-caveat>', isMeta: true },
        ],
        a: 'R352_INTERRUPTED_REPLY_BODY 含打断标记后的 AI 回复。',
      },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sessWithInterrupt.title, { workspaceName: ws.name, waitText: 'R352_INTERRUPTED_REPLY_BODY' });

  // 1) 拦截 /api/sessions/:sid/trim 请求，先检验「重做」携带的锚点精确为 realUserUuid（已跳过打断标记与合成记录）
  let capturedTrimReq = null;
  const trimRoute = (u) => /\/api\/sessions\/[^/]+\/trim(?:\?|$)/.test(u.toString());
  await page.route(trimRoute, async (route) => {
    const req = route.request();
    capturedTrimReq = req.postDataJSON?.() || null;
    await route.continue();
  });

  // 精准定位主对话区 AI 回复气泡内的「重做」按钮（绝不误命中右侧文件编辑器工具条的「重做」）
  const findAssistantRedoBtn = async (replyMarker) => {
    const assistantBubble = page.locator('[data-cgui="message-assistant"]')
      .filter({ hasText: replyMarker })
      .last();
    let scope = assistantBubble;
    if ((await assistantBubble.count()) === 0) {
      scope = page.locator('main [data-message-id], main article, main')
        .filter({ hasText: replyMarker })
        .last();
    }
    await expect(scope, `主对话区须定位到包含「${replyMarker}」的 AI 回复气泡`).toBeVisible({ timeout: 10_000 });
    await scope.hover().catch(() => {});
    const btn = scope.locator('button[title*="重新生成"], button[aria-label*="重新生成"], button[title*="重做"], button[aria-label*="重做"]')
      .or(scope.locator('button').filter({ hasText: /^\s*(重做|重新生成)\s*$/ }))
      .first();
    await expect(btn, 'AI 回复气泡操作栏须存在「重做」按钮').toBeVisible({ timeout: 10_000 });
    return btn;
  };

  const redoBtn = await findAssistantRedoBtn('R352_INTERRUPTED_REPLY_BODY');
  await redoBtn.click();
  // 若有二次确认框则确认
  const redoConfirm = page.locator('[data-cgui-confirm="1"], [role="alertdialog"], [role="dialog"]').filter({ hasText: /重做|重新生成|回退/ }).first();
  if (await redoConfirm.isVisible({ timeout: 1500 }).catch(() => false)) {
    await redoConfirm.getByRole('button', { name: /确认|重做|重新生成|继续|只回退对话|回退/ }).first().click();
  }

  await expect.poll(() => Boolean(capturedTrimReq), { timeout: 10_000, message: '点击重做须触发 /trim 回退裁剪请求' }).toBe(true);
  const sentUuid = capturedTrimReq?.messageUuid || capturedTrimReq?.upToUuid || capturedTrimReq?.uuid || '';
  expect(sentUuid, `重做必须自动跳过打断标记精准定位真实用户消息 UUID(${realUserUuid})，实测 ${JSON.stringify(capturedTrimReq)}`).toBe(realUserUuid);

  // 2) 分别模拟两类 SESSION_NOT_FOUND 失败，验证精准展示不同中文排查原因且零 Emoji
  const testNotFoundCase = async (mockBody, expectedText, label) => {
    const s = srv.seedSession(ws, {
      title: `T21原因测试_${label}`,
      turns: [{ q: `提问_${label}`, a: `回复_${label}` }],
    });
    await page.unroute(trimRoute);
    await page.route(trimRoute, (route) => route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify(mockBody),
    }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openSessionByTitle(page, s.title, { workspaceName: ws.name, waitText: `回复_${label}` });
    const btn = await findAssistantRedoBtn(`回复_${label}`);
    await btn.click();
    const dlg = page.locator('[data-cgui-confirm="1"], [role="alertdialog"], [role="dialog"]').filter({ hasText: /重做|重新生成|回退/ }).first();
    if (await dlg.isVisible({ timeout: 1500 }).catch(() => false)) {
      await dlg.getByRole('button', { name: /确认|重做|重新生成|继续|只回退对话|回退/ }).first().click();
    }
    const toastOrBanner = page.getByText(expectedText, { exact: false }).first();
    await expect(toastOrBanner, `${label} 须精准展示「${expectedText}」`).toBeVisible({ timeout: 8_000 });
    const msgTxt = await toastOrBanner.innerText();
    expect(msgTxt, `${label} 错误提示不得包含 Emoji`).not.toMatch(EMOJI_RE);
  };

  await testNotFoundCase(
    { ok: false, code: 'SESSION_FILE_NOT_FOUND', reason: 'session_file_missing', error: 'session file not found' },
    '找不到该会话的记录文件',
    '文件缺失',
  );
  await testNotFoundCase(
    { ok: false, code: 'SESSION_NOT_FOUND', reason: 'message_not_found', error: 'message not found' },
    '会话记录里找不到这条消息',
    '消息缺失',
  );
});

test('T22 [B49 / B50 / B51] 内联媒体 SendUserFile、15 分钟 Read 新鲜窗、老图拦截、用户原图不回贴与子代理产出防噪音', async ({ page }) => {
  // 故意访问工作区外禁止直读图片（或临时路径不存在文件）以验证安全门禁与工具直出预览图回退，提前放行预期 403/404 日志
  allowExpectedConsoleError(page, /403|404|Forbidden|inline-media|MEDIA_FORBIDDEN/i);
  const mediaDir = path.join(ws.cwd, 'media-t22');
  fs.mkdirSync(mediaDir, { recursive: true });
  const deliverPng = path.join(mediaDir, 'delivered.png');
  const freshReadPng = path.join(mediaDir, 'fresh-bg-output.png');
  const oldRepoPng = path.join(mediaDir, 'ancient-logo.png');
  const subagentOutPng = path.join(mediaDir, 'subagent-result.png');
  const noiseLogPng = path.join(mediaDir, 'noise-log.png');
  const uploadsDir = path.join(srv.home, '.claude-gui', 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const userUploadedPng = path.join(uploadsDir, 'user-upload-orig.png');

  const pngBytes = makeSolidPng(44, 32, [0x25, 0x63, 0xeb, 255]);
  const pngB64 = pngBytes.toString('base64');
  for (const p of [deliverPng, freshReadPng, oldRepoPng, subagentOutPng, noiseLogPng, userUploadedPng]) {
    fs.writeFileSync(p, pngBytes);
  }
  // 把仓库老图 mtime 设为 3 天前（超出 15 分钟新鲜产物窗口）
  const threeDaysAgo = (Date.now() - 3 * 86_400_000) / 1000;
  fs.utimesSync(oldRepoPng, threeDaysAgo, threeDaysAgo);

  const sess = srv.seedSession(ws, {
    title: 'T22内联媒体新鲜窗与去重会话',
    ageMs: 30_000,
    turns: [
      {
        q: '第 1 轮：SendUserFile 显式投递交付图',
        tools: [
          { id: 'toolu_t22_send', name: 'SendUserFile', input: { file_path: deliverPng }, result: `Delivered ${deliverPng}` },
        ],
        a: 'T22_TURN1_FRESH_DELIVERED 已完成显式投递验收。',
      },
      {
        q: '第 2 轮：无交付图时，仅 Read 15 分钟新鲜产物图与白名单外工具直出预览图',
        tools: [
          { id: 'toolu_t22_read_fresh', name: 'Read', input: { file_path: freshReadPng }, result: `Read fresh image ${freshReadPng}` },
          {
            id: 'toolu_t22_read_ext',
            name: 'Read',
            input: { file_path: path.join(srv.home, 'private', 'outside-preview-only-r352.png') },
            result: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngB64 } }],
          },
        ],
        a: 'T22_TURN1B_FRESH_READ_ONLY 仅新鲜读文件图进入画廊。',
      },
      {
        q: '第 3 轮：仅 Read 仓库 3 天前老图，不应刷屏',
        tools: [
          { id: 'toolu_t22_old', name: 'Read', input: { file_path: oldRepoPng }, result: `Read old image ${oldRepoPng}` },
        ],
        a: 'T22_TURN2_OLD_FILTERED 已查看仓库老图。',
      },
      {
        q: [
          { type: 'text', text: '第 3 轮：看我刚上传的这张原图' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngB64 } },
        ],
        tools: [
          { id: 'toolu_t22_read_up', name: 'Read', input: { file_path: userUploadedPng }, result: `Read uploaded ${userUploadedPng}` },
        ],
        a: 'T22_TURN3_NO_ECHO_UPLOAD 已阅读你上传的原图。',
      },
      {
        q: '第 4 轮：子代理明确产出图 + 日志无关路径噪音 + 纯搜索忽略',
        tools: [
          {
            id: 'toolu_t22_sub',
            name: 'Agent',
            input: { description: '生成统计图', prompt: '画图' },
            result: `无关日志提及 ${noiseLogPng}，最终图片已保存至 ${subagentOutPng}`,
          },
          { id: 'toolu_t22_glob', name: 'Glob', input: { pattern: 'media-t22/*.png' }, result: `${noiseLogPng}\n${oldRepoPng}` },
        ],
        a: 'T22_TURN4_SUBAGENT_CLEAN 子代理产出完毕。',
      },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T22_TURN4_SUBAGENT_CLEAN' });

  // 按回合核验每一轮底部画廊数量（对齐 r361b 交付优先分层契约）：
  // 第 1 轮：1 张（SendUserFile）；第 2 轮（无交付图）：2 张（freshRead + 白名单外工具直出预览图，仅 1 个落盘打开按钮）
  const galleries = page.getByTestId('chat-inline-media-gallery');
  await expect(galleries.first(), '第 1 轮须展示内联媒体画廊').toBeVisible({ timeout: 12_000 });
  const turn1Cards = galleries.nth(0).getByTestId('inline-media-image');
  await expect(turn1Cards, '第 1 轮 SendUserFile 显式交付图须精准呈现 1 张').toHaveCount(1, { timeout: 12_000 });
  await waitImgDecoded(turn1Cards.first().locator('img').first(), 'T22第1轮交付图');

  const turn1bCards = galleries.nth(1).getByTestId('inline-media-image');
  await expect(turn1bCards, '第 2 轮无交付图时新鲜 Read 与外部预览回退须精准呈现 2 张').toHaveCount(2, { timeout: 12_000 });
  await waitImgDecoded(turn1bCards.nth(0).locator('img').first(), 'T22第2轮新鲜Read图1');
  await waitImgDecoded(turn1bCards.nth(1).locator('img').first(), 'T22第2轮外部预览图2');
  await expect(
    galleries.nth(1).locator('[data-testid="inline-media-open-file"]'),
    '白名单外直出预览图须隐藏无效的「打开本地文件」按钮（仅 1 个落盘图有此按钮）',
  ).toHaveCount(1);

  // 老图轮与用户上传原图轮：AI 底部画廊必须为 0，绝不刷屏或回贴用户原图
  const turnGalleryCounts = await page.evaluate(() => {
    const markers = ['T22_TURN1_FRESH_DELIVERED', 'T22_TURN1B_FRESH_READ_ONLY', 'T22_TURN2_OLD_FILTERED', 'T22_TURN3_NO_ECHO_UPLOAD', 'T22_TURN4_SUBAGENT_CLEAN'];
    return markers.map((mk) => {
      const leaf = [...document.querySelectorAll('*')].find((el) => el.childElementCount === 0 && (el.textContent || '').includes(mk));
      if (!leaf) return -1;
      let box = leaf.parentElement;
      while (box && box.parentElement && !markers.some((o) => o !== mk && (box.parentElement.textContent || '').includes(o))) {
        box = box.parentElement;
      }
      return box ? box.querySelectorAll('[data-testid="inline-media-image"]').length : 0;
    });
  });
  expect(turnGalleryCounts[0], '第 1 轮 SendUserFile 交付图数应为 1').toBe(1);
  expect(turnGalleryCounts[1], '第 2 轮无交付图时新鲜 Read 与回退预览图数应为 2').toBe(2);
  expect(turnGalleryCounts[2], '第 3 轮仅 Read 3 天前仓库老图须被 15 分钟窗口过滤，画廊为 0').toBe(0);
  expect(turnGalleryCounts[3], '第 4 轮用户上传原图严禁回贴至 AI 回复底部画廊，画廊为 0').toBe(0);
  expect(turnGalleryCounts[4], '第 5 轮子代理明确产出图正常呈现且日志无关路径与 Glob 零误捞，画廊应为 1').toBe(1);
});

test('T23 [B52 / B53] 同名覆写立显最新画面、工作区外安全兜底卡（本机只读 vs 公网脱敏）与灯箱 1:1/分辨率/复制/引用', async ({ page }) => {
  // 故意访问工作区外图片以验证本机与公网受限态的 403 安全门禁与兜底卡，触发前放行预期 403 资源控制台报错
  allowExpectedConsoleError(page, /403|Forbidden|LOCAL_ONLY|TUNNEL_SCOPE_RESTRICTED|MEDIA_FORBIDDEN|inline-media/i);
  // 1) 工作区内同名覆写图片（v1 红色 40×30 -> v2 绿色 96×64）
  const liveDir = path.join(ws.cwd, 'overwrite-t23');
  fs.mkdirSync(liveDir, { recursive: true });
  const livePng = path.join(liveDir, 'live-chart.png');
  const v1Buf = makeSolidPng(40, 30, [0xef, 0x44, 0x44, 255]);
  const v2Buf = makeSolidPng(96, 64, [0x10, 0xb9, 0x81, 255]);
  fs.writeFileSync(livePng, v1Buf);

  // 2) 工作区外明确生成图片（无工具直出预览图、非系统敏感目录）
  const outDir = path.join(srv.runDir, 'outside-t23-cards');
  fs.mkdirSync(outDir, { recursive: true });
  const outsidePng = path.join(outDir, 'exported-report.png');
  const outsideSvg = path.join(outDir, 'exported-diagram.svg');
  fs.writeFileSync(outsidePng, v2Buf);
  fs.writeFileSync(outsideSvg, makeSvg('OUTSIDE_SVG', '#7c3aed', 80, 50, { withScript: true }));

  const sess = srv.seedSession(ws, {
    title: 'T23覆写刷新兜底卡与灯箱会话',
    turns: [
      {
        q: '在工作区内生成 live-chart.png 并向工作区外写入 exported-report.png 与 exported-diagram.svg',
        tools: [
          { id: 'toolu_t23_in', name: 'Write', input: { file_path: livePng, content: '(png)' }, result: `Saved ${livePng}` },
          { id: 'toolu_t23_out1', name: 'SendUserFile', input: { file_path: outsidePng }, result: `Saved ${outsidePng}` },
          { id: 'toolu_t23_out2', name: 'Write', input: { file_path: outsideSvg, content: '<svg/>' }, result: `Saved ${outsideSvg}` },
        ],
        a: 'T23_MEDIA_CARDS_READY 已生成工作区内与工作区外产物。',
      },
    ],
  });

  // 覆写工作区内图片为 v2 并推进 mtime，验证同路径第二次写入后界面立显最新尺寸 96×64
  fs.writeFileSync(livePng, v2Buf);
  const nextSec = (Date.now() + 2000) / 1000;
  fs.utimesSync(livePng, nextSec, nextSec);

  const archivedSess = srv.seedSession(ws, {
    title: 'T23归档只读引用禁用会话',
    archived: true,
    turns: [
      {
        q: '归档会话带图',
        tools: [{ id: 'toolu_t23_arch', name: 'SendUserFile', input: { file_path: livePng }, result: `Saved ${livePng}` }],
        a: 'T23_ARCHIVED_MEDIA_READY',
      },
    ],
  });
  void archivedSess;

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T23_MEDIA_CARDS_READY' });

  // 验证工作区内图片立显最新 v2 尺寸（96×64）
  const gallery = page.getByTestId('chat-inline-media-gallery').first();
  await expect(gallery).toBeVisible({ timeout: 12_000 });
  const liveCard = gallery.getByTestId('inline-media-image').first();
  const liveImg = liveCard.locator('img').first();
  await waitImgDecoded(liveImg, 'T23 工作区内覆写图片');
  const dims = await liveImg.evaluate((el) => ({ w: el.naturalWidth, h: el.naturalHeight }));
  expect(dims, '同名覆写后必须立显最新 v2 尺寸 96×64 而非旧版 40×30').toEqual({ w: 96, h: 64 });

  // 对齐 r361b 本会话白名单单文件授权契约：纯本机模式下，本会话 SendUserFile/Write 产出的工作区外非敏感媒体直接 200 内联预览，不再展示旧灰卡兜底条
  const exportedCard = gallery.getByTestId('inline-media-image').filter({ hasText: 'exported-report.png' }).first();
  await expect(exportedCard, '纯本机模式下本会话 SendUserFile 产出的工作区外合法图片须直接内联预览').toBeVisible({ timeout: 10_000 });
  await waitImgDecoded(exportedCard.locator('img').first(), 'T23 本机本会话外部单文件图片');
  await expect(gallery, '纯本机模式本会话合法外部图直显后不得出现工作区外灰卡提示').not.toContainText(/工作区外媒体产物|不在预览白名单目录/);
  await expect(gallery.getByRole('button', { name: /加入白名单|扩大目录|允许此目录|默认应用打开|系统打开/ }), '绝不得出现扩大白名单或默认应用直接执行打开按钮').toHaveCount(0);

  // 点击工作区内图片打开灯箱 -> 验证原始分辨率显示（96 × 64）、1:1 / 自适应切换、复制图片与引用到输入框（不自动发送）
  let chatPosts = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && urlMatchesPath(req.url(), '/api/chat')) chatPosts += 1;
  });

  await liveImg.click();
  const lightbox = page.getByRole('dialog').last();
  await expect(lightbox, '点击内联图片须打开全屏灯箱查看器').toBeVisible({ timeout: 8_000 });
  await expect(lightbox, '灯箱须展示图片原始宽高像素 96 × 64').toContainText(/96\s*[×x]\s*64/);

  const oneToOneBtn = lightbox.getByRole('button', { name: /1:1|实际像素/ }).first();
  await expect(oneToOneBtn, '灯箱须提供「1:1」实际像素缩放按钮').toBeVisible({ timeout: 6_000 });
  await oneToOneBtn.click();
  await page.waitForTimeout(100);
  const fitBtn = lightbox.getByRole('button', { name: /自适应|适应/ }).first();
  if (await fitBtn.isVisible().catch(() => false)) await fitBtn.click();

  const copyImgBtn = lightbox.getByRole('button', { name: /复制图片|复制/ }).first();
  await expect(copyImgBtn, '灯箱须提供「复制图片」按钮').toBeVisible({ timeout: 6_000 });
  await copyImgBtn.click();

  const quoteBtn = lightbox.getByRole('button', { name: /引用到输入框|引用/ }).first();
  await expect(quoteBtn, '灯箱须提供「引用到输入框」按钮').toBeVisible({ timeout: 6_000 });
  await quoteBtn.click();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  expect(chatPosts, '点击「引用到输入框」绝不得自动发出消息').toBe(0);
  await expect(page.locator('[data-cgui="composer"]').first(), '引用后输入区须出现该图片文件引用芯片').toContainText(/live-chart\.png/);

  // 3) 公网受限态：工作区外安全兜底卡仅显示脱敏文件名（文本与 title 均零父目录绝对路径泄露）且禁用全部操作按钮
  const tun = await srv.startTunnelAndLogin('standard', 'r352-t23-remote', 'R352!T23Remote#2026', '203.0.113.73');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  try {
    await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T23_MEDIA_CARDS_READY' });
    const rGallery = page.getByTestId('chat-inline-media-gallery').first();
    await expect(rGallery).toBeVisible({ timeout: 12_000 });
    await expect(rGallery).toContainText('exported-report.png');

    // 检查文本与所有 title/aria-label 均不泄露父目录 outside-t23-cards 或 srv.runDir
    const leaked = await rGallery.evaluate((root, forbidden) => {
      const text = root.innerText || '';
      const attrs = [...root.querySelectorAll('[title], [aria-label]')].map((el) => `${el.getAttribute('title') || ''} ${el.getAttribute('aria-label') || ''}`).join(' ');
      return forbidden.filter((s) => s && (text.includes(s) || attrs.includes(s)));
    }, [srv.runDir, 'outside-t23-cards']);
    expect(leaked, `公网受限态兜底卡严禁泄露父目录路径，命中: ${JSON.stringify(leaked)}`).toEqual([]);

    for (const actRe of [/在文件夹中显示/, /复制路径/]) {
      const b = rGallery.getByRole('button', { name: actRe }).first();
      if (await b.count() > 0 && await b.isVisible().catch(() => false)) {
        expect(await b.isDisabled(), `公网受限态兜底卡按钮 ${actRe} 必须禁用`).toBe(true);
      }
    }
  } finally {
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T24 [B54 / B55 / B56] 后台任务自然完成/失败自动收口冻结计时、「终止」进程已结束同步终态隐藏按钮、接口真失败保留重试', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  allowExpectedConsoleError(page, /404|409|500|bgtask\/kill/i);

  const sess = srv.seedSession(ws, {
    title: 'T24后台任务终态收口会话',
    turns: [{ q: '初始化', a: 'T24_BG_INIT_READY' }],
  });

  // 脚本：启动 3 条后台任务：task_done 自然完成、task_fail 失败退出、task_ghost 假装运行中用于测试「终止」遇已退出同步终态与真失败重试
  // logFile 置于测试隔离的 os.tmpdir()（即隔离后端 TMPDIR = srv.runDir/tmp）下且符合 tasks/*.output 安全契约
  const uidNum = typeof process.getuid === 'function' ? process.getuid() : 0;
  const logFile = path.join(srv.runDir, 'tmp', `claude-${uidNum}`, ws.hash, sess.sid, 'tasks', 'bg_ghost_r352.output');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, 'R352_BG_GHOST_LOG_CONTENT\n');

  srv.writeScript('t24-bgtasks', [
    {
      systemEvent: {
        subtype: 'task_started',
        task_id: 'bg_done_r352',
        description: 'R352构建任务(将自然完成)',
        task_type: 'local_bash',
      },
    },
    {
      systemEvent: {
        subtype: 'task_started',
        task_id: 'bg_fail_r352',
        description: 'R352单测任务(将失败退出)',
        task_type: 'local_bash',
      },
    },
    {
      systemEvent: {
        subtype: 'task_started',
        task_id: 'bg_ghost_r352',
        description: 'R352已退出幽灵任务',
        task_type: 'local_bash',
        output_file: logFile,
      },
    },
    { sleep: 350 },
    {
      systemEvent: {
        subtype: 'task_notification',
        task_id: 'bg_done_r352',
        status: 'completed',
        summary: 'build ok',
      },
    },
    {
      systemEvent: {
        subtype: 'task_notification',
        task_id: 'bg_fail_r352',
        status: 'failed',
        summary: 'test failed',
      },
    },
    { touchFile: 't24-bg-ready.flag' },
    { waitFile: 't24-bg-release.flag', timeoutMs: 25_000 },
    { say: 'T24_BG_TURN_DONE' },
  ]);

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T24_BG_INIT_READY' });

  const input = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
  await input.fill('启动后台任务收口验证 R352_SCRIPT:t24-bgtasks');
  await input.press('Enter');

  expect(await waitFor(() => srv.hasCtl('t24-bg-ready.flag'), 15_000), '假 CLI 须推送后台任务事件').toBeTruthy();

  // 打开会话监控抽屉并展开「后台任务」
  await page.getByTestId('session-monitor-toggle').first().click();
  const drawer = page.getByTestId('session-monitor-drawer').first();
  await expect(drawer).toBeVisible({ timeout: 8_000 });
  const bgGroup = drawer.locator('[data-testid="session-monitor-group-bgtasks"]').first();
  if ((await bgGroup.getAttribute('aria-expanded')) !== 'true') await bgGroup.click();

  // 1) 自然完成任务收口为「已完成」且无「终止」按钮，失败任务收口为「已失败」且无「终止」按钮，耗时冻结不再跳秒
  // 优先按 [data-testid="monitor-bgtask-row"] 定位完整任务行；回退时匹配排除其他任务的整行容器（避免落入仅含左侧文本的子 div）
  await expect(drawer.getByText('R352构建任务(将自然完成)').first(), '后台任务区须渲染任务条目').toBeVisible({ timeout: 10_000 });
  const hasBgTaskTestId = (await drawer.locator('[data-testid="monitor-bgtask-row"]').count()) > 0;
  const bgTaskRow = (title, otherRe) => {
    if (hasBgTaskTestId) {
      return drawer.locator('[data-testid="monitor-bgtask-row"]').filter({ hasText: title }).first();
    }
    return drawer.locator('li, div')
      .filter({ hasText: title })
      .filter({ hasNotText: otherRe })
      .filter({ hasText: /已完成|已失败|已停|已结束|后台|运行|空闲|终止|日志/ })
      .first();
  };

  const doneRow = bgTaskRow('R352构建任务(将自然完成)', /R352单测任务|R352已退出幽灵任务/);
  const failRow = bgTaskRow('R352单测任务(将失败退出)', /R352构建任务|R352已退出幽灵任务/);
  await expect(doneRow, '已完成后台任务须收敛至「已完成」标签').toContainText(/已完成/, { timeout: 10_000 });
  await expect(doneRow.locator('button, [role="button"]').filter({ hasText: /终止/ }), '已完成后台任务红色「终止」按钮须自动消失').toHaveCount(0);
  await expect(failRow, '失败后台任务须收敛至「已失败」标签').toContainText(/已失败/, { timeout: 10_000 });
  await expect(failRow.locator('button, [role="button"]').filter({ hasText: /终止/ }), '失败后台任务红色「终止」按钮须自动消失').toHaveCount(0);

  const doneTextT0 = await doneRow.innerText();
  await page.waitForTimeout(1300);
  const doneTextT1 = await doneRow.innerText();
  expect(doneTextT1, '终态后台任务耗时计数须严格冻结不再跳秒').toBe(doneTextT0);

  // 2) 对仍在列的幽灵任务先模拟 POST /api/bgtask/kill 真失败（500）-> 清晰重试提示，不误标已停，按钮恢复可用
  const ghostRow = bgTaskRow('R352已退出幽灵任务', /R352构建任务|R352单测任务/);
  const ghostStopBtn = ghostRow.locator('button, [role="button"]').filter({ hasText: /终止/ }).first();
  await expect(ghostStopBtn, '运行态后台任务须提供「终止」按钮').toBeVisible({ timeout: 8_000 });

  const killRoute = (u) => urlMatchesPath(u.toString(), '/api/bgtask/kill');
  await page.route(killRoute, (route) => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ ok: false, error: '网络连接中断，请重试' }),
  }));
  await ghostStopBtn.click();
  await expect(page.getByText(/失败|重试|中断/).first(), '终止接口真失败须提示重试').toBeVisible({ timeout: 8_000 });
  await expect(ghostStopBtn, '终止接口真失败不得误标已停，按钮须恢复可重试').toBeVisible();
  await expect(ghostStopBtn).toBeEnabled();

  // 3) 切换模拟进程已结束（POST /api/bgtask/kill 返回 { ok: true, located: false }）-> 立即同步收口至「已停」、隐藏终止按钮并温和提示「进程已结束，已同步状态」
  await page.unroute(killRoute);
  await page.route(killRoute, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, located: false, killed: [], via: 'process' }),
  }));
  await ghostStopBtn.click();
  await expect(ghostRow, '遇进程已结束须立即同步收敛至「已停」终态').toContainText(/已停|已结束/, { timeout: 8_000 });
  await expect(ghostRow.locator('button, [role="button"]').filter({ hasText: /终止/ }), '同步终态后红色「终止」按钮须立即消失').toHaveCount(0, { timeout: 8_000 });
  await expect(page.getByText(/进程已结束|已同步状态/).first(), '须给出温和的「进程已结束，已同步状态」提示').toBeVisible({ timeout: 8_000 });

  srv.touchCtl('t24-bg-release.flag');
  await expect(page.getByText('T24_BG_TURN_DONE').first()).toBeVisible({ timeout: 15_000 });
});
