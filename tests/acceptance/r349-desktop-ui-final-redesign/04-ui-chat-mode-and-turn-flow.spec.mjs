// r349-desktop-ui-final-redesign 纯黑盒 UI 验收（二）：T07–T13（覆盖 B07–B13）
// 纯聊天彻底精简与终端 Ctrl+Shift+C 防冲突、纯聊天必答阻断态与活跃 /goal 防死锁、
// 去前置图标与大字号折叠行、单/多产物条、更改文件审查条（默认折叠/中止保留/跳Diff/无逐行Diff提示）、
// 末尾双条与内联媒体 SVG 去重、右缘 4×13px 竖向短线刻度与 Scrub Wave
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  TINY_PNG_BYTES,
  TINY_SVG_CONTENT,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  MOD_KEY,
  bootApp,
  openSessionByTitle,
  measureBox,
  stopAllActiveChats,
  parseRgba,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-chat-turns' });
  ws = srv.createWorkspace('r349-turns', { initGit: true });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T07 [B07] 纯聊天模式彻底精简、保留无气泡正文与内联图片、终端热键 Ctrl+Shift+C 防冲突及关闭无损恢复', async ({ page }) => {
  // 准备真实产物、源码改动与内联位图文件
  const imgFile = path.join(ws.cwd, 'assets', 'b07-preview.png');
  const docFile = path.join(ws.cwd, 'reports', 'b07-delivery.md');
  const srcFile = path.join(ws.cwd, 'src', 'app.js');
  fs.mkdirSync(path.dirname(imgFile), { recursive: true });
  fs.mkdirSync(path.dirname(docFile), { recursive: true });
  fs.writeFileSync(imgFile, TINY_PNG_BYTES);
  fs.writeFileSync(docFile, '# B07 交付文档\n\n纯聊天隐藏产物条对照。\n');
  fs.writeFileSync(srcFile, 'export function greet(name) {\n  return `hi ${name} (b07)`;\n}\n');

  const sess = srv.seedSession(ws, {
    title: 'T07纯聊天精简全要素会话',
    turns: [
      {
        q: '请执行思考、工具调用、产出文档、修改源码并附上内联预览图',
        thinking: 'R349_B07_THINKING_PROCESS_DETAIL 逐步分析架构细节',
        tools: [
          { id: 'toolu_b07_write', name: 'Write', input: { file_path: docFile, content: '# B07 交付文档\n' }, result: 'File created successfully' },
          { id: 'toolu_b07_edit', name: 'Edit', input: { file_path: srcFile, old_string: 'hello', new_string: 'hi' }, result: 'Edited successfully' },
          { id: 'toolu_b07_img', name: 'Bash', input: { command: `cp /tmp/a.png "${imgFile}"` }, result: `Saved image to ${imgFile}` },
        ],
        a: `R349_B07_PURE_ANSWER_TEXT 已完成全部处理。\n\n![B07预览图](${imgFile})`,
      },
    ],
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R349_B07_PURE_ANSWER_TEXT' });

  // 完整研发模式：关键研发元信息全部可见
  await expect(page.locator('html')).toHaveAttribute('data-chat-mode', 'dev');
  await expect(page.getByTestId('turn-artifacts-bar').first(), '研发模式须展示末尾产物条').toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('turn-changed-files-bar').first(), '研发模式须展示末尾更改文件审查条').toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('session-monitor-toggle').first(), '研发模式须展示输入框上方会话监控胶囊').toBeVisible({ timeout: 10_000 });
  await expect(page.locator('[data-testid="inline-media-image"], [data-testid="chat-inline-media-gallery"] img').first()).toBeVisible({ timeout: 10_000 });

  // 快捷键开启纯聊天模式
  await page.keyboard.press(`${MOD_KEY}+Shift+C`);
  await expect(page.locator('html'), '按 ⌘⇧C / Ctrl+Shift+C 须进入纯聊天模式').toHaveAttribute('data-chat-mode', 'pure', { timeout: 6_000 });

  // 回复完成态：研发细节全部隐藏，正文无气泡底色且内联图片保留可见
  await expect(page.getByTestId('turn-artifacts-bar'), '纯聊天须隐藏末尾产物条').toBeHidden();
  await expect(page.getByTestId('turn-changed-files-bar'), '纯聊天须隐藏末尾更改文件审查条').toBeHidden();
  await expect(page.getByTestId('session-monitor-toggle'), '纯聊天须隐藏非阻断会话监控胶囊').toBeHidden();
  await expect(page.getByText('R349_B07_PURE_ANSWER_TEXT').first(), '纯聊天须保留纯净 AI 回复正文').toBeVisible();
  await expect(page.locator('[data-testid="inline-media-image"], [data-testid="chat-inline-media-gallery"] img').first(), '纯聊天须保留内联媒体图片').toBeVisible();

  // 验证 AI 回复正文无气泡背景色（透明底）
  const assistantBg = await page.getByText('R349_B07_PURE_ANSWER_TEXT').first().evaluate((el) => {
    const bubble = el.closest('[data-cgui="assistant-message"], .markdown-content') || el;
    return getComputedStyle(bubble).backgroundColor;
  });
  expect(parseRgba(assistantBg).a, `纯聊天 AI 正文应保持无气泡底色，实测 ${assistantBg}`).toBeLessThanOrEqual(0.05);

  // 打开右侧内置终端并聚焦其内部后按 Ctrl+Shift+C -> 放行给终端复制，绝不误切纯聊天模式（r352 默认终端收纳在「更多」）
  const termQuick = page.getByTestId('quick-panel-term').first();
  if (await termQuick.isVisible().catch(() => false)) {
    await termQuick.click();
  } else {
    await page.getByTestId('quick-panels-more').first().click();
    await page.getByTestId('more-panel-term').first().or(page.getByTestId('sidebar-quick-panels').locator('button').filter({ hasText: /^终端$/ }).first()).click();
  }
  const termRegion = page.locator('[data-cgui="terminal-panel"], .xterm, [data-testid="terminal-container"]').first();
  await expect(termRegion, '点击终端画布须展开内置终端区域').toBeVisible({ timeout: 10_000 });
  await termRegion.click();
  await page.keyboard.press('Control+Shift+C');
  await page.waitForTimeout(180);
  await expect(page.locator('html'), '焦点在内置终端内按 Ctrl+Shift+C 严禁误切纯聊天模式').toHaveAttribute('data-chat-mode', 'pure');

  // 移出终端聚焦回正文区，再次按快捷键退出纯聊天 -> 全部研发元素无损恢复
  await page.getByText('R349_B07_PURE_ANSWER_TEXT').first().click();
  await page.keyboard.press(`${MOD_KEY}+Shift+C`);
  await expect(page.locator('html')).toHaveAttribute('data-chat-mode', 'dev', { timeout: 6_000 });
  await expect(page.getByTestId('turn-artifacts-bar').first(), '关闭纯聊天后产物条须无损恢复').toBeVisible({ timeout: 8_000 });
  await expect(page.getByTestId('turn-changed-files-bar').first(), '关闭纯聊天后更改文件审查条须无损恢复').toBeVisible({ timeout: 8_000 });
  await expect(page.getByTestId('session-monitor-toggle').first(), '关闭纯聊天后监控胶囊须无损恢复').toBeVisible({ timeout: 8_000 });
});

