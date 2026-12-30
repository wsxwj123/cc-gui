#!/usr/bin/env node
// r344 白盒单元测试：子代理派出前用户审批
// 覆盖：
//   1. perm-shared 纯函数（工具判定、模型四档白名单、permissions.ask 规则匹配、ANSI/BiDi 清洗与截断）
//   2. 偏好持久化（默认开启 true、ENOENT 清缓存回默认、非 ENOENT/损坏 Fail-Closed、损坏备份重建、变更钩子）
//   3. 三层 permissions.ask 双保险（CLAUDE_CONFIG_DIR、项目级、本地级、损坏 Fail-Closed）与 readTierModelsSync
//   4. subagentBypassEpoch 纯内存代数逻辑、draft 迁移、跨开关翻转清除与单会话清除
//   5. PreToolUse / canUseTool / rejudgePendingForMode（6 模式、dontAsk、fork 锁定、toolInput.prompt 去重、signal 撤卡、交叉 ask 规则）
//   6. permissions.js 应答窄字段校验、特权字段屏蔽、同会话与空归属补扫保护、公网隧道门禁（不误拦普通卡）
// Run: node tests/unit/check-r344-subagent-spawn-approval.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(e?.stack || e?.message || e).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

function makeTempDir(prefix) {
  const base = fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir());
  return fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
}

function rmSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

console.log('r344 子代理派出审批白盒单元测试');

// ── 1. perm-shared 纯函数 ─────────────────────────────────────────────────────
const permShared = await import(pathToFileURL(path.join(ROOT, 'server/utils/perm-shared.js')).href);

await check('perm-shared: isSubagentSpawnTool 精准识别 Agent / Task', () => {
  assert.equal(permShared.isSubagentSpawnTool('Agent'), true);
  assert.equal(permShared.isSubagentSpawnTool('Task'), true);
  assert.equal(permShared.isSubagentSpawnTool('Bash'), false);
  assert.equal(permShared.isSubagentSpawnTool('agent'), false);
  assert.equal(permShared.isSubagentSpawnTool(null), false);
});

await check('perm-shared: normalizeSubagentModelChoice 封闭四档枚举与非法值拒收', () => {
  assert.deepEqual(permShared.normalizeSubagentModelChoice(undefined), { ok: true, mode: 'keep' });
  assert.deepEqual(permShared.normalizeSubagentModelChoice(null), { ok: true, mode: 'inherit' });
  assert.deepEqual(permShared.normalizeSubagentModelChoice(''), { ok: true, mode: 'inherit' });
  for (const tier of ['sonnet', 'opus', 'haiku', 'fable']) {
    assert.deepEqual(permShared.normalizeSubagentModelChoice(tier), { ok: true, mode: 'tier', tier });
  }
  for (const bad of ['claude-opus-4-6', 'OPUS', 'opus;id', 'sonnet\nwhoami', 123, true, {}, []]) {
    assert.deepEqual(permShared.normalizeSubagentModelChoice(bad), { ok: false }, `非法值应被拒绝: ${JSON.stringify(bad)}`);
  }
});

await check('perm-shared: matchesSubagentAskRule 覆盖粗/细粒度、冒号/空格通配、任意位置无回溯 glob 与超长代理名', () => {
  const { matchesSubagentAskRule } = permShared;
  assert.equal(matchesSubagentAskRule(['Agent'], 'Agent', 'Explore'), true);
  assert.equal(matchesSubagentAskRule(['  Task  '], 'Agent', 'general-purpose'), true);
  assert.equal(matchesSubagentAskRule(['Agent(*)'], 'Agent', 'Explore'), true);
  assert.equal(matchesSubagentAskRule(['Agent(*:*)'], 'Agent', 'Explore'), true);
  assert.equal(matchesSubagentAskRule(['Task(*:*)'], 'Task', 'Explore'), true);
  assert.equal(matchesSubagentAskRule(['Agent(:*)'], 'Agent', 'Explore'), true);
  assert.equal(matchesSubagentAskRule(['Agent(Explore)'], 'Agent', 'explore'), true);
  assert.equal(matchesSubagentAskRule(['Agent(Explore:*)'], 'Agent', 'Explore'), true);
  assert.equal(matchesSubagentAskRule(['Agent(my-plugin:*)'], 'Agent', 'my-plugin:reviewer'), true);
  assert.equal(matchesSubagentAskRule(['Agent(my-plugin:*)'], 'Agent', 'my-plugin'), true);
  assert.equal(matchesSubagentAskRule(['Agent(my-plugin:*)'], 'Agent', 'my-plugin-other'), false);
  assert.equal(matchesSubagentAskRule(['Agent(Explore *)'], 'Agent', 'Explore'), true);
  assert.equal(matchesSubagentAskRule(['Agent(Explore *)'], 'Agent', 'Explore fast'), true);
  assert.equal(matchesSubagentAskRule(['Agent(Explore *)'], 'Agent', 'Explorer'), false);
  assert.equal(matchesSubagentAskRule(['Agent(*Explore*)'], 'Agent', 'deep-Explore-v2'), true);
  assert.equal(matchesSubagentAskRule(['Agent(code-*-review)'], 'Agent', 'code-security-review'), true);
  assert.equal(matchesSubagentAskRule(['Agent(code-*-review)'], 'Agent', 'code-review'), false);
  assert.equal(matchesSubagentAskRule(['Agent(Exp*)'], 'Agent', 'Explore'), true);
  const longName = `${'a'.repeat(110)}-target-suffix`;
  assert.equal(matchesSubagentAskRule([`Agent(${longName})`], 'Agent', longName), true);
  assert.equal(matchesSubagentAskRule(['Agent(*-target-suffix)'], 'Agent', longName), true);
  assert.equal(matchesSubagentAskRule(['Agent(Explore)'], 'Agent', 'general-purpose'), false);
  assert.equal(matchesSubagentAskRule(['Agent(Explore:*)'], 'Agent', 'general-purpose'), false);
  assert.equal(matchesSubagentAskRule(['Bash(rm *)'], 'Agent', 'Explore'), false);
  assert.equal(matchesSubagentAskRule(['Agent'], 'Bash', 'Explore'), false);
  assert.equal(matchesSubagentAskRule(null, 'Agent', 'Explore'), false);
});

