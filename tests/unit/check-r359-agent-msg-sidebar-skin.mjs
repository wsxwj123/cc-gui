#!/usr/bin/env node
// r359 白盒单元测试：
// 1. P0-AGENT-MSG-01: <agent-message> 合成回显排除、classifyTaskNotification 线性解析与正反例、双落盘形态回读与首条标题保护；
// 2. P1-PINNED-DEDUPE-01: excludeNestedSessions 侧栏置顶单会话去重、支线不脱巢保护、取消置顶恢复、未进置顶区不误删；
// 3. P1-SKIN-BATCH-01: skinBatchImport 单/多皮肤目录识别（含跨平台路径与垃圾文件过滤）、限额校验、拖拽分拣与结果汇总。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'cgui-r359-unit-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
const HASH = 'r359-unit-proj';
mkdirSync(join(home, '.claude', 'projects', HASH), { recursive: true });

const { isUserMessage } = await import('../../server/utils/usage-record.js');
const { classifyTaskNotification, getSessionMessages, readFirstRealUserText } = await import('../../server/services/session-reader.js');
const { isAbsoluteLocalOnlyEndpoint } = await import('../../server/services/local-only-gate.js');
const { findExistingSkinId } = await import('../../server/routes/skins-packs.js');
const { nestSideBranches, excludeNestedSessions } = await import('../../client/src/utils/projectPanel.js');
const {
  planDirectoryImport,
  isZipMagicHeader,
  validateArchiveFile,
  validateDirTask,
  partitionDroppedSkinFiles,
  summarizeBatchResults,
  DIR_MAX_FILES,
  DIR_MAX_FILE_BYTES,
  DIR_MAX_TOTAL_BYTES,
  DIR_MAX_DEPTH,
  DIR_MAX_PATH_LEN,
} = await import('../../client/src/utils/skinBatchImport.js');

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