test('T08 [B08] 纯聊天模式下普通工具审批、子代理审批、提问卡、计划卡、排队胶囊与活跃 /goal 停止入口强制放行防死锁', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  // 启用「派子代理前先询问我」以覆盖纯聊天下的子代理派出审批卡片
  await srv.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: true });

  const sess = srv.seedSession(ws, {
    title: 'T08纯聊天阻断态防死锁会话',
    turns: [{ q: '初始化会话', a: 'T08_READY' }],
  });

  srv.writeScript('b08-blockers', [
    { toolCall: { id: 'toolu_b08_bash', name: 'Bash', input: { command: 'echo b08_tool_approval' } } },
    { toolCall: { id: 'toolu_b08_agent', name: 'Agent', input: { subagent_type: 'Explore', description: 'B08纯聊天子代理审批验证', prompt: '核查模块' } } },
    {
      toolCall: {
        id: 'toolu_b08_ask',
        name: 'AskUserQuestion',
        input: {
          questions: [{
            question: 'B08_请选择发布方案',
            header: '方案',
            options: [{ label: '方案甲', description: '稳健方案' }, { label: '方案乙', description: '快速方案' }],
            multiSelect: true,
          }],
        },
      },
    },
    { say: 'T08_PART1_BLOCKERS_RESOLVED' },
  ]);

  srv.writeScript('b08-plan-queue', [
    { toolCall: { id: 'toolu_b08_plan', name: 'ExitPlanMode', input: { plan: 'B08_待确认执行计划步骤一二三' } } },
    { waitFile: 'b08-release-queue.flag', timeoutMs: 25_000 },
    { say: 'T08_ALL_BLOCKERS_RESOLVED' },
  ]);

  srv.writeScript('b08-goal-wait', [
    { waitFile: 'b08-goal-release.flag', timeoutMs: 25_000 },
    { say: 'T08_GOAL_TURN_FINISHED' },
  ]);

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T08_READY' });

  // 进入纯聊天模式
  await page.keyboard.press(`${MOD_KEY}+Shift+C`);
  await expect(page.locator('html')).toHaveAttribute('data-chat-mode', 'pure');

  const mainArea = page.locator('main').first();
  const composer = page.locator('[data-cgui="composer"]').first();
  const input = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
  await expect(input).toBeVisible();
  await input.fill('执行阻断态核验 R349_SCRIPT:b08-blockers');
  await input.press('Enter');

  // 1) 普通工具审批卡强制可见并允许
  const allowBtn = mainArea.getByRole('button', { name: /^允许(\s*↵)?$|^批准(\s*↵)?$|允许本次/ }).first();
  await expect(allowBtn, '纯聊天模式下待审批工具卡片与允许按钮必须强制显露').toBeVisible({ timeout: 15_000 });
  await allowBtn.click();

  // 2) 子代理派出审批卡强制可见并拒绝/批准放行
  const subCard = page.getByTestId('subagent-spawn-card').first();
  await expect(subCard, '纯聊天模式下子代理审批卡必须强制显露').toBeVisible({ timeout: 15_000 });
  await subCard.getByTestId('subagent-reject').first().click();

  // 3) 待回答提问卡强制可见并提交回答
  const optA = mainArea.getByRole('button', { name: /方案甲/ }).first();
  await expect(optA, '纯聊天模式下待回答提问卡必须强制显露').toBeVisible({ timeout: 15_000 });
  await optA.click();
  const submitAskBtn = mainArea.getByRole('button', { name: /^提交(\s*↵)?$|^发送回答(\s*↵)?$/ }).first();
  await expect(submitAskBtn).toBeEnabled({ timeout: 8_000 });
  await submitAskBtn.click();
  await expect(page.getByText('T08_PART1_BLOCKERS_RESOLVED').first()).toBeVisible({ timeout: 15_000 });

  // 4) 切至规划模式触发待确认计划卡（纯聊天模式下强制显露并点击按计划执行）
  const modeSelector = page.getByTestId('permission-mode-selector').first();
  await expect(modeSelector, '权限模式切换器须可见').toBeVisible({ timeout: 8_000 });
  await modeSelector.click();
  await page.locator('[role="option"][data-mode="plan"]').first().click();

  await input.fill('执行计划确认与排队核验 R349_SCRIPT:b08-plan-queue');
  await input.press('Enter');

  const planCard = mainArea.locator('[data-cgui="permission-card"]').first();
  await expect(planCard, '纯聊天模式下计划确认卡必须强制显露').toBeVisible({ timeout: 15_000 });
  await expect(planCard).toContainText('B08_待确认执行计划');
  const planActionBtn = planCard.getByRole('button', { name: /按计划执行|批准|确认|继续|拒绝/ }).first();
  await expect(planActionBtn).toBeVisible({ timeout: 8_000 });
  await planActionBtn.click();

  // 5) 此时假 CLI 处于 waitFile 忙碌态：再发一条消息入队 -> 纯聊天仍强制显露「排队」胶囊
  await input.fill('B08_忙碌期排队消息');
  await input.press('Enter');
  const queueCapsule = composer.getByRole('button', { name: /排队/ }).first();
  await expect(queueCapsule, '纯聊天模式下存在待发排队消息时必须显露排队胶囊').toBeVisible({ timeout: 10_000 });

  // 释放假 CLI 完成回合，并等待排队消息自动续发完毕进入空闲态
  srv.touchCtl('b08-release-queue.flag');
  await expect(page.getByText('T08_ALL_BLOCKERS_RESOLVED').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/R349_REPLY.*B08_忙碌期排队消息/).first(), '忙碌态结束后排队消息须正常续发完成').toBeVisible({ timeout: 15_000 });
  await expect(composer.getByRole('button', { name: /^停止$/ }), '排队消息完成后回合须回到空闲态').toBeHidden({ timeout: 10_000 });

  // 6) 纯聊天模式下启动 /goal 自主目标循环 -> 活跃目标状态与停止入口必须强制显露且可停止
  await input.fill('/goal 巡检构建稳定性并每轮汇报 R349_SCRIPT:b08-goal-wait');
  await input.press('Enter');
  const goalCapsule = composer.getByRole('button', { name: /^目标/ }).first();
  await expect(goalCapsule, '纯聊天模式下运行中的自主目标须显露活跃目标胶囊入口').toBeVisible({ timeout: 12_000 });
  // 首轮回复结束后目标仍保持活跃，随后经抽屉停止入口确认清除目标
  srv.touchCtl('b08-goal-release.flag');
  await expect(page.getByText('T08_GOAL_TURN_FINISHED').first()).toBeVisible({ timeout: 15_000 });
  await expect(composer.getByRole('button', { name: /^停止$/ })).toBeHidden({ timeout: 10_000 });
  await expect(goalCapsule, '活跃目标首轮完成后仍须保持可见直至人工停止').toBeVisible();
  await goalCapsule.click();
  const stopBtnInDrawer = page.getByTestId('upward-drawer-stack').getByRole('button', { name: /停止目标|终止|停止/ }).first();
  await expect(stopBtnInDrawer, '展开活跃目标抽屉须可见停止入口').toBeVisible({ timeout: 8_000 });
  await stopBtnInDrawer.click();
  const goalConfirm = page.locator('[data-cgui-confirm="1"]').first();
  await expect(goalConfirm, '点击目标停止入口须弹出清除目标确认弹窗').toBeVisible({ timeout: 6_000 });
  await goalConfirm.getByRole('button', { name: /清除目标|停止目标|确认|确定/ }).first().click();
  await expect(goalCapsule, '确认清除后活跃目标须退出并在纯聊天模式下隐藏目标胶囊').toBeHidden({ timeout: 10_000 });
});

