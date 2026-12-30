// r359-agent-msg-sidebar-skin 纯黑盒 UI 验收（T01–T04）
// T01 [P0-AGENT-MSG-01]：子代理回传 <agent-message> 过滤与轻量系统回报条呈现（两种落盘形态）
// T02 [P1-PROVIDER-DROPDOWN-01]：顶栏 Provider 下拉精简（去「N 模型」与「自定义」，保留完整名称 + 接口类型 + 编辑钮）
// T03 [P1-PINNED-DEDUPE-01]：侧栏已置顶单会话在原项目文件夹不再重复显示，取消置顶恢复
// T04 [P1-SKIN-BATCH-01]：皮肤批量导入（multiple 多选混合成功/失败汇总 + 拖拽批量导入）
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { startIsolatedServer } from './helpers/harness.mjs';
import {
  test,
  expect,
  bootApp,
  openSessionByTitle,
  ensureProjectExpanded,
  openAppearancePopover,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

// 最小无依赖合法 ZIP 构造器（STORE 方式，供 T04 构造真 .cguiskin 测试包）
function makeZipBuffer(entries) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // STORE
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    localParts.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);
    offset += local.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeSkinZip(skinName, accent) {
  const manifest = {
    format: 'cgui-skin/1',
    name: skinName,
    version: '1.0.0',
    tier: 1,
    light: { vars: { '--color-accent': accent } },
    dark: { vars: { '--color-accent': accent } },
  };
  return makeZipBuffer([{ name: 'skin.json', data: JSON.stringify(manifest, null, 2) }]);
}

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r359-ui' });
  ws = srv.createWorkspace('r359-proj', { initGit: true });

  // 在隔离 HOME 中预置 2 个自定义 Provider（长名 + 多模型 + 不同兼容接口），供 T02 验证
  const guiDir = path.join(srv.home, '.claude-gui');
  fs.mkdirSync(guiDir, { recursive: true });
  fs.writeFileSync(
    path.join(guiDir, 'custom-providers.json'),
    JSON.stringify([
      {
        id: 'prov-r359-deepseek',
        name: 'DeepSeek-Anthropic-Production',
        type: 'anthropic',
        baseUrl: 'https://api.deepseek.example/anthropic',
        apiKey: 'sk-r359-test-1',
        models: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v3'],
      },
      {
        id: 'prov-r359-openrouter',
        name: 'OpenRouter-Gateway-Pro',
        type: 'openai',
        baseUrl: 'https://openrouter.example/api/v1',
        apiKey: 'sk-r359-test-2',
        models: ['gpt-5', 'claude-4', 'gemini-3', 'qwen-3', 'llama-4'],
      },
    ], null, 2),
    'utf8',
  );
  void zlib;
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T01 [P0-AGENT-MSG-01] <agent-message> 子代理回传（user 与 queued_command 双形态）不渲染为「已并入」用户气泡，而是轻量系统回报条', async ({ page }) => {
  const sid = '00000000-0000-4000-8000-000000359001';
  const baseTs = Date.now() - 40_000;
  const iso = (d) => new Date(baseTs + d).toISOString();
  const handbackQueued = [
    '<agent-message from="ab51f5df97c2fafa4">',
    '[Subagent hand-back] The text below is the final report of a subagent this session delegated to.',
    '{"findings":[{"severity":"CRITICAL","finding":"QUEUED_HANDBACK_BODY_MARKER"}]}',
    '</agent-message>',
  ].join('\n');
  const handbackUser = [
    '<agent-message from="cd99887766554433">',
    '[Subagent hand-back] Second report from user record shape: USER_HANDBACK_BODY_MARKER',
    '</agent-message>',
  ].join('\n');

  const lines = [
    {
      type: 'user',
      uuid: 'u-r359-real-1',
      sessionId: sid,
      cwd: ws.cwd,
      timestamp: iso(0),
      message: { role: 'user', content: '请派发子代理核对报告' },
    },
    {
      type: 'assistant',
      uuid: 'a-r359-1',
      parentUuid: 'u-r359-real-1',
      sessionId: sid,
      cwd: ws.cwd,
      timestamp: iso(1000),
      message: {
        id: 'msg_r359_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'tool_use',
        content: [{ type: 'text', text: '正在等待子代理汇报。' }],
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0 },
      },
    },
    // 形态 1：CLI 折叠进回合的 queued_command（无 source_uuid，旧行为必渲染为右对齐「已并入」用户气泡）
    {
      type: 'attachment',
      uuid: 'att-r359-agent-msg-1',
      sessionId: sid,
      cwd: ws.cwd,
      timestamp: iso(2000),
      attachment: {
        type: 'queued_command',
        prompt: handbackQueued,
        timestamp: iso(2000),
      },
    },
    // 形态 2：普通 user 记录形式落盘的 <agent-message>
    {
      type: 'user',
      uuid: 'u-r359-agent-msg-2',
      sessionId: sid,
      cwd: ws.cwd,
      timestamp: iso(3000),
      message: { role: 'user', content: handbackUser },
    },
    {
      type: 'assistant',
      uuid: 'a-r359-2',
      parentUuid: 'u-r359-agent-msg-2',
      sessionId: sid,
      cwd: ws.cwd,
      timestamp: iso(4000),
      message: {
        id: 'msg_r359_2',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'R359_AGENT_MSG_FINAL_REPLY' }],
        usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 0 },
      },
    },
    // 反向用例：人工明确发送且带 source_uuid 的真正并入消息，绝不可被误吞
    {
      type: 'attachment',
      uuid: 'att-r359-human-steer',
      sessionId: sid,
      cwd: ws.cwd,
      timestamp: iso(5000),
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        source_uuid: 'human-steer-uuid-1',
        prompt: 'HUMAN_REAL_STEER_MESSAGE_OK',
        timestamp: iso(5000),
      },
    },
  ];

  fs.mkdirSync(ws.pDir, { recursive: true });
  fs.writeFileSync(path.join(ws.pDir, `${sid}.jsonl`), lines.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, '请派发子代理核对报告', { workspaceName: ws.name, waitText: 'R359_AGENT_MSG_FINAL_REPLY' });

  // 核心断言 1：两条 <agent-message> 均不得伪装为用户气泡（用户气泡仅应有真实首问与真实人工并入 2 条）
  const userBubbles = page.locator('[data-cgui="message-user"]');
  await expect(userBubbles, '用户气泡总数应仅为真实人工消息，绝不含子代理 <agent-message> 回报').toHaveCount(2, { timeout: 8_000 });
  const allUserText = (await userBubbles.allInnerTexts()).join('\n');
  expect(allUserText, '用户气泡中不得出现 <agent-message> 或 Subagent hand-back').not.toMatch(/agent-message|Subagent hand-back|QUEUED_HANDBACK_BODY_MARKER|USER_HANDBACK_BODY_MARKER/);
  expect(allUserText, '真正带 source_uuid 的人工并入消息必须正常保留').toContain('HUMAN_REAL_STEER_MESSAGE_OK');

  // 核心断言 2：两条子代理回报须投影为轻量折叠系统通知条，点击可展开原文
  const notices = page.getByTestId('task-notice');
  await expect(notices, '两条 <agent-message> 回报须渲染为 2 条轻量折叠回报横幅').toHaveCount(2, { timeout: 8_000 });
  await notices.first().locator('button').first().click();
  await expect(notices.first(), '点击第一条子代理回报横幅须展开查看原文').toContainText('QUEUED_HANDBACK_BODY_MARKER');
});