await check('perm-shared: sanitizeSubagentDisplayText 剥除 ANSI/BiDi/控制符并保留换行与截断统计', () => {
  const { sanitizeSubagentDisplayText } = permShared;
  const esc = String.fromCharCode(27);
  const bidi = `${String.fromCharCode(0x202E)}spoof${String.fromCharCode(0x202C)}${String.fromCharCode(0x2066)}iso${String.fromCharCode(0x2069)}${String.fromCharCode(0x200F)}${String.fromCharCode(0x061C)}`;
  const raw = `${esc}[31mRED${esc}[0m\tline1\r\n${bidi}\u0007ok`;
  const keep = sanitizeSubagentDisplayText(raw, { preserveNewlines: true, maxChars: 100 });
  assert.equal(keep.text, 'RED\tline1\nspoofisook');
  assert.equal(keep.truncated, false);
  assert.equal(keep.totalChars, keep.text.length);

  const flat = sanitizeSubagentDisplayText(raw, { preserveNewlines: false, maxChars: 100 });
  assert.equal(flat.text, 'RED line1 spoofisook');

  const over = sanitizeSubagentDisplayText('A'.repeat(600), { preserveNewlines: false, maxChars: 500 });
  assert.equal(over.truncated, true);
  assert.equal(over.text.length, 500);
  assert.equal(over.totalChars, 600);
});

// ── 2. 偏好持久化 Fail-Closed / 损坏备份 / ENOENT 清缓存（独立 HOME 子进程真测） ──
await check('prefs: 默认关闭 false、起步损坏 Fail-Closed、全新后损坏保持 false、PUT 备份重建、不可读 500、ENOENT 清缓存与变更钩子', () => {
  const home = makeTempDir('cgui-r344-unit-prefs-');
  const homeCorruptBoot = makeTempDir('cgui-r344-unit-prefs-corrupt-boot-');
  try {
    // 独立子进程 A：起步即面对损坏 prefs.json（从未成功读取过）→ Fail-Closed 返回 true
    const bootScript = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { readSubagentSpawnApprovalSync, SUBAGENT_SPAWN_APPROVAL_DEFAULT } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'server/routes/prefs.js')).href)};

      assert.equal(SUBAGENT_SPAWN_APPROVAL_DEFAULT, false);
      const guiDir = path.join(process.env.HOME, '.claude-gui');
      fs.mkdirSync(guiDir, { recursive: true });
      fs.writeFileSync(path.join(guiDir, 'prefs.json'), '{"subagentSpawnApproval": false, broken', 'utf8');
      assert.equal(readSubagentSpawnApprovalSync(), true, '起步即损坏必须 Fail-Closed 返回 true');
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', bootScript], {
      env: { ...process.env, HOME: homeCorruptBoot, USERPROFILE: homeCorruptBoot },
      stdio: 'pipe',
    });

    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import http from 'node:http';
      import express from 'express';
      import prefsRouter, { readSubagentSpawnApprovalSync, registerSubagentApprovalChangedHook, SUBAGENT_SPAWN_APPROVAL_DEFAULT } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'server/routes/prefs.js')).href)};

      assert.equal(SUBAGENT_SPAWN_APPROVAL_DEFAULT, false);
      const guiDir = path.join(process.env.HOME, '.claude-gui');
      const prefsPath = path.join(guiDir, 'prefs.json');
      fs.mkdirSync(guiDir, { recursive: true });

      const hookCalls = [];
      const unsub = registerSubagentApprovalChangedHook((v) => hookCalls.push(v));

      // 1) 文件不存在 → 默认 false 且确立 lastGood = false
      assert.equal(readSubagentSpawnApprovalSync(), false);

      // 2) 已有 lastGood = false 后写入损坏 JSON → 保持 lastGood = false
      const badRaw = '{"subagentSpawnApproval": true, broken';
      fs.writeFileSync(prefsPath, badRaw, 'utf8');
      assert.equal(readSubagentSpawnApprovalSync(), false, '全新建立 lastGood=false 后遇损坏应保持 false');

      const app = express();
      app.use(express.json());
      app.use('/api', prefsRouter);
      const srv = http.createServer(app);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const port = srv.address().port;
      const req = async (method, p, body) => {
        const r = await fetch('http://127.0.0.1:' + port + p, {
          method,
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, body: await r.json(), headers: r.headers };
      };

      try {
        // 3) 损坏态 PUT false → 备份 corrupt 并重建生效，触发钩子
        const pFix = await req('PUT', '/api/prefs/subagent-spawn-approval', { enabled: false });
        assert.equal(pFix.status, 200);
        assert.deepEqual(pFix.body, { ok: true, enabled: false });
        assert.deepEqual(hookCalls, [false]);
        const backups = fs.readdirSync(guiDir).filter((n) => n.startsWith('prefs.json.corrupt'));
        assert.ok(backups.length >= 1, '损坏写入必须保留备份');
        assert.equal(fs.readFileSync(path.join(guiDir, backups[0]), 'utf8'), badRaw);
        assert.equal(readSubagentSpawnApprovalSync(), false);

        // 4) BOM + 缺键 / 非布尔 → 默认 false；严格布尔 true → true
        fs.writeFileSync(prefsPath, '\\uFEFF{"other":1}', 'utf8');
        assert.equal(readSubagentSpawnApprovalSync(), false);
        fs.writeFileSync(prefsPath, '{"subagentSpawnApproval":"true"}', 'utf8');
        assert.equal(readSubagentSpawnApprovalSync(), false);
        fs.writeFileSync(prefsPath, '{"subagentSpawnApproval":1}', 'utf8');
        assert.equal(readSubagentSpawnApprovalSync(), false);
        fs.writeFileSync(prefsPath, '{"subagentSpawnApproval":true}', 'utf8');
        assert.equal(readSubagentSpawnApprovalSync(), true);

        // 5) PUT true 后立即模拟不可读 → 读保持 lastGood(true)，PUT false 返 500 不覆盖盘面
        const pOn = await req('PUT', '/api/prefs/subagent-spawn-approval', { enabled: true });
        assert.equal(pOn.status, 200);
        assert.equal(readSubagentSpawnApprovalSync(), true);
        if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
          const snap = fs.readFileSync(prefsPath, 'utf8');
          fs.chmodSync(prefsPath, 0o000);
          try {
            assert.equal(readSubagentSpawnApprovalSync(), true, 'PUT true 后瞬时不可读须保持 lastGood=true');
            const pFail = await req('PUT', '/api/prefs/subagent-spawn-approval', { enabled: false });
            assert.equal(pFail.status, 500);
            assert.equal(pFail.body.code, 'STORAGE_WRITE_FAILED');
          } finally {
            fs.chmodSync(prefsPath, 0o644);
          }
          assert.equal(fs.readFileSync(prefsPath, 'utf8'), snap, '500 后盘面必须逐字节不变');
        }

        // 6) 删除 prefs.json 恢复不存在态 → 立即清缓存重置 lastGood=false 回默认 false
        fs.unlinkSync(prefsPath);
        assert.equal(readSubagentSpawnApprovalSync(), false);
        const gAfterDel = await req('GET', '/api/prefs/subagent-spawn-approval');
        assert.deepEqual(gAfterDel.body, { enabled: false });
        assert.match(String(gAfterDel.headers.get('cache-control') || ''), /no-store/i);
      } finally {
        unsub();
        srv.close();
      }
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: 'pipe',
    });
  } finally {
    rmSafe(home);
    rmSafe(homeCorruptBoot);
  }
});