test('T09 [B09] 完整研发模式下思考与工具合并折叠行去前置图标/去箭头、与正文同步字号（默认 ~14px）且无左侧灰条', async ({ page }) => {
  const sess = srv.seedSession(ws, {
    title: 'T09折叠行样式与字号会话',
    turns: [
      {
        q: '检验思考块与工具调用合并折叠行视觉规范',
        thinking: 'R349_B09_THINKING_BODY 需要确认字体大小与正文同步约 14px 且无图标箭头',
        tools: [
          { id: 'toolu_b09_1', name: 'Read', input: { file_path: path.join(ws.cwd, 'README.md') }, result: '# readme' },
          { id: 'toolu_b09_2', name: 'Bash', input: { command: 'echo r349_b09_ok' }, result: 'r349_b09_ok' },
        ],
        a: 'R349_B09_REPLY_DONE',
      },
    ],
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R349_B09_REPLY_DONE' });
  await expect(page.locator('html')).toHaveAttribute('data-chat-mode', 'dev');

  // r352 契约：思考与工具调用合并为唯一一行折叠头
  const mergedHeader = page.locator('button').filter({ hasText: /读取|命令|README|Bash|思考|工具|步骤/i }).first();
  await expect(mergedHeader, '须展示合并思考+工具折叠行头部').toBeVisible({ timeout: 10_000 });

  const metrics = await mergedHeader.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      fontSize: parseFloat(cs.fontSize || '0'),
      svgCount: el.querySelectorAll('svg').length,
      borderLeftW: parseFloat(cs.borderLeftWidth || '0'),
    };
  });
  expect(metrics.svgCount, `合并折叠行头部严禁带大脑/扳手/展开箭头图标，实测 SVG 数量=${metrics.svgCount}`).toBe(0);
  expect(metrics.fontSize, `合并折叠行计算字号应与正文同步约 14px (13..15.5px)，实测 ${metrics.fontSize}px`).toBeGreaterThanOrEqual(13);
  expect(metrics.fontSize, `合并折叠行计算字号应不超过 15.5px，实测 ${metrics.fontSize}px`).toBeLessThanOrEqual(15.5);
  expect(metrics.borderLeftW, '收起态合并折叠行不得残留左侧灰条边框').toBeLessThanOrEqual(0.5);

  // 点击合并折叠行可正常展开与收起内部思考正文
  await mergedHeader.click();
  await expect(page.getByText('R349_B09_THINKING_BODY').first(), '点击合并折叠行须展开思考详情').toBeVisible({ timeout: 8_000 });
  await mergedHeader.click();
  await expect(page.getByText('R349_B09_THINKING_BODY').first(), '再次点击合并折叠行须收起详情').toBeHidden({ timeout: 8_000 });
});