test('T02 [P1-PROVIDER-DROPDOWN-01] 顶栏 Provider 下拉列表不显示「N 模型」与「自定义」冗余标签，仅保留完整名、兼容接口与编辑按钮', async ({ page }) => {
  const s = srv.seedSession(ws, {
    title: 'T02顶栏Provider下拉精简验证',
    turns: [{ q: 'hello', a: 'T02_READY' }],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, s.title, { workspaceName: ws.name, waitText: 'T02_READY' });

  const provTrigger = page.locator('[data-cgui="provider-selector"] button').first();
  await expect(provTrigger, '顶栏须渲染 Provider 切换器').toBeVisible({ timeout: 10_000 });
  await provTrigger.click();

  const dsRow = page.locator('[data-provider-id="prov-r359-deepseek"]').first();
  const orRow = page.locator('[data-provider-id="prov-r359-openrouter"]').first();
  await expect(dsRow, '下拉列表须展示 DeepSeek-Anthropic-Production').toBeVisible({ timeout: 8_000 });
  await expect(orRow, '下拉列表须展示 OpenRouter-Gateway-Pro').toBeVisible({ timeout: 8_000 });

  const dsText = await dsRow.innerText();
  const orText = await orRow.innerText();

  expect(dsText, '须保留完整 Provider 名称').toContain('DeepSeek-Anthropic-Production');
  expect(dsText, '须保留兼容接口类型 anthropic').toMatch(/anthropic/i);
  expect(dsText, '不得再显示冗余的「N 模型」标签').not.toMatch(/\d+\s*模型/);
  expect(dsText, '不得再显示冗余的「自定义」标签').not.toContain('自定义');

  expect(orText, '须保留完整 Provider 名称').toContain('OpenRouter-Gateway-Pro');
  expect(orText, '须保留兼容接口类型 openai').toMatch(/openai/i);
  expect(orText, '不得再显示冗余的「N 模型」标签').not.toMatch(/\d+\s*模型/);
  expect(orText, '不得再显示冗余的「自定义」标签').not.toContain('自定义');

  // 编辑按钮仍保留存在
  const editBtn = dsRow.locator('xpath=..').locator('button[title="编辑该 Provider"]');
  await expect(editBtn, '自定义 Provider 行仍须保留编辑按钮').toHaveCount(1);
});

test('T03 [P1-PINNED-DEDUPE-01] 侧栏已置顶单会话不再在原项目文件夹重复显示，取消置顶后恢复回原项目', async ({ page }) => {
  const sPin = srv.seedSession(ws, {
    title: 'T03待置顶唯一会话',
    turns: [{ q: 'pin me', a: 'T03_PIN_READY' }],
  });
  const sKeep = srv.seedSession(ws, {
    title: 'T03普通未置顶会话',
    turns: [{ q: 'keep me', a: 'T03_KEEP_READY' }],
  });

  // 通过对外 API 将 sPin 置顶
  const putRes = await fetch(`${srv.base}/api/prefs/pinned`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'session', id: sPin.sid, pinned: true, projectHash: ws.hash }),
  });
  expect(putRes.ok, '置顶 API 须返回 200').toBeTruthy();

  await bootApp(page, srv.base, { cleanStorage: true });
  await ensureProjectExpanded(page, ws.name);

  // 未置顶的 sKeep 在项目文件夹中正常显示
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: sKeep.title })).toHaveCount(1, { timeout: 10_000 });

  // 核心断言：已置顶的 sPin 在整个侧栏中（顶置区 + 下方原项目文件夹）仅出现 1 次，绝不重复！
  const pinRows = page.locator('[data-cgui="session-row"]').filter({ hasText: sPin.title });
  await expect(pinRows, '已置顶会话在顶置区与原项目文件夹合计仅允许出现 1 次，不得在原项目下重复显示').toHaveCount(1, { timeout: 10_000 });

  // 取消置顶后，sPin 须自动恢复回原项目文件夹（仍可见 1 次，且不再位于置顶区）
  const unpinRes = await fetch(`${srv.base}/api/prefs/pinned`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'session', id: sPin.sid, pinned: false, projectHash: ws.hash }),
  });
  expect(unpinRes.ok, '取消置顶 API 须返回 200').toBeTruthy();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ensureProjectExpanded(page, ws.name);
  await expect(
    page.locator('[data-cgui="session-row"]').filter({ hasText: sPin.title }),
    '取消置顶后会话须自动恢复显示在原项目文件夹下',
  ).toHaveCount(1, { timeout: 10_000 });
});