// ── 3. chat.js 逻辑：三层 permissions.ask、readTierModelsSync、epoch 代数、PreToolUse/canUseTool/rejudge ──
await check('chat: 三层 permissions.ask（含 CLAUDE_CONFIG_DIR 与损坏 Fail-Closed）与 readTierModelsSync 优先级', () => {
  const home = makeTempDir('cgui-r344-unit-chat-rules-');
  try {
    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import {
        hasExplicitSubagentAskRuleSync,
        readTierModelsSync,
      } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'server/routes/chat.js')).href)};

      const home = process.env.HOME;
      const customCfg = path.join(home, 'custom-claude-cfg');
      const ws = path.join(home, 'proj');
      const guiDir = path.join(home, '.claude-gui');
      fs.mkdirSync(customCfg, { recursive: true });
      fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
      fs.mkdirSync(guiDir, { recursive: true });
      process.env.CLAUDE_CONFIG_DIR = customCfg;

      // 无配置 → false
      assert.equal(hasExplicitSubagentAskRuleSync(ws, 'Agent', 'Explore'), false);

      // 用户级（CLAUDE_CONFIG_DIR）命中细粒度
      fs.writeFileSync(path.join(customCfg, 'settings.json'), JSON.stringify({
        permissions: { ask: ['Agent(Explore:*)'] },
        env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'env-opus-custom' },
      }));
      assert.equal(hasExplicitSubagentAskRuleSync(ws, 'Agent', 'Explore'), true);
      assert.equal(hasExplicitSubagentAskRuleSync(ws, 'Agent', 'general-purpose'), false);

      // readTierModelsSync：env 优先于 active provider tierModels，缺省回退 provider 或 null
      fs.writeFileSync(path.join(guiDir, 'active-provider.json'), JSON.stringify({ id: 'p1' }));
      fs.writeFileSync(path.join(guiDir, 'custom-providers.json'), JSON.stringify([
        { id: 'p1', tierModels: { opus: 'prov-opus', sonnet: 'prov-sonnet', haiku: 'prov-haiku' } },
      ]));
      const tiers = readTierModelsSync();
      assert.equal(tiers.opus, 'env-opus-custom', 'settings.json env 优先于 provider tierModels');
      assert.equal(tiers.sonnet, 'prov-sonnet', 'env 缺失回退 provider tierModels');
      assert.equal(tiers.haiku, 'prov-haiku');
      assert.equal(tiers.fable, null);

      // 项目级 settings.local.json 命中
      fs.writeFileSync(path.join(customCfg, 'settings.json'), JSON.stringify({ permissions: { ask: [] } }));
      fs.writeFileSync(path.join(ws, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { ask: ['Task(*:*)'] } }));
      assert.equal(hasExplicitSubagentAskRuleSync(ws, 'Agent', 'general-purpose'), true);

      // 损坏 JSON → Fail-Closed 返回 true
      fs.writeFileSync(path.join(ws, '.claude', 'settings.local.json'), '{corrupt json');
      assert.equal(hasExplicitSubagentAskRuleSync(ws, 'Agent', 'general-purpose'), true);

      // 非数组 permissions.ask → Fail-Closed 返回 true
      fs.writeFileSync(path.join(ws, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { ask: 'Agent' } }));
      assert.equal(hasExplicitSubagentAskRuleSync(ws, 'Agent', 'general-purpose'), true);

      // permissions.ask 含非字符串元素 → Fail-Closed 返回 true
      fs.writeFileSync(path.join(ws, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { ask: [123] } }));
      assert.equal(hasExplicitSubagentAskRuleSync(ws, 'Agent', 'general-purpose'), true);

      // 恢复空规则后校验非绝对 cwd → Fail-Closed 返回 true
      fs.writeFileSync(path.join(ws, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { ask: [] } }));
      assert.equal(hasExplicitSubagentAskRuleSync('relative/project/dir', 'Agent', 'general-purpose'), true);

      // 相对 CLAUDE_CONFIG_DIR → Fail-Closed 返回 true
      process.env.CLAUDE_CONFIG_DIR = 'relative-claude-dir';
      assert.equal(hasExplicitSubagentAskRuleSync(ws, 'Agent', 'general-purpose'), true);
      process.env.CLAUDE_CONFIG_DIR = customCfg;
      assert.equal(hasExplicitSubagentAskRuleSync(ws, 'Agent', 'general-purpose'), false);
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: 'pipe',
    });
  } finally {
    rmSafe(home);
  }
});