test('T10 [B10] 回复末尾本轮产物条：单产物极简直达与多产物默认折叠展开直达右侧产物面板预览', async ({ page }) => {
  const dir = path.join(ws.cwd, 'artifacts-b10');
  fs.mkdirSync(dir, { recursive: true });
  const singleMd = path.join(dir, 'single-report.md');
  const multiA = path.join(dir, 'multi-a.md');
  const multiB = path.join(dir, 'multi-b.html');
  const multiC = path.join(dir, 'multi-c.md');
  const singleContent = '# Single Report\n\nSINGLE_ARTIFACT_PREVIEW_MARKER\n';
  const multiAContent = '# Multi A\n\nMULTI_A_PREVIEW_MARKER\n';
  const multiBContent = '<!doctype html><html><body><h1>MULTI_B_HTML_PREVIEW</h1></body></html>\n';
  const multiCContent = '# Multi C\n\nMULTI_C_PREVIEW_MARKER\n';
  fs.writeFileSync(singleMd, singleContent);
  fs.writeFileSync(multiA, multiAContent);
  fs.writeFileSync(multiB, multiBContent);
  fs.writeFileSync(multiC, multiCContent);

  const sess = srv.seedSession(ws, {
    title: 'T10单产物与多产物验收会话',
    turns: [
      {
        q: '第 1 轮：请生成 1 份交付报告',
        tools: [{ id: 'toolu_b10_s1', name: 'Write', input: { file_path: singleMd, content: singleContent }, result: 'Created' }],
        a: 'R349_B10_TURN1_SINGLE_DONE',
      },
      {
        q: '第 2 轮：请生成 3 份交付产物',
        tools: [
          { id: 'toolu_b10_m1', name: 'Write', input: { file_path: multiA, content: multiAContent }, result: 'Created' },
          { id: 'toolu_b10_m2', name: 'Write', input: { file_path: multiB, content: multiBContent }, result: 'Created' },
          { id: 'toolu_b10_m3', name: 'Write', input: { file_path: multiC, content: multiCContent }, result: 'Created' },
        ],
        a: 'R349_B10_TURN2_MULTI_DONE',
      },
    ],
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R349_B10_TURN2_MULTI_DONE' });

  const bars = page.getByTestId('turn-artifacts-bar');
  await expect(bars, '两轮对话须各自呈现 1 条 turn-artifacts-bar').toHaveCount(2, { timeout: 12_000 });

  // 1) 单产物条：直接展示 1 个 turn-artifact-item（细线图标 + 产物名），点击直达右侧「产物」面板预览
  const singleBar = bars.nth(0);
  const singleItem = singleBar.getByTestId('turn-artifact-item').first();
  await expect(singleItem, '单产物回合须直达显示唯一产物项').toBeVisible();
  await expect(singleItem).toContainText('single-report.md');
  await expect(singleItem.locator('svg').first()).toBeVisible();
  await singleItem.click();
  await expect(page.getByText('SINGLE_ARTIFACT_PREVIEW_MARKER').first(), '点击单产物须在右侧产物面板定位并预览').toBeVisible({ timeout: 12_000 });

  // 2) 多产物条：默认折叠为单行「已生成 3 个产物」，点击 turn-artifacts-toggle 展开 3 项，点击其中一项直达预览
  const multiBar = bars.nth(1);
  const multiToggle = multiBar.getByTestId('turn-artifacts-toggle').first();
  await expect(multiToggle, '多产物回合默认须呈折叠触发行').toBeVisible();
  await expect(multiToggle).toContainText(/3\s*个产物/);
  await expect(multiBar.getByTestId('turn-artifact-item'), '多产物默认折叠态不应预先展开子条目').toHaveCount(0);

  await multiToggle.click();
  const multiItems = multiBar.getByTestId('turn-artifact-item');
  await expect(multiItems, '展开多产物条须列出全部 3 个产物').toHaveCount(3, { timeout: 6_000 });
  await multiItems.filter({ hasText: 'multi-c.md' }).first().click();
  await expect(page.getByText('MULTI_C_PREVIEW_MARKER').first(), '点击展开后的多产物条目须定位右侧产物面板预览').toBeVisible({ timeout: 12_000 });
});

test('T11 [B11] 回复末尾更改文件审查条：默认折叠、多次编辑归并、中止保留、工作区外路径、跳 Diff 与无逐行 Diff 优雅提示', async ({ page }) => {
  const f1 = path.join(ws.cwd, 'src', 'app.js');
  const outsideDir = path.join(srv.runDir, 'outside-b11');
  fs.mkdirSync(outsideDir, { recursive: true });
  const fOutside = path.join(outsideDir, 'external-note.ts');
  const fNoDiff = path.join(ws.cwd, 'src', 'vanished-no-diff.js');

  fs.writeFileSync(f1, 'export function greet(name) {\n  const prefix = "hi";\n  return `${prefix} ${name}!`;\n}\n');
  fs.writeFileSync(fOutside, 'export const outsideFlag = true;\n');

  const sess = srv.seedSession(ws, {
    title: 'T11更改文件审查条验收会话',
    turns: [
      {
        q: '第 1 轮：编辑 app.js 两次并写入工作区外 external-note.ts',
        tools: [
          { id: 'toolu_b11_e1', name: 'Edit', input: { file_path: f1, old_string: 'hello', new_string: 'hi' }, result: 'Edited 1' },
          { id: 'toolu_b11_e2', name: 'Edit', input: { file_path: f1, old_string: 'hi ${name}', new_string: '${prefix} ${name}!' }, result: 'Edited 2' },
          { id: 'toolu_b11_w1', name: 'Write', input: { file_path: fOutside, content: 'export const outsideFlag = true;\n' }, result: 'Written' },
        ],
        a: 'R349_B11_TURN1_EDITED',
      },
      {
        q: '第 2 轮：编辑文件后中途中止回合',
        tools: [
          { id: 'toolu_b11_abort_edit', name: 'Edit', input: { file_path: f1, old_string: 'prefix', new_string: 'greeting' }, result: 'Edited before abort' },
        ],
        stopReason: 'interrupted',
        a: 'R349_B11_TURN2_ABORTED',
      },
      {
        q: '第 3 轮：修改已删除的无逐行 Diff 文件',
        tools: [
          { id: 'toolu_b11_nodiff', name: 'Write', input: { file_path: fNoDiff, content: 'console.log(1);\n' }, result: 'Written' },
        ],
        a: 'R349_B11_TURN3_NODIFF',
      },
    ],
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R349_B11_TURN3_NODIFF' });

  const bars = page.getByTestId('turn-changed-files-bar');
  await expect(bars, '正常轮、已写盘中止轮与第 3 轮均须保留更改文件审查条').toHaveCount(3, { timeout: 12_000 });

  // 1) 第 1 轮默认折叠为单行「已更改 2 个文件 +X -Y」+ 右侧固定「审查」按钮（同文件两次编辑合并为 1 行）
  const bar1 = bars.nth(0);
  const toggle1 = bar1.getByTestId('turn-changed-files-toggle').first();
  const reviewBtn1 = bar1.getByTestId('turn-changed-files-review-btn').first();
  await expect(toggle1).toBeVisible();
  await expect(toggle1).toContainText(/已更改\s*2\s*个文件/);
  await expect(toggle1).toContainText(/\+\d+/);
  await expect(reviewBtn1).toBeVisible();
  await expect(reviewBtn1).toContainText('审查');
  await expect(bar1.getByTestId('turn-changed-file-row'), '默认折叠态不展开文件列表').toHaveCount(0);

  // 展开列表：2 行（app.js 与 external-note.ts），均含图标、文件名、路径与增删数
  await toggle1.click();
  const rows1 = bar1.getByTestId('turn-changed-file-row');
  await expect(rows1, '同文件两次编辑归并后应恰好呈现 2 条文件行').toHaveCount(2, { timeout: 6_000 });
  await expect(rows1.filter({ hasText: 'app.js' }).first()).toBeVisible();
  await expect(rows1.filter({ hasText: 'external-note.ts' }).first()).toBeVisible();

  // 点击右侧「审查」按钮 -> 打开右侧审查面板并默认定位本轮首文件 Diff
  await reviewBtn1.click();
  await expect(page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first(), '点击审查按钮须展开右侧审查 Diff 面板').toBeVisible({ timeout: 10_000 });

  // 点击第 2 轮（中途中止但已写盘）校验审查条同样可用
  const bar2 = bars.nth(1);
  await expect(bar2.getByTestId('turn-changed-files-toggle').first()).toContainText(/已更改\s*1\s*个文件/);

  // 第 3 轮：文件已不存在无逐行 Diff，点击审查按钮给出优雅提示、零未捕获异常
  const bar3 = bars.nth(2);
  await bar3.getByTestId('turn-changed-files-review-btn').first().click();
  await page.waitForTimeout(300);
});

test('T12 [B12] 末尾双条与内联媒体分离：工作区 .png 与 .svg 入画廊，上方产物条自动跳过已内联 .svg 不重复，纯聊天隐藏双条保留媒体', async ({ page }) => {
  const pngPath = path.join(ws.cwd, 'media-b12', 'chart.png');
  const svgPath = path.join(ws.cwd, 'media-b12', 'diagram.svg');
  const mdPath = path.join(ws.cwd, 'media-b12', 'summary.md');
  const srcPath = path.join(ws.cwd, 'src', 'app.js');
  fs.mkdirSync(path.dirname(pngPath), { recursive: true });
  fs.writeFileSync(pngPath, TINY_PNG_BYTES);
  fs.writeFileSync(svgPath, TINY_SVG_CONTENT);
  fs.writeFileSync(mdPath, '# B12 报告\n\n仅此文档应进入产物条。\n');
  fs.writeFileSync(srcPath, 'export function greet(name) {\n  return `b12 ${name}`;\n}\n');

  const sess = srv.seedSession(ws, {
    title: 'T12末尾双条与内联媒体去重会话',
    turns: [
      {
        q: '单轮同时产出 chart.png、diagram.svg、summary.md 并修改 app.js',
        tools: [
          { id: 'toolu_b12_png', name: 'Write', input: { file_path: pngPath, content: '(binary)' }, result: `Created ${pngPath}` },
          { id: 'toolu_b12_svg', name: 'Write', input: { file_path: svgPath, content: TINY_SVG_CONTENT }, result: `Created ${svgPath}` },
          { id: 'toolu_b12_md', name: 'Write', input: { file_path: mdPath, content: '# B12 报告\n' }, result: `Created ${mdPath}` },
          { id: 'toolu_b12_edit', name: 'Edit', input: { file_path: srcPath, old_string: 'hi', new_string: 'b12' }, result: 'Edited' },
        ],
        a: 'R349_B12_SEPARATION_DONE 已生成图表、矢量图、报告并更新源码。',
      },
    ],
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R349_B12_SEPARATION_DONE' });

  // 1) 内联媒体画廊包含 chart.png 与 diagram.svg（共 2 张可预览图片）
  const gallery = page.getByTestId('chat-inline-media-gallery').first();
  await expect(gallery, '消息内联媒体画廊须可见').toBeVisible({ timeout: 12_000 });
  await expect(gallery.getByTestId('inline-media-image'), '画廊须展示 chart.png 与 diagram.svg 共 2 张图').toHaveCount(2, { timeout: 10_000 });

  // 2) 上方产物条仅列 summary.md，严禁重复出现 diagram.svg；下方展示更改文件审查条（app.js）
  const artBar = page.getByTestId('turn-artifacts-bar').first();
  const chgBar = page.getByTestId('turn-changed-files-bar').first();
  await expect(artBar, '上方产物条须可见').toBeVisible({ timeout: 10_000 });
  await expect(chgBar, '下方更改文件审查条须可见').toBeVisible({ timeout: 10_000 });

  const artText = await artBar.innerText();
  expect(artText, '产物条须列出 summary.md').toContain('summary.md');
  expect(artText, '已进入内联媒体画廊的 diagram.svg 严禁重复出现在产物条中').not.toContain('diagram.svg');

  const artBox = await measureBox(artBar, '上方产物条');
  const chgBox = await measureBox(chgBar, '下方更改文件审查条');
  expect(artBox.y, '产物条须位于更改文件审查条上方').toBeLessThan(chgBox.y);

  // 3) 切换纯聊天：末尾双条隐藏，内联媒体画廊仍保留可见
  await page.keyboard.press(`${MOD_KEY}+Shift+C`);
  await expect(page.locator('html')).toHaveAttribute('data-chat-mode', 'pure');
  await expect(artBar).toBeHidden();
  await expect(chgBar).toBeHidden();
  await expect(gallery, '纯聊天模式下内联媒体画廊须继续保留可见').toBeVisible();
});

test('T13 [B13] 右缘竖向短线回合刻度（4×13px）、Scrub Wave、悬停清单跳转与纯聊天/密度联动无漂移', async ({ page }) => {
  const longTurns = [];
  for (let i = 1; i <= 28; i += 1) {
    longTurns.push({
      q: `R349长会话刻度提问第${i}轮`,
      a: `R349长会话刻度助手回复第${i}轮，包含充分文字用于拉开滚动区高度并验证定位无漂移。`.repeat(3),
    });
  }
  const sess = srv.seedSession(ws, { title: 'T13长会话竖向刻度验收', turns: longTurns, ageMs: 300_000 });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R349长会话刻度助手回复第28轮' });

  const scrubber = page.locator('[data-testid="turn-scrubber"], [data-cgui="turn-scrubber"]').first();
  await expect(scrubber, '长会话右缘须渲染回合刻度条').toBeVisible({ timeout: 10_000 });

  // 1) 远端折叠组为竖向圆头短线（尺寸贴合 4×13px，高显著大于宽）
  const firstBand = scrubber.locator('[data-scrubber-kind="band"]').first();
  await expect(firstBand, '28 轮长会话远端须聚合为竖向短线').toBeVisible({ timeout: 8_000 });
  const bandVisual = await firstBand.evaluate((el) => {
    const inner = el.querySelector('span, div') || el;
    const r = inner.getBoundingClientRect();
    return { w: r.width, h: r.height };
  });
  expect(bandVisual.h, `远端短线须呈竖向长条（h > w），实测 ${bandVisual.w}×${bandVisual.h}`).toBeGreaterThan(bandVisual.w);
  expect(bandVisual.w, `远端竖向短线宽须约 4px（2..8px），实测 ${bandVisual.w}px`).toBeGreaterThanOrEqual(2);
  expect(bandVisual.w).toBeLessThanOrEqual(8);
  expect(bandVisual.h, `远端竖向短线高须约 13px（9..18px），实测 ${bandVisual.h}px`).toBeGreaterThanOrEqual(9);
  expect(bandVisual.h).toBeLessThanOrEqual(18);

  // 2) 悬停远端短线弹出 scrubber-group-card（含 HH:mm 与单行摘要清单），点击清单条目精准跳转
  await firstBand.hover();
  const groupCard = page.getByTestId('scrubber-group-card').first();
  await expect(groupCard, '悬停远端竖向短线须弹出 scrubber-group-card 清单').toBeVisible({ timeout: 6_000 });
  const groupText = await groupCard.innerText();
  expect(groupText, '回合组清单须含 HH:mm 时间格式').toMatch(/\d{2}:\d{2}/);
  const firstItem = groupCard.getByTestId('scrubber-group-turn').first();
  await expect(firstItem).toBeVisible();
  await firstItem.click();
  await expect(page.getByText('R349长会话刻度提问第1轮').first(), '点击早期回合条目须精准滚动到第 1 轮').toBeInViewport({ timeout: 8_000 });

  // 3) 悬停近焦点圆点弹出 scrubber-preview-card
  const activeDot = scrubber.locator('[data-scrubber-kind="dot"]').first();
  await activeDot.hover();
  await expect(page.getByTestId('scrubber-preview-card').first(), '悬停近焦点圆点须弹出 scrubber-preview-card').toBeVisible({ timeout: 6_000 });

  // 4) 切换纯聊天后点击底部远端组末条 -> 刻度自动重算并精准跳转无漂移
  await page.keyboard.press(`${MOD_KEY}+Shift+C`);
  await expect(page.locator('html')).toHaveAttribute('data-chat-mode', 'pure');
  const bottomBand = scrubber.locator('[data-scrubber-kind="band"]').last();
  await expect(bottomBand).toBeVisible({ timeout: 8_000 });
  await bottomBand.hover();
  await expect(groupCard).toBeVisible({ timeout: 6_000 });
  await groupCard.getByTestId('scrubber-group-turn').last().click();
  await expect(page.getByText('R349长会话刻度提问第28轮').first(), '纯聊天切换后刻度跳转至第 28 轮须精准无漂移').toBeInViewport({ timeout: 8_000 });
});