try {
  // ── 1. P0-AGENT-MSG-01 ───────────────────────────────────────────────────────
  await check('1. usage-record isUserMessage 排除 <agent-message>（含属性与空白前导）', () => {
    const mk = (content) => ({ type: 'user', uuid: 'u', timestamp: '2026-12-30T00:00:00Z', message: { role: 'user', content } });
    assert.equal(isUserMessage(mk('<agent-message from="ab51f5df">done</agent-message>')), false);
    assert.equal(isUserMessage(mk('  \n<agent-message>body</agent-message>')), false);
    assert.equal(isUserMessage(mk([{ type: 'text', text: '<agent-message from=abc>hi</agent-message>' }])), false);
    assert.equal(isUserMessage(mk('讨论一下 <agent-message> 标签格式')), true);
  });

  await check('2. classifyTaskNotification 正反例与抗 ReDoS 线性性能', () => {
    // 完整信封：双引号 / 单引号 / 无引号 / 无属性
    const a1 = classifyTaskNotification('<agent-message from="ab51f5df97c2fafa4">\n[Subagent hand-back] ok\n</agent-message>', null);
    assert.equal(a1?.noticeKind, 'agent-message');
    assert.equal(a1?.fromAgent, 'ab51f5df97c2fafa4');
    assert.equal(a1?.confirmed, false);

    const a2 = classifyTaskNotification("<agent-message from='worker-2'>ok</agent-message>", 'agent-message');
    assert.equal(a2?.noticeKind, 'agent-message');
    assert.equal(a2?.fromAgent, 'worker-2');
    assert.equal(a2?.confirmed, true);

    const a3 = classifyTaskNotification('<agent-message from=agent_99>ok</agent-message>', null);
    assert.equal(a3?.fromAgent, 'agent_99');

    const a4 = classifyTaskNotification('<agent-message>plain</agent-message>', null);
    assert.equal(a4?.noticeKind, 'agent-message');
    assert.equal(a4?.fromAgent, null);

    // 反向：协议明说 human 时绝不误吞，哪怕整段是完整信封
    assert.equal(classifyTaskNotification('<agent-message from="ab51">hi</agent-message>', 'human'), null);
    // 反向：非整段信封（讨论标签正文）返回 null
    assert.equal(classifyTaskNotification('请看这个 <agent-message from="a">x</agent-message> 的问题', null), null);
    assert.equal(classifyTaskNotification('<agent-message from="a">未闭合', null), null);

    // 抗 ReDoS：超长未闭合输入与超长 <status> 空白输入均线性毫秒级返回
    const evil = '<agent-message from="' + 'a'.repeat(200_000);
    const t0 = performance.now();
    assert.equal(classifyTaskNotification(evil, null), null);
    const evilStatus = `<task-notification><task-id>t1</task-id><status>${' '.repeat(100_000)}done</status></task-notification>`;
    const sRes = classifyTaskNotification(evilStatus, null);
    assert.equal(sRes?.status, 'done');
    assert.ok(performance.now() - t0 < 80, '超长未闭合与空白 <status> 输入须线性返回');
    // agent-message 分支恒置 status: null
    assert.equal(classifyTaskNotification('<agent-message from="x"><status>completed</status></agent-message>', null)?.status, null);
  });

  await check('3. session-reader 双形态回读、首条标题保护与无 origin 非整段信封人工消息保留', async () => {
    const sid = 'r359-agent-msg-session';
    const filePath = join(home, '.claude', 'projects', HASH, `${sid}.jsonl`);
    const rec = (o) => JSON.stringify({ sessionId: sid, cwd: '/tmp', ...o });
    const env1 = '<agent-message from="sub001">\n[Subagent hand-back] 首条回报\n</agent-message>';
    const env2 = '<agent-message from="sub002">\n[Subagent hand-back] 折叠回报\n</agent-message>';
    const humanEnv = '<agent-message from="manual">人工直接粘贴的信封</agent-message>';
    const halfClosed = '<agent-message from="manual">半闭合人工消息未关标签';
    const envWithQuestion = '<agent-message from="manual">x</agent-message> 请解释这段输出';

    const lines = [
      // 首条若为 <agent-message>，不得被选为会话标题/首问
      rec({ type: 'user', uuid: 'u0', timestamp: '2026-12-30T00:00:00Z', message: { role: 'user', content: env1 } }),
      rec({ type: 'user', uuid: 'u1', timestamp: '2026-12-30T00:00:01Z', message: { role: 'user', content: '真正的第一条人工提问' } }),
      rec({
        type: 'assistant', uuid: 'a1', timestamp: '2026-12-30T00:00:02Z',
        message: { role: 'assistant', id: 'm1', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: '收到' }] },
      }),
      rec({
        type: 'attachment', uuid: 'att1', timestamp: '2026-12-30T00:00:03Z',
        attachment: { type: 'queued_command', prompt: env2, timestamp: '2026-12-30T00:00:03Z' },
      }),
      // 人工显式发送（origin.kind=human）即使整段就是 <agent-message> 也必须保留为人工消息
      rec({
        type: 'user', uuid: 'u2', timestamp: '2026-12-30T00:00:04Z',
        origin: { kind: 'human' },
        message: { role: 'user', content: humanEnv },
      }),
      // 无 origin 的半闭合与信封后附提问，classifyTaskNotification 返回 null 后不得再被 isLocalCommandEcho 吞没
      rec({ type: 'user', uuid: 'u3', timestamp: '2026-12-30T00:00:04.500Z', message: { role: 'user', content: halfClosed } }),
      rec({ type: 'user', uuid: 'u4', timestamp: '2026-12-30T00:00:04.800Z', message: { role: 'user', content: envWithQuestion } }),
      // 带 source_uuid 的人工并入绝不误吞
      rec({
        type: 'attachment', uuid: 'att2', timestamp: '2026-12-30T00:00:05Z',
        attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: 'src-human-1', prompt: env2, timestamp: '2026-12-30T00:00:05Z' },
      }),
    ];
    writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');

    const firstPrompt = await readFirstRealUserText(filePath);
    assert.equal(firstPrompt, '真正的第一条人工提问', '<agent-message> 不得污染会话首条标题');

    const { messages } = await getSessionMessages(sid, HASH);
    const notices = messages.filter((m) => m.type === 'task-notice');
    assert.equal(notices.length, 2, '两条子代理回报均投影为 task-notice');
    assert.equal(notices[0].noticeKind, 'agent-message');
    assert.equal(notices[0].fromAgent, 'sub001');
    assert.equal(notices[1].noticeKind, 'agent-message');
    assert.equal(notices[1].fromAgent, 'sub002');

    const users = messages.filter((m) => m.type === 'user');
    assert.equal(users.length, 5, '真实首问 + human 粘贴信封 + 半闭合 + 信封后附提问 + source_uuid 人工并入 5 条均完整保留');
    assert.equal(users[0].text, '真正的第一条人工提问');
    assert.equal(users[1].text, humanEnv);
    assert.equal(users[2].text, halfClosed);
    assert.equal(users[3].text, envWithQuestion);
    assert.equal(users[4].steered, true);
    assert.equal(users[4].steerUuid, 'src-human-1');
  });

  // ── 2. P1-PINNED-DEDUPE-01 ───────────────────────────────────────────────────
  await check('4. excludeNestedSessions 正确剔除已置顶会话、大小写无关且消除搜索态幽灵母会话', () => {
    const sParent = { sessionId: 'Parent-1', archived: false, firstPrompt: '普通母会话' };
    const sBranch = { sessionId: 'Branch-1', archived: false, firstPrompt: '命中关键字ALPHA的支线' };
    const sOther = { sessionId: 'Other-1', archived: false, firstPrompt: '无关会话' };
    const sideBranchesById = { 'branch-1': { parentSessionId: 'parent-1' } };

    const nested = nestSideBranches({
      allSessions: [sParent, sBranch, sOther],
      sideBranchesById,
      showArchived: false,
    });
    assert.deepEqual(nested.topSessions.map((s) => s.sessionId), ['Parent-1', 'Other-1']);
    assert.deepEqual(nested.childrenByParent.get('parent-1')?.map((s) => s.sessionId), ['Branch-1']);

    // 置顶母会话（小写 ID 匹配大写 sessionId）：从原项目 topSessions 剔除，支线子会话绝不脱巢浮到顶层
    const d1 = excludeNestedSessions(nested, new Set(['parent-1']));
    assert.deepEqual(d1.topSessions.map((s) => s.sessionId), ['Other-1']);
    assert.equal(d1.excludedTopCount, 1);

    // 仅置顶支线子会话（无搜索态）：母会话保留，母会话下不再重复展示该支线
    const d2 = excludeNestedSessions(nested, new Set(['BRANCH-1']));
    assert.deepEqual(d2.topSessions.map((s) => s.sessionId), ['Parent-1', 'Other-1']);
    assert.equal(d2.childrenByParent.get('parent-1'), undefined);
    assert.equal(d2.excludedTopCount, 0);

    // 搜索态：仅子支线命中 query，母会话仅被带出（broughtByChildIds）；子支线被置顶剔除后，幽灵母会话须同步移除且不计入 excludedTopCount
    const filteredNested = nestSideBranches({
      allSessions: [sParent, sBranch, sOther],
      sideBranchesById,
      query: 'alpha',
      titleOf: (s) => s.firstPrompt,
      showArchived: false,
    });
    assert.deepEqual(filteredNested.topSessions.map((s) => s.sessionId), ['Parent-1']);
    assert.ok(filteredNested.broughtByChildIds.has('parent-1'));
    assert.ok(filteredNested.forceExpandIds.has('parent-1'));
    const dGhost = excludeNestedSessions(filteredNested, new Set(['branch-1']));
    assert.deepEqual(dGhost.topSessions, [], '仅因带出已置顶子支线而出现的幽灵母会话须一并移除');
    assert.equal(dGhost.forceExpandIds.has('parent-1'), false, '幽灵母会话的 forceExpandIds 须同步清理');
    assert.equal(dGhost.excludedTopCount, 0, '移除幽灵母会话不计入 excludedTopCount');

    // 搜索态反向：若母会话自身也命中 query，剔除已置顶子支线后母会话必须保留
    const bothHitNested = nestSideBranches({
      allSessions: [{ ...sParent, firstPrompt: '母会话ALPHA' }, sBranch],
      sideBranchesById,
      query: 'alpha',
      titleOf: (s) => s.firstPrompt,
      showArchived: false,
    });
    assert.equal(bothHitNested.broughtByChildIds.has('parent-1'), false);
    const dKeep = excludeNestedSessions(bothHitNested, new Set(['branch-1']));
    assert.deepEqual(dKeep.topSessions.map((s) => s.sessionId), ['Parent-1']);

    // 置顶区自动展开守卫（r345 B16）：
    // ① 仅母会话置顶 + 子支线未置顶（命中搜索）：childrenByParent 与自动展开标识须保留；
    const dPinParentOnly = excludeNestedSessions(filteredNested, new Set(['parent-1']));
    assert.deepEqual(dPinParentOnly.childrenByParent.get('parent-1')?.map((s) => s.sessionId), ['Branch-1']);
    const pinnedForceExpandOnlyParent = new Set(
      [...filteredNested.forceExpandIds].filter((fid) => dPinParentOnly.childrenByParent.has(fid)),
    );
    assert.equal(pinnedForceExpandOnlyParent.has('parent-1'), true, '置顶母会话下挂未置顶命中子支线时须保留自动展开');

    // ② 母子双置顶：childrenByParent 与自动展开标识均须剔除，避免置顶区重复显示
    const dPinBoth = excludeNestedSessions(filteredNested, new Set(['parent-1', 'branch-1']));
    assert.equal(dPinBoth.childrenByParent.get('parent-1'), undefined);
    const pinnedForceExpandBoth = new Set(
      [...filteredNested.forceExpandIds].filter((fid) => dPinBoth.childrenByParent.has(fid)),
    );
    assert.equal(pinnedForceExpandBoth.has('parent-1'), false, '母子双置顶时自动展开与子列表均应剔除');

    // 取消置顶（空集）：全部恢复
    const d3 = excludeNestedSessions(nested, new Set());
    assert.deepEqual(d3.topSessions.map((s) => s.sessionId), ['Parent-1', 'Other-1']);
    assert.equal(d3.excludedTopCount, 0);
  });

  // ── 3. P1-SKIN-BATCH-01 ──────────────────────────────────────────────────────
  await check('5. planDirectoryImport 识别单目录、单层套壳、多皮肤父目录、混合归档与跨平台路径', () => {
    const mkFile = (rel, size = 128) => ({ name: rel.split(/[/\\]/).pop(), size, webkitRelativePath: rel });

    // 单皮肤目录（过滤 .DS_Store 与 Windows Thumbs.db）
    const single = planDirectoryImport([
      mkFile('my-skin/skin.json'),
      mkFile('my-skin/bg.png'),
      mkFile('my-skin/.DS_Store'),
      mkFile('my-skin/Thumbs.db'),
      mkFile('my-skin/desktop.ini'),
    ]);
    assert.equal(single.error, null);
    assert.equal(single.tasks.length, 1);
    assert.equal(single.tasks[0].kind, 'dir');
    assert.equal(single.tasks[0].name, 'my-skin');
    assert.deepEqual(single.tasks[0].entries.map((e) => e.path), ['skin.json', 'bg.png']);

    // 单层套壳单目录
    const wrapped = planDirectoryImport([
      mkFile('outer/inner-skin/skin.json'),
      mkFile('outer/inner-skin/skin.css'),
    ]);
    assert.equal(wrapped.error, null);
    assert.equal(wrapped.tasks.length, 1);
    assert.equal(wrapped.tasks[0].name, 'inner-skin');
    assert.deepEqual(wrapped.tasks[0].entries.map((e) => e.path), ['skin.json', 'skin.css']);

    // 多皮肤父目录（含 Windows 反斜杠路径 + 多个子目录 + 顶层/1层归档混合 + 深层无关目录 zip 不误扫）
    const multi = planDirectoryImport([
      mkFile('packs\\skin-a\\skin.json'),
      mkFile('packs\\skin-a\\bg.png'),
      mkFile('packs\\skin-b\\skin.json'),
      mkFile('packs\\skin-c.cguiskin'),
      mkFile('packs\\extra\\skin-d.zip'),
      mkFile('packs\\extra\\deep\\unrelated.zip'),
      mkFile('packs\\notes.txt'),
      mkFile('packs\\__MACOSX\\skin.json'),
    ]);
    assert.equal(multi.error, null);
    assert.equal(multi.tasks.length, 4);
    assert.deepEqual(
      multi.tasks.map((t) => `${t.kind}:${t.label}`),
      ['dir:skin-a', 'dir:skin-b', 'archive:extra/skin-d.zip', 'archive:skin-c.cguiskin'],
    );

    // 无效目录明确报错
    const invalid = planDirectoryImport([mkFile('empty/readme.md')]);
    assert.equal(invalid.tasks.length, 0);
    assert.match(invalid.error || '', /skin\.json/);
  });

  await check('6. validateDirTask / partitionDroppedSkinFiles / summarizeBatchResults 边界校验', () => {
    const mkEntry = (p, size = 100) => ({ path: p, f: { name: p, size } });
    assert.equal(validateDirTask({ entries: [mkEntry('skin.json')] }), null);
    assert.match(validateDirTask({ entries: [mkEntry('a.png')] }) || '', /skin\.json/);

    const tooMany = Array.from({ length: DIR_MAX_FILES + 1 }, (_, i) => mkEntry(i === 0 ? 'skin.json' : `f${i}.png`));
    assert.match(validateDirTask({ entries: tooMany }) || '', /超过 40 个上限/);
    assert.match(validateDirTask({ entries: [mkEntry('skin.json'), mkEntry('a/b/c/d.png')] }) || '', new RegExp(`${DIR_MAX_DEPTH}`));
    assert.match(validateDirTask({ entries: [mkEntry('skin.json'), mkEntry(`${'x'.repeat(DIR_MAX_PATH_LEN + 1)}.png`)] }) || '', new RegExp(`${DIR_MAX_PATH_LEN}`));

    assert.match(
      validateDirTask({ entries: [mkEntry('skin.json'), mkEntry('huge.png', DIR_MAX_FILE_BYTES + 1)] }) || '',
      /20MB/,
    );
    assert.match(
      validateDirTask({
        entries: [
          mkEntry('skin.json', 100),
          mkEntry('a.png', 16 * 1024 * 1024),
          mkEntry('b.png', DIR_MAX_TOTAL_BYTES - 15 * 1024 * 1024),
        ],
      }) || '',
      /30MB/,
    );

    const dropped = partitionDroppedSkinFiles([
      { name: 'a.cguiskin' },
      { name: 'B.ZIP' },
      { name: 'notes.txt' },
      { name: 'photo.png' },
    ]);
    assert.deepEqual(dropped.archives.map((f) => f.name), ['a.cguiskin', 'B.ZIP']);
    assert.deepEqual(dropped.ignored.map((f) => f.name), ['notes.txt', 'photo.png']);

    const mix = summarizeBatchResults([
      { ok: true, label: 'a.cguiskin', name: '甲' },
      { ok: true, label: 'b.cguiskin', name: '乙' },
      { ok: false, label: 'bad.cguiskin', error: '不是有效的 zip' },
    ], { ignoredNames: ['notes.txt'] });
    assert.equal(mix.ok, true);
    assert.equal(mix.tone, 'partial');
    assert.match(mix.text, /成功 2 个/);
    assert.match(mix.text, /失败 1 个/);
    assert.match(mix.text, /bad\.cguiskin/);
    assert.match(mix.text, /已忽略 1 个/);
  });

  await check('7. findExistingSkinId 中英混排/NFC 覆盖防误删 + 归档魔数预检 + 非本机 /api/skins 写隔离', async () => {
    const skinsRoot = join(home, 'skins-dedupe-check');
    mkdirSync(join(skinsRoot, 'r359-abc123'), { recursive: true });
    writeFileSync(join(skinsRoot, 'r359-abc123', 'skin.json'), JSON.stringify({ format: 'cgui-skin/1', name: 'R359批量皮肤甲' }));

    assert.equal(await findExistingSkinId('r359', skinsRoot, 'R359批量皮肤乙'), null, '不同中英混排皮肤名不得因共享 ASCII slug 互相误删覆盖');
    assert.equal(await findExistingSkinId('r359', skinsRoot, 'R359'), null, '纯 ASCII 短名不得误覆盖同名 ASCII 前缀的中文皮肤');
    assert.equal(await findExistingSkinId('r359', skinsRoot, 'R359批量皮肤甲'), 'r359-abc123', '完全相同的中英混排皮肤名应精准覆盖更新');

    // NFC vs NFD 跨平台同名覆盖
    mkdirSync(join(skinsRoot, 'cafe-xyz789'), { recursive: true });
    writeFileSync(join(skinsRoot, 'cafe-xyz789', 'skin.json'), JSON.stringify({ format: 'cgui-skin/1', name: 'caf\u0065\u0301' }));
    assert.equal(await findExistingSkinId('cafe', skinsRoot, 'caf\u00e9'), 'cafe-xyz789', 'NFD 与 NFC 等价名应精准覆盖');

    // 纯 ASCII 同 slug 保持既有覆盖语义
    mkdirSync(join(skinsRoot, 'my-skin-def456'), { recursive: true });
    writeFileSync(join(skinsRoot, 'my-skin-def456', 'skin.json'), JSON.stringify({ format: 'cgui-skin/1', name: 'My Skin' }));
    assert.equal(await findExistingSkinId('my-skin', skinsRoot, 'my-skin'), 'my-skin-def456');

    // ZIP 魔数前置校验
    assert.equal(isZipMagicHeader(new Uint8Array([0x50, 0x4b, 0x03, 0x04])), true);
    assert.equal(isZipMagicHeader(new Uint8Array([0x4e, 0x4f, 0x54, 0x5f])), false);
    const badFile = new Blob(['NOT_A_VALID_ZIP_FILE']);
    assert.match((await validateArchiveFile(badFile)) || '', /不是有效的 zip/);
    const okFile = new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])]);
    assert.equal(await validateArchiveFile(okFile), null);

    // 远程/公网 /api/skins 写操作硬隔离，只读保留
    assert.equal(isAbsoluteLocalOnlyEndpoint('POST', '/api/skins/import'), true);
    assert.equal(isAbsoluteLocalOnlyEndpoint('POST', '/api/skins/import-dir'), true);
    assert.equal(isAbsoluteLocalOnlyEndpoint('POST', '/api/skins/import-inline'), true);
    assert.equal(isAbsoluteLocalOnlyEndpoint('DELETE', '/api/skins'), true);
    assert.equal(isAbsoluteLocalOnlyEndpoint('DELETE', '/api/skins/r359-abc123'), true);
    assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/skins'), false);
    assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/skins/r359-abc123/asset/bg.png'), false);
  });

  console.log(`\ncheck-r359-agent-msg-sidebar-skin: ${passed} passed`);
} finally {
  rmSync(home, { recursive: true, force: true });
}