await check('chat: subagentBypassEpoch 代数逻辑、PreToolUse 交叉 ask 规则、canUseTool fork/改模/signal 与 rejudgePendingForMode', () => {
  const home = makeTempDir('cgui-r344-unit-chat-flow-');
  try {
    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import {
        clearAllSubagentSessionBypass,
        clearSubagentSessionBypass,
        getSubagentBypassEpoch,
        grantSubagentSessionBypass,
        isSubagentBypassed,
        makeCanUseTool,
        makePreToolUseHook,
        migrateDraftSubagentBypass,
        rejudgePendingForMode,
      } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'server/routes/chat.js')).href)};
      import { requestPermission } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'server/routes/permissions.js')).href)};

      const home = process.env.HOME;
      const ws = path.join(home, 'ws');
      const guiDir = path.join(home, '.claude-gui');
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.mkdirSync(guiDir, { recursive: true });
      fs.mkdirSync(ws, { recursive: true });

      const mkSlot = (extra = {}) => ({
        sessionId: 'sid-hook-1',
        cwd: ws,
        guiMode: 'default',
        effectiveMode: 'default',
        currentModel: 'claude-sonnet-4-6',
        headless: false,
        internalGuard: null,
        thirdPartyProvider: false,
        sessionAutoAllow: null,
        listeners: new Set(),
        earlyLines: [],
        history: [],
        ...extra,
      });

      // 0) r358 默认关闭态（无 prefs.json）：普通 Agent 直放，但命中 permissions.ask(isRuleAsk) 仍弹审批卡且 allowSessionBypass=false
      for (const m of ['default', 'acceptEdits', 'bypassPermissions']) {
        const sDef = mkSlot({ guiMode: m, effectiveMode: m, sessionId: 'sid-default-off-' + m });
        const oDef = await makePreToolUseHook(sDef)({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose' } }, 'tu-def-' + m, {});
        assert.equal(oDef?.continue, true, '默认关闭态下 ' + m + ' 应直接放行普通子代理');
      }
      {
        const { default: permRouterDef } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'server/routes/permissions.js')).href)});
        const { default: expressDef } = await import('express');
        const { default: httpDef } = await import('node:http');
        const appDef = expressDef();
        appDef.use(expressDef.json());
        appDef.use('/api', permRouterDef);
        const srvDef = httpDef.createServer(appDef);
        await new Promise((r) => srvDef.listen(0, '127.0.0.1', r));
        const portDef = srvDef.address().port;
        try {
          const cutDef = makeCanUseTool(mkSlot({ sessionId: 'sid-def-rule-ask', guiMode: 'default', effectiveMode: 'default' }));
          const pDefRule = cutDef('Agent', { subagent_type: 'Explore', prompt: 'scan' }, { decisionReasonType: 'rule', toolUseID: 'tu-def-rule' });
          const itemsDef = (await (await fetch('http://127.0.0.1:' + portDef + '/api/permissions/pending')).json()).items;
          const ruleCard = itemsDef.find((x) => x.sessionId === 'sid-def-rule-ask');
          assert.ok(ruleCard && ruleCard.kind === 'subagent_spawn', '默认关闭态命中 permissions.ask 仍须弹 subagent_spawn 审批卡');
          assert.equal(ruleCard.allowSessionBypass, false, '命中 permissions.ask 须禁止本会话免询问');
          await fetch('http://127.0.0.1:' + portDef + '/api/permissions/respond/' + ruleCard.id, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CGUI-Nonce': ruleCard.nonce },
            body: JSON.stringify({ decision: 'allow', userConfirmed: true }),
          });
          assert.equal((await pDefRule).behavior, 'allow');
        } finally {
          srvDef.close();
        }
      }

      // 显式开启全局总开关以验证完整 r344 审批流
      fs.writeFileSync(path.join(guiDir, 'prefs.json'), JSON.stringify({ subagentSpawnApproval: true }), 'utf8');

      // 1) 代数隔离与 draft 迁移
      clearAllSubagentSessionBypass();
      const ep0 = getSubagentBypassEpoch();
      const draftSlot = { sessionId: null, cwd: ws };
      grantSubagentSessionBypass(draftSlot);
      assert.equal(isSubagentBypassed(draftSlot), true);

      // 模拟开关翻转推进代数 → draft 豁免立即失效，迁移也不会写入 Map
      clearAllSubagentSessionBypass();
      assert.equal(getSubagentBypassEpoch(), ep0 + 1);
      assert.equal(isSubagentBypassed(draftSlot), false);
      migrateDraftSubagentBypass(draftSlot, 'sid-draft-stale');
      assert.equal(isSubagentBypassed({ sessionId: 'sid-draft-stale' }), false);

      // 同代数 draft 迁移成功
      const draftFresh = { sessionId: null, cwd: ws };
      grantSubagentSessionBypass(draftFresh);
      migrateDraftSubagentBypass(draftFresh, 'sid-draft-fresh');
      assert.equal(isSubagentBypassed({ sessionId: 'sid-draft-fresh' }), true);
      clearSubagentSessionBypass('sid-draft-fresh');
      assert.equal(isSubagentBypassed({ sessionId: 'sid-draft-fresh' }), false);

      // 2) PreToolUse：6 模式 + dontAsk 直拒 + 交叉 ask 规则 + headless/internalGuard 豁免
      fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
        permissions: { ask: ['Agent(Explore)'] },
      }));
      const delivered = [];

      // dontAsk → deny
      const dontSlot = mkSlot({ guiMode: 'dontAsk', effectiveMode: 'dontAsk' });
      const dontOut = await makePreToolUseHook(dontSlot)({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose' } }, 'tu-1', {});
      assert.equal(dontOut?.hookSpecificOutput?.permissionDecision, 'deny');

      // bypassPermissions / plan / auto / acceptEdits / default → ask
      for (const m of ['default', 'acceptEdits', 'bypassPermissions', 'auto', 'plan']) {
        const s = mkSlot({ guiMode: m, effectiveMode: m, sessionId: 'sid-mode-' + m });
        const o = await makePreToolUseHook(s)({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose' } }, 'tu-' + m, {});
        assert.equal(o?.hookSpecificOutput?.permissionDecision, 'ask', m + ' 应返回 ask');
      }

      // 交叉场景：对 general-purpose 授予本会话免询问后，general-purpose 不再被子代理门控 ask，但 Explore 仍返回 ask
      const crossSlot = mkSlot({ sessionId: 'sid-cross', guiMode: 'default' });
      grantSubagentSessionBypass(crossSlot);
      const gpOut = await makePreToolUseHook(crossSlot)({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose' } }, 'tu-gp', {});
      assert.equal(gpOut?.continue, true, '已豁免的普通子代理不再由子代理门控返 ask');
      const expOut = await makePreToolUseHook(crossSlot)({ tool_name: 'Agent', tool_input: { subagent_type: 'Explore' } }, 'tu-exp', {});
      assert.equal(expOut?.hookSpecificOutput?.permissionDecision, 'ask', '命中 permissions.ask 的 Explore 必须仍返 ask');

      // headless 豁免
      const headSlot = mkSlot({ headless: true, guiMode: 'bypassPermissions' });
      const headOut = await makePreToolUseHook(headSlot)({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose' } }, 'tu-hl', {});
      assert.equal(headOut?.continue, true);

      // internalGuard：主线程（无 agent_id/agentID）走白名单不弹卡，被唤醒子代理（带 agent_id/agentID）嵌套派生仍受 r344 门控与 dontAsk 约束
      const internalGuard = { kind: 'subagent-followup', allowedTool: 'Agent', expectedResume: 'agent-1', used: false };
      const igSlotDefault = mkSlot({ sessionId: 'sid-ig-1', guiMode: 'default', internalGuard });
      const igSubHookOut = await makePreToolUseHook(igSlotDefault)(
        { tool_name: 'Agent', agent_id: 'awakened-agent-1', tool_input: { subagent_type: 'Explore' } },
        'tu-ig-sub-1',
        {},
      );
      assert.equal(igSubHookOut?.hookSpecificOutput?.permissionDecision, 'ask', '被唤醒子代理嵌套派发须触发 r344 ask');

      const igSlotDont = mkSlot({ sessionId: 'sid-ig-2', guiMode: 'dontAsk', effectiveMode: 'dontAsk', internalGuard });
      const igSubDontHook = await makePreToolUseHook(igSlotDont)(
        { tool_name: 'Agent', agent_id: 'awakened-agent-2', tool_input: { subagent_type: 'Explore' } },
        'tu-ig-sub-2',
        {},
      );
      assert.equal(igSubDontHook?.hookSpecificOutput?.permissionDecision, 'deny', '被唤醒子代理在 dontAsk 下须直接拒绝');

      const igSubDontCut = await makeCanUseTool(igSlotDont)(
        'Agent',
        { subagent_type: 'Explore', prompt: 'nested' },
        { agentID: 'awakened-agent-2', decisionReasonType: 'hook', toolUseID: 'tu-ig-cut-dont' },
      );
      assert.equal(igSubDontCut.behavior, 'deny', 'canUseTool 侧被唤醒子代理在 dontAsk 下须直接拒绝');

      // 超长 subagent_type（>100 字符）匹配 permissions.ask 不被 100 字截断破坏
      const longSubType = 'x'.repeat(110) + '-secret-suffix';
      fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
        permissions: { ask: ['Agent(*-secret-suffix)', 'Agent(Explore)'] },
      }));
      const longRuleOut = await makePreToolUseHook(crossSlot)(
        { tool_name: 'Agent', tool_input: { subagent_type: longSubType } },
        'tu-long-rule',
        {},
      );
      assert.equal(longRuleOut?.hookSpecificOutput?.permissionDecision, 'ask', '超长 subagent_type 命中后缀 ask 规则不可因 100 字截断漏判');

      // 3) rejudgePendingForMode：subagent_spawn 仅切 dontAsk 时 deny，其余全留卡
      const fakeCard = { kind: 'subagent_spawn', toolName: 'Agent', requireUserConfirmed: true };
      assert.equal(rejudgePendingForMode('dontAsk', fakeCard)?.decision, 'deny');
      for (const m of ['bypassPermissions', 'acceptEdits', 'default', 'auto', 'plan']) {
        assert.equal(rejudgePendingForMode(m, fakeCard), null, '切至 ' + m + ' 必须留卡等人');
      }

      // 4) requestPermission signal 已中止入口直拒、挂起期间 abort 立即撤卡
      const preCtrl = new AbortController();
      preCtrl.abort();
      const preRes = await requestPermission({
        kind: 'subagent_spawn', toolName: 'Agent', toolInput: {}, sessionId: 'sid-sig-1', signal: preCtrl.signal,
      });
      assert.equal(preRes.decision, 'deny');

      const liveCtrl = new AbortController();
      const liveP = requestPermission({
        kind: 'subagent_spawn', toolName: 'Agent', toolInput: {}, sessionId: 'sid-sig-2', signal: liveCtrl.signal,
      });
      liveCtrl.abort();
      const liveRes = await liveP;
      assert.equal(liveRes.decision, 'timeout');

      // 5) makeCanUseTool：dontAsk 与 headless 兜底拒绝；常规卡改模/去重 prompt 与 fork 锁定
      const cutDont = makeCanUseTool(mkSlot({ guiMode: 'dontAsk', effectiveMode: 'dontAsk' }));
      const resDont = await cutDont('Agent', { subagent_type: 'Explore', prompt: 'x' }, { decisionReasonType: 'hook', toolUseID: 'tu-cd' });
      assert.equal(resDont.behavior, 'deny');

      const cutHl = makeCanUseTool(mkSlot({ headless: true }));
      const resHl = await cutHl('Agent', { subagent_type: 'Explore', prompt: 'x' }, { decisionReasonType: 'hook', toolUseID: 'tu-hl2' });
      assert.equal(resHl.behavior, 'deny');

      // 通过本地 express 挂载 permissionsRouter 真走 makeCanUseTool 的完整审批往返（fork 锁定 + 超长 prompt 脱重 + tier 覆写 + inherit 删键）
      const { default: permRouter } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'server/routes/permissions.js')).href)});
      const { default: express } = await import('express');
      const { default: http } = await import('node:http');
      const app = express();
      app.use(express.json());
      app.use('/api', permRouter);
      const srv = http.createServer(app);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const port = srv.address().port;
      try {
        const listPending = async () => (await (await fetch('http://127.0.0.1:' + port + '/api/permissions/pending')).json()).items;
        const replyCard = async (card, body) => fetch('http://127.0.0.1:' + port + '/api/permissions/respond/' + card.id, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CGUI-Nonce': card.nonce },
          body: JSON.stringify(body),
        });

        // 5a) 超长 prompt 下发 toolInput 剔除 prompt，但批准改选 opus 后传回 CLI 的 updatedInput 保留完整 prompt 与 model:'opus'
        const hugePrompt = 'HEAD_' + 'X'.repeat(35000) + '_TAIL';
        const cutNormal = makeCanUseTool(mkSlot({ sessionId: 'sid-cut-normal', guiMode: 'plan', effectiveMode: 'plan' }));
        const pNormal = cutNormal('Agent', { subagent_type: 'general-purpose', description: '长指令', prompt: hugePrompt, model: 'haiku' }, { decisionReasonType: 'hook', toolUseID: 'tu-norm' });
        const normCard = (await listPending()).find((x) => x.sessionId === 'sid-cut-normal');
        assert.ok(normCard);
        assert.equal(Object.prototype.hasOwnProperty.call(normCard.toolInput, 'prompt'), false, '下发 toolInput 不得重复携带 prompt');
        assert.equal(normCard.subagentMeta.promptTruncated, true);
        assert.equal(normCard.subagentMeta.promptTotalChars, hugePrompt.length);
        assert.equal(normCard.subagentMeta.prompt.length, 32768);
        assert.equal((await replyCard(normCard, { decision: 'allow', userConfirmed: true, subagentModel: 'opus' })).status, 200);
        const outNormal = await pNormal;
        assert.equal(outNormal.behavior, 'allow');
        assert.equal(outNormal.updatedInput.model, 'opus');
        assert.equal(outNormal.updatedInput.prompt, hugePrompt, '传回 CLI 必须保留完整原始 prompt');

        // 5b) subagentModel: null 删除 model 键恢复跟随默认
        const pInherit = cutNormal('Agent', { subagent_type: 'general-purpose', prompt: 'p', model: 'haiku' }, { decisionReasonType: 'hook', toolUseID: 'tu-inh' });
        const inhCard = (await listPending()).find((x) => x.sessionId === 'sid-cut-normal');
        assert.equal((await replyCard(inhCard, { decision: 'allow', userConfirmed: true, subagentModel: null })).status, 200);
        const outInherit = await pInherit;
        assert.equal(outInherit.behavior, 'allow');
        assert.equal(Object.prototype.hasOwnProperty.call(outInherit.updatedInput, 'model'), false, 'subagentModel:null 须删除 model 键');

        // 5c) fork 类型 modelEditable=false，即使传 subagentModel:'opus' 也忽略覆写
        const pFork = cutNormal('Agent', { subagent_type: 'fork', prompt: 'fork task' }, { decisionReasonType: 'hook', toolUseID: 'tu-fork' });
        const forkCard = (await listPending()).find((x) => x.sessionId === 'sid-cut-normal');
        assert.equal(forkCard.subagentMeta.modelEditable, false);
        assert.equal((await replyCard(forkCard, { decision: 'allow', userConfirmed: true, subagentModel: 'opus' })).status, 200);
        const outFork = await pFork;
        assert.equal(outFork.behavior, 'allow');
        assert.equal(Object.prototype.hasOwnProperty.call(outFork.updatedInput, 'model'), false, 'fork 类型必须忽略模型覆写');

        // 5d) 非 byUser 系统拒绝（如 signal 中止）直接返回系统 reason，不误拼「用户拒绝…修改意见：」前缀
        const sysCtrl = new AbortController();
        const pSysAbort = cutNormal('Agent', { subagent_type: 'general-purpose', prompt: 'abort me' }, { decisionReasonType: 'hook', toolUseID: 'tu-sys-abort', signal: sysCtrl.signal });
        const abortCard = (await listPending()).find((x) => x.sessionId === 'sid-cut-normal');
        assert.ok(abortCard);
        sysCtrl.abort();
        const outSysAbort = await pSysAbort;
        assert.equal(outSysAbort.behavior, 'deny');
        assert.equal(outSysAbort.message, '请求已被发起方取消');
        assert.equal(outSysAbort.message.includes('修改意见：'), false);

        // 5e) 被唤醒子代理（slot.internalGuard + opts.agentID 非空）在 canUseTool 正常弹专属子代理卡
        const cutIgSub = makeCanUseTool(mkSlot({ sessionId: 'sid-ig-card', guiMode: 'default', internalGuard }));
        const pIgCard = cutIgSub('Agent', { subagent_type: 'general-purpose', description: 'nested', prompt: 'run nested' }, { agentID: 'parent-sub-99', decisionReasonType: 'hook', toolUseID: 'tu-ig-card' });
        const igCard = (await listPending()).find((x) => x.sessionId === 'sid-ig-card');
        assert.ok(igCard && igCard.kind === 'subagent_spawn', '被唤醒子代理嵌套调用须弹出 subagent_spawn 审批卡');
        assert.equal(igCard.subagentMeta.nestedParentAgentId, 'parent-sub-99');
        assert.equal((await replyCard(igCard, { decision: 'deny', userConfirmed: true, reason: '暂不嵌套' })).status, 200);
        const outIgCard = await pIgCard;
        assert.equal(outIgCard.behavior, 'deny');
        assert.equal(outIgCard.message, '用户拒绝派出该子代理。修改意见：暂不嵌套');
      } finally {
        srv.close();
      }
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: '' },
      stdio: 'pipe',
    });
  } finally {
    rmSafe(home);
  }
});