test('T04 [P1-SKIN-BATCH-01] 皮肤导入支持 multiple 多选批量导入（2 合法 + 1 损坏逐个串行不阻断并给出明细）', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });

  // 打开外观弹层 → 切「皮肤」→ 点击「导入 / AI 生成」
  const pop = await openAppearancePopover(page, '皮肤');
  const openImportBtn = pop.getByRole('button', { name: /导入|管理|AI 生成/ }).first();
  await expect(openImportBtn, '外观→皮肤须提供导入皮肤对话框入口').toBeVisible({ timeout: 8_000 });
  await openImportBtn.click();

  const dialog = page.locator('[data-cgui-skin-dialog]').first();
  await expect(dialog, '皮肤导入对话框须打开').toBeVisible({ timeout: 8_000 });

  const zipInput = dialog.locator('input[type="file"][accept*=".cguiskin"]').first();
  await expect(zipInput, '须存在 zip / .cguiskin 文件选择器').toBeAttached({ timeout: 6_000 });

  // 核心断言 1：必须具备 multiple 属性支持一次多选
  const isMultiple = await zipInput.evaluate((el) => Boolean(el.multiple));
  expect(isMultiple, '皮肤包文件选择器必须开启 multiple 支持批量导入').toBeTruthy();

  // 核心断言 2：一次性传入 2 个合法皮肤包 + 1 个损坏包
  const tmpDir = path.join(srv.home, 'skin-batch-fixtures');
  fs.mkdirSync(tmpDir, { recursive: true });
  const f1 = path.join(tmpDir, 'r359-alpha.cguiskin');
  const f2 = path.join(tmpDir, 'r359-beta.cguiskin');
  const fBad = path.join(tmpDir, 'r359-broken.cguiskin');
  fs.writeFileSync(f1, makeSkinZip('R359批量皮肤甲', '#2563eb'));
  fs.writeFileSync(f2, makeSkinZip('R359批量皮肤乙', '#059669'));
  fs.writeFileSync(fBad, Buffer.from('NOT_A_VALID_ZIP_FILE', 'utf8'));

  await zipInput.setInputFiles([f1, f2, fBad]);

  // 等待批量导入汇总结果出现（2 成功、1 失败且两个合法皮肤均真实入库）
  await expect(dialog, '批量导入须反馈成功与失败汇总信息').toContainText(/2.*成功|成功.*2/, { timeout: 15_000 });
  await expect(dialog, '批量导入须明确列出失败项').toContainText(/1.*失败|失败.*1|r359-broken/i, { timeout: 10_000 });

  // 核实后端皮肤列表真实入库了 2 套合法皮肤
  const listRes = await fetch(`${srv.base}/api/skins`);
  const listJson = await listRes.json();
  const names = (listJson.skins || listJson || []).map((x) => x.name);
  expect(names, '合法皮肤甲必须真实入库').toContain('R359批量皮肤甲');
  expect(names, '合法皮肤乙必须真实入库').toContain('R359批量皮肤乙');
});