// ── 4. permissions.js 应答窄字段、特权屏蔽、空归属跳过补扫与公网隧道门禁 ─────────
await check('permissions & local-only-gate: 应答校验、特权字段屏蔽、同会话/空归属补扫保护与公网分级门禁', async () => {
  const { default: permRouter, requestPermission } = await import(
    pathToFileURL(path.join(ROOT, 'server/routes/permissions.js')).href
  );
  const { checkPermissionRespondScopeBody, checkSubagentReadonlyReasonScope } = await import(
    pathToFileURL(path.join(ROOT, 'server/services/local-only-gate.js')).href
  );
  const { setActiveManagedTunnel } = await import(
    pathToFileURL(path.join(ROOT, 'server/services/auth.js')).href
  );

  const app = express();
  app.use(express.json());
  app.use('/api', permRouter);
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const post = async (p, body, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  const getPending = async () => {
    const r = await fetch(`http://127.0.0.1:${port}/api/permissions/pending`);
    return (await r.json()).items;
  };

  try {
    // 1) 窄字段校验 + 特权屏蔽 + 合法改模
    const p1 = requestPermission({
      kind: 'subagent_spawn',
      toolName: 'Agent',
      toolInput: { subagent_type: 'Explore' },
      sessionId: 'sid-p1',
      requireUserConfirmed: true,
      noAlways: true,
      allowSessionBypass: false,
      subagentMeta: { subagentType: 'Explore', modelEditable: true },
    });
    const card1 = (await getPending()).find((x) => x.sessionId === 'sid-p1');
    assert.ok(card1);

    // 错 nonce → 403
    assert.equal((await post(`/api/permissions/respond/${card1.id}`, { decision: 'allow', userConfirmed: true }, { 'X-CGUI-Nonce': 'bad' })).status, 403);
    // 缺 userConfirmed → 409 USER_CONFIRM_REQUIRED
    const rNoConfirm = await post(`/api/permissions/respond/${card1.id}`, { decision: 'allow' }, { 'X-CGUI-Nonce': card1.nonce });
    assert.equal(rNoConfirm.status, 409);
    assert.equal(rNoConfirm.body.code, 'USER_CONFIRM_REQUIRED');
    // 非法 decision → 400 INVALID_DECISION
    const rBadDec = await post(`/api/permissions/respond/${card1.id}`, { decision: 'maybe', userConfirmed: true }, { 'X-CGUI-Nonce': card1.nonce });
    assert.equal(rBadDec.status, 400);
    assert.equal(rBadDec.body.code, 'INVALID_DECISION');
    // 非法模型 → 400 INVALID_SUBAGENT_MODEL
    const rBadMod = await post(`/api/permissions/respond/${card1.id}`, { decision: 'allow', userConfirmed: true, subagentModel: 'claude-opus-4-6' }, { 'X-CGUI-Nonce': card1.nonce });
    assert.equal(rBadMod.status, 400);
    assert.equal(rBadMod.body.code, 'INVALID_SUBAGENT_MODEL');
    // allowSessionBypass=false 时传 sessionBypassSubagent:true → 409 SESSION_BYPASS_NOT_ALLOWED
    const rNoBypass = await post(`/api/permissions/respond/${card1.id}`, { decision: 'allow', userConfirmed: true, sessionBypassSubagent: true }, { 'X-CGUI-Nonce': card1.nonce });
    assert.equal(rNoBypass.status, 409);
    assert.equal(rNoBypass.body.code, 'SESSION_BYPASS_NOT_ALLOWED');

    // 合法 allow 带特权伪造字段 + subagentModel: null → 屏蔽特权字段、回传 inherit
    const rOk = await post(
      `/api/permissions/respond/${card1.id}`,
      {
        decision: 'allow',
        userConfirmed: true,
        subagentModel: null,
        always: true,
        updatedInput: { prompt: 'hacked' },
        updatedPermissions: [{ type: 'addRules' }],
        authorizeDir: 'permanent',
      },
      { 'X-CGUI-Nonce': card1.nonce },
    );
    assert.equal(rOk.status, 200);
    const out1 = await p1;
    assert.equal(out1.decision, 'allow');
    assert.deepEqual(out1.subagentModelChoice, { ok: true, mode: 'inherit' });
    assert.equal(out1.always, undefined);
    assert.equal(out1.updatedInput, undefined);
    assert.equal(out1.authorizeDir, undefined);

    // 2) deny 纯空白 reason 归一为无 reason；带控制符/BiDi 的 reason 被清洗
    const pDeny = requestPermission({
      kind: 'subagent_spawn',
      toolName: 'Agent',
      toolInput: {},
      sessionId: 'sid-pdeny',
      requireUserConfirmed: true,
      allowSessionBypass: true,
    });
    const cardDeny = (await getPending()).find((x) => x.sessionId === 'sid-pdeny');
    const rDeny = await post(
      `/api/permissions/respond/${cardDeny.id}`,
      { decision: 'deny', userConfirmed: true, reason: `  \t\n ${String.fromCharCode(0x202E)} ` },
      { 'X-CGUI-Nonce': cardDeny.nonce },
    );
    assert.equal(rDeny.status, 200);
    assert.equal((await pDeny).reason, undefined, '纯空白+控制符 reason 应归一为 undefined');

    // 3) 空 sessionId + 空/纯空白 procId 时 sessionBypassSubagent 绝不补扫其他孤儿卡
    const pOrph1 = requestPermission({
      kind: 'subagent_spawn', toolName: 'Agent', toolInput: {}, sessionId: '   ', procId: '  ',
      requireUserConfirmed: true, allowSessionBypass: true,
    });
    const pOrph2 = requestPermission({
      kind: 'subagent_spawn', toolName: 'Agent', toolInput: {}, sessionId: null, procId: null,
      requireUserConfirmed: true, allowSessionBypass: true,
    });
    const orphs = (await getPending()).filter((x) => x.kind === 'subagent_spawn');
    assert.equal(orphs.length, 2);
    const rOrph = await post(
      `/api/permissions/respond/${orphs[0].id}`,
      { decision: 'allow', userConfirmed: true, sessionBypassSubagent: true },
      { 'X-CGUI-Nonce': orphs[0].nonce },
    );
    assert.equal(rOrph.status, 200);
    await pOrph1;
    const stillPending = await getPending();
    assert.ok(stillPending.some((x) => x.id === orphs[1].id), '无有效 sessionId 与 procId 时不得补扫其他孤儿卡');
    await post(`/api/permissions/respond/${orphs[1].id}`, { decision: 'deny', userConfirmed: true }, { 'X-CGUI-Nonce': orphs[1].nonce });
    await pOrph2;

    // 4) 公网托管分级门禁：standard / readonly-approve 精准拦截且不误拦普通卡
    const mkMockRes = () => {
      const state = { status: 200, json: null, headers: {} };
      return {
        state,
        setHeader(k, v) { state.headers[k] = v; },
        status(code) { state.status = code; return this; },
        json(obj) { state.json = obj; return this; },
      };
    };
    const mkTunnelReq = (hostname, body) => ({
      method: 'POST',
      originalUrl: '/api/permissions/respond/test-id',
      normalizedPath: '/api/permissions/respond/test-id',
      body,
      headers: {
        host: hostname,
        'cf-ray': 'r344-unit-HKG',
        'cf-connecting-ip': '203.0.113.55',
        'cf-visitor': JSON.stringify({ scheme: 'https' }),
      },
      socket: { remoteAddress: '127.0.0.1' },
      get(k) { return this.headers[k.toLowerCase()]; },
    });

    try {
      setActiveManagedTunnel({ hostname: 'unit-std.trycloudflare.com', accessProfile: 'standard' });
      const resStd = mkMockRes();
      assert.equal(checkPermissionRespondScopeBody(mkTunnelReq('unit-std.trycloudflare.com', { decision: 'allow', sessionBypassSubagent: true }), resStd), false);
      assert.equal(resStd.state.status, 403);
      assert.equal(resStd.state.json?.code, 'TUNNEL_SCOPE_RESTRICTED');

      // standard 档允许普通单次改模
      const resStdOk = mkMockRes();
      assert.equal(checkPermissionRespondScopeBody(mkTunnelReq('unit-std.trycloudflare.com', { decision: 'allow', subagentModel: 'opus' }), resStdOk), true);

      setActiveManagedTunnel({ hostname: 'unit-ro.trycloudflare.com', accessProfile: 'readonly-approve' });
      for (const badBody of [
        { decision: 'allow', subagentModel: 'opus' },
        { decision: 'allow', subagentModel: null },
        { decision: 'allow', subagentModel: '' },
        { decision: 'allow', sessionBypassSubagent: true },
      ]) {
        const rr = mkMockRes();
        assert.equal(checkPermissionRespondScopeBody(mkTunnelReq('unit-ro.trycloudflare.com', badBody), rr), false);
        assert.equal(rr.state.status, 403);
        assert.equal(rr.state.json?.code, 'TUNNEL_SCOPE_RESTRICTED');
      }

      // readonly-approve 下普通卡（PlanReviewCard/AskQuestionCard）带 reason 不被 checkPermissionRespondScopeBody 拦
      const resPlanCancel = mkMockRes();
      assert.equal(checkPermissionRespondScopeBody(mkTunnelReq('unit-ro.trycloudflare.com', { decision: 'deny', reason: '用户取消计划' }), resPlanCancel), true);

      // readonly-approve 下子代理卡专属 reason 守卫拦截非空与非字符串 reason，放行空/空白 reason
      const resSubReason = mkMockRes();
      assert.equal(checkSubagentReadonlyReasonScope(mkTunnelReq('unit-ro.trycloudflare.com', { decision: 'deny', reason: '改一下提示词' }), resSubReason), false);
      assert.equal(resSubReason.state.status, 403);
      assert.equal(resSubReason.state.json?.code, 'TUNNEL_SCOPE_RESTRICTED');

      const resSubReasonNum = mkMockRes();
      assert.equal(checkSubagentReadonlyReasonScope(mkTunnelReq('unit-ro.trycloudflare.com', { decision: 'deny', reason: 123 }), resSubReasonNum), false);
      assert.equal(resSubReasonNum.state.status, 403);

      const resSubReasonEmpty = mkMockRes();
      assert.equal(checkSubagentReadonlyReasonScope(mkTunnelReq('unit-ro.trycloudflare.com', { decision: 'deny', reason: '   ' }), resSubReasonEmpty), true);
    } finally {
      setActiveManagedTunnel(null);
    }
  } finally {
    srv.close();
  }
});

// ── 5. 前端 useWebSocket.js 403 TUNNEL_SCOPE_RESTRICTED 与 nonce 403 分流白盒验证 ──
await check('useWebSocket: 403 TUNNEL_SCOPE_RESTRICTED 保留挂起卡、不重试且返 terminal:false，普通 nonce 403 照常撤卡', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { pathToFileURL } from 'node:url';
    import path from 'node:path';

    // 最小浏览器环境替身（供纯 ESM 导入 useWebSocket.js 与 sessionStore.js）
    const lsMap = new Map();
    globalThis.localStorage = {
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => { lsMap.set(k, String(v)); },
      removeItem: (k) => { lsMap.delete(k); },
    };
    globalThis.window = {
      location: { protocol: 'http:', host: '127.0.0.1:6777' },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
    };
    globalThis.document = {
      documentElement: { style: { setProperty() {} }, dataset: {}, classList: { toggle() {}, add() {}, remove() {} } },
      visibilityState: 'visible',
      hasFocus: () => true,
      addEventListener() {},
      removeEventListener() {},
    };

    const { useStore } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'client/src/stores/sessionStore.js')).href)});
    const { respondPermission, respondPermissionDetailed } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'client/src/hooks/useWebSocket.js')).href)});

    let fetchCalls = 0;
    let nextResp = { status: 200, body: { ok: true } };
    globalThis.fetch = async () => {
      fetchCalls += 1;
      const cur = nextResp;
      return {
        ok: cur.status >= 200 && cur.status < 300,
        status: cur.status,
        json: async () => cur.body,
      };
    };

    // 1) detailed 分支遇 403 TUNNEL_SCOPE_RESTRICTED：不删卡、terminal=false、透传错误
    useStore.getState().addPendingPermission({ id: 'card-ro-1', kind: 'subagent_spawn', nonce: 'n-1' });
    nextResp = { status: 403, body: { ok: false, code: 'TUNNEL_SCOPE_RESTRICTED', error: '只读模式禁止修改模型' } };
    fetchCalls = 0;
    const rDetScope = await respondPermissionDetailed('card-ro-1', { decision: 'allow', userConfirmed: true, subagentModel: 'opus', nonce: 'n-1' });
    assert.equal(fetchCalls, 1);
    assert.equal(rDetScope.ok, false);
    assert.equal(rDetScope.status, 403);
    assert.equal(rDetScope.terminal, false);
    assert.equal(rDetScope.body?.code, 'TUNNEL_SCOPE_RESTRICTED');
    assert.equal(rDetScope.error, '只读模式禁止修改模型');
    assert.equal(useStore.getState().pendingPermissions.some((p) => p.id === 'card-ro-1'), true, 'TUNNEL_SCOPE_RESTRICTED 不可撤卡');

    // 2) 普通分支遇 403 TUNNEL_SCOPE_RESTRICTED：不删卡且不重试，直接返回 false
    fetchCalls = 0;
    const rNormScope = await respondPermission('card-ro-1', { decision: 'allow', userConfirmed: true, nonce: 'n-1' });
    assert.equal(fetchCalls, 1, '普通分支遇 TUNNEL_SCOPE_RESTRICTED 不可重试');
    assert.equal(rNormScope, false);
    assert.equal(useStore.getState().pendingPermissions.some((p) => p.id === 'card-ro-1'), true, '普通分支遇 TUNNEL_SCOPE_RESTRICTED 不可撤卡');

    // 3) detailed 分支遇普通 nonce 403：照常撤卡且 terminal=true
    nextResp = { status: 403, body: { error: 'nonce 无效或请求已过期' } };
    const rDetNonce = await respondPermissionDetailed('card-ro-1', { decision: 'allow', userConfirmed: true, nonce: 'bad' });
    assert.equal(rDetNonce.ok, false);
    assert.equal(rDetNonce.terminal, true);
    assert.equal(useStore.getState().pendingPermissions.some((p) => p.id === 'card-ro-1'), false, '普通 nonce 403 须撤卡');

    // 4) 普通分支遇普通 nonce 403：照常撤卡且不重试
    useStore.getState().addPendingPermission({ id: 'card-nonce-2', kind: 'subagent_spawn', nonce: 'n-2' });
    fetchCalls = 0;
    const rNormNonce = await respondPermission('card-nonce-2', { decision: 'allow', userConfirmed: true, nonce: 'bad' });
    assert.equal(fetchCalls, 1);
    assert.equal(rNormNonce, false);
    assert.equal(useStore.getState().pendingPermissions.some((p) => p.id === 'card-nonce-2'), false, '普通分支 nonce 403 须撤卡');
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env },
    stdio: 'pipe',
  });
});

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
