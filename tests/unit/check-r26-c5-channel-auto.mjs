#!/usr/bin/env node
// r26-C5【单测】:渠道可恢复「跟随安装方式」。
// 背景:PUT /claude-update-channel 原只接受 UPDATE_CHANNELS 成员,String(null||'') → 400,
// UI 一旦显式选过就永远回不去「跟随」。
// 验收点(PLAN C5):
//   ①writeUpdateChannel(null) 后 readUpdateChannel() === null 且 prefs.json 中无
//     updateChannel 键(删除而非写 null 哨兵);
//   ②非法值 'ftp' 仍 false;
//   ③路由级:PUT {channel:null} / {channel:'auto'} → {ok:true, channel:null} 且键被删;
//     PUT {channel:'ftp'} → 400;PUT {channel:'npm'} → 200 且键写入(回归);
//   ④前端哨兵:渠道选择器含「跟随安装方式(推荐)」选项,pickChannel 携带 null 发出。
// Run: node tests/unit/check-r26-c5-channel-auto.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmpHome, cleanupDirs, stopServer } from '../acceptance/r26/lib.mjs';

const TMP_HOME = makeTmpHome('c5-unit'); // version-check/prefs 顶层固化 prefs 路径,先隔离 HOME

try {
  const vc = await import('../../server/routes/version-check.js');
  const { writeUpdateChannel, readUpdateChannel } = vc;

  // 先写入一个显式渠道,再清 —— 覆盖「选过之后切回跟随」的完整链路
  assert.equal(await writeUpdateChannel('npm'), true, 'C5: 显式写入 npm 应成功');
  assert.equal(await readUpdateChannel(), 'npm', 'C5: 写入后能读回 npm');

  // ①writeUpdateChannel(null) → 删除语义
  assert.equal(await writeUpdateChannel(null), true, 'C5: writeUpdateChannel(null) 应成功(清除语义)');
  assert.equal(await readUpdateChannel(), null, 'C5: 清除后 readUpdateChannel 必须回 null(跟随)');
  let raw = JSON.parse(readFileSync(join(TMP_HOME, '.claude-gui', 'prefs.json'), 'utf8'));
  assert.ok(!('updateChannel' in raw), 'C5: 必须是删除键而非写 null(prefs.json 不留 updateChannel)');

  // ②非法值仍拒
  assert.equal(await writeUpdateChannel('ftp'), false, 'C5: 非法渠道 ftp 必须拒绝(false)');
  raw = JSON.parse(readFileSync(join(TMP_HOME, '.claude-gui', 'prefs.json'), 'utf8'));
  assert.ok(!('updateChannel' in raw), 'C5: 非法值不得产生写副作用');

  // ③路由级(临时口,跑完关闭)
  const express = (await import('express')).default;
  const app = express();
  app.use(express.json());
  app.use('/api', vc.default);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const BASE = `http://127.0.0.1:${server.address().port}`;
  const put = (body) => fetch(`${BASE}/api/claude-update-channel`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    // 回归:正常渠道仍可用
    let r = await put({ channel: 'native' });
    assert.equal(r.status, 200, 'C5: PUT native 应 200');
    assert.equal((await r.json()).channel, 'native');
    assert.equal(await readUpdateChannel(), 'native', 'C5: 路由写入后读回 native');

    // null → 清除
    r = await put({ channel: null });
    assert.equal(r.status, 200, 'C5: PUT channel:null 应 200(原来 400 永远回不去跟随)');
    assert.deepEqual(await r.json(), { ok: true, channel: null }, 'C5: 响应契约 { ok:true, channel:null }');
    assert.equal(await readUpdateChannel(), null, 'C5: PUT null 后读回 null');
    raw = JSON.parse(readFileSync(join(TMP_HOME, '.claude-gui', 'prefs.json'), 'utf8'));
    assert.ok(!('updateChannel' in raw), 'C5: PUT null 后 prefs.json 无 updateChannel 键');

    // 'auto' → 同清除语义
    await put({ channel: 'npm' });
    r = await put({ channel: 'auto' });
    assert.equal(r.status, 200, 'C5: PUT channel:auto 应 200(归一为清除语义)');
    assert.equal(await readUpdateChannel(), null, 'C5: PUT auto 后读回 null');

    // 非法值 400
    r = await put({ channel: 'ftp' });
    assert.equal(r.status, 400, 'C5: PUT channel:ftp 必须仍 400');
  } finally {
    await stopServer(server);
  }

  // ④前端哨兵(r325b):冗余「更新渠道」单选排已彻底移除,更新渠道自动跟随所选安装方式;
  //   updateStore 保留 channel: ch(含 null)原样透传并提供单飞 ensureCcAutoChannelAligned,
  //   SidebarUpdateControl 全路径（检查/一键更新/改用终端/切换/安装/托管激活）接入并展示错误横幅。
  const sp = readFileSync(new URL('../../client/src/components/SettingsPanel.jsx', import.meta.url), 'utf8');
  const uc = readFileSync(new URL('../../client/src/components/SidebarUpdateControl.jsx', import.meta.url), 'utf8');
  const storeSrc = readFileSync(new URL('../../client/src/stores/updateStore.js', import.meta.url), 'utf8');
  assert.doesNotMatch(sp, /跟随安装方式\(推荐\)/, 'C5(r325b): SettingsPanel 不得再包含冗余更新渠道单选排');
  assert.doesNotMatch(uc, /跟随安装方式\(推荐\)/, 'C5(r325b): SidebarUpdateControl 不得再包含冗余更新渠道单选排');
  assert.match(storeSrc, /body: JSON\.stringify\(\{ channel: ch \}\)/, 'C5: pickCcChannel 原样透传(含 null)');
  assert.match(storeSrc, /if \(!r \|\| \('ok' in r && !r\.ok\) \|\| d\?\.ok === false\)/, 'C5(r325b): pickCcChannel 非 2xx 必须显式返回失败不得静默吞错');
  assert.match(storeSrc, /ensureCcAutoChannelAligned/, 'C5(r325b): updateStore 须提供单飞 ensureCcAutoChannelAligned');
  assert.match(storeSrc, /_channelAlignFlight/, 'C5(r325b): 自动复位须单飞防重避免并发双发');
  assert.match(uc, /ensureAutoChannelAligned/, 'C5(r325b): 浮层须具备存量显式渠道自动复位辅助方法');
  assert.match(uc, /handleStartCcUpdateTerminal/, 'C5(r325b): 改用终端路径须接入自动复位');
  assert.match(uc, /handleSwitchActive/, 'C5(r325b): 明细列表/手动路径切换须接入自动复位');
  assert.match(uc, /handleInstall/, 'C5(r325b): 未安装态安装按钮须接入自动复位');
  assert.match(uc, /handlePauseOverride/, 'C5(r325b): pauseOverride 须接入自动复位');
  assert.match(uc, /checkCcUpdate\(\{ withInstalls: false \}\)/, 'C5(r325b): 复位后启动更新前须先刷新 ccInfo');
  assert.match(uc, /cli-channel-reset-error/, 'C5(r325b): 复位失败须在 CLI 卡片顶部展示错误横幅');
  assert.match(uc, /cli-channel-reset-retry-btn/, 'C5(r325b): 复位失败须提供「重试恢复跟随」按钮');
  assert.match(uc, /重试恢复跟随/, 'C5(r325b): 重试按钮文案在位');

  // ⑤动态单测：GET 500 阻断、PUT 500 阻断、force: true 不复用非 force 旧 Promise、恢复 200 成功复位
  const { useUpdateStore, setUpdateStoreAdapters } = await import('../../client/src/stores/updateStore.js');
  try {
    // 5a: GET /api/claude-update-channel 返回 500 必须显式失败阻断，绝不静默放行
    useUpdateStore.getState().resetForTests();
    setUpdateStoreAdapters({
      fetch: async () => ({
        ok: false,
        status: 500,
        json: async () => ({ error: 'get boom' }),
      }),
    });
    const getFail = await useUpdateStore.getState().ensureCcAutoChannelAligned();
    assert.equal(getFail.ok, false, 'C5-dyn: GET 500 必须返回 ok:false 阻断');
    assert.equal(getFail.reset, false, 'C5-dyn: GET 500 时 reset 为 false');
    assert.match(getFail.error || '', /500/, 'C5-dyn: GET 500 错误文案包含状态信息');
    assert.equal(useUpdateStore.getState().ccChannelLoaded, false, 'C5-dyn: GET 500 不得将 ccChannelLoaded 误置为 true');

    // 5b: GET 返回旧显式渠道 npm，PUT /api/claude-update-channel 返回 500 必须阻断并保留显式态
    useUpdateStore.getState().resetForTests();
    let putCalls = 0;
    setUpdateStoreAdapters({
      fetch: async (_url, init) => {
        if (init?.method === 'PUT') {
          putCalls += 1;
          return {
            ok: false,
            status: 500,
            json: async () => ({ ok: false, error: 'disk full' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ channel: 'npm', explicit: 'npm' }),
        };
      },
    });
    const putFail = await useUpdateStore.getState().ensureCcAutoChannelAligned();
    assert.equal(putCalls, 1, 'C5-dyn: 应尝试 PUT null 复位');
    assert.equal(putFail.ok, false, 'C5-dyn: PUT 500 必须返回 ok:false 阻断');
    assert.equal(putFail.reset, false, 'C5-dyn: PUT 500 时 reset 为 false');
    assert.match(putFail.error || '', /disk full/, 'C5-dyn: PUT 500 透出服务端失败原因');
    assert.equal(useUpdateStore.getState().ccChannelExplicit, 'npm', 'C5-dyn: PUT 500 后显式渠道保持 npm 以便重试');

    // 5c: force: true 不复用旧非 force 在飞 Promise；慢旧 GET #1 返回 200 { explicit: 'npm' } 晚于
    //     force: true 的 GET #2 + PUT null 到达后，必须丢弃旧写入、保持 ccChannelExplicit === null 且总 PUT === 1
    useUpdateStore.getState().resetForTests();
    let releaseSlowGet;
    let getCount = 0;
    let putCount = 0;
    setUpdateStoreAdapters({
      fetch: async (_url, init) => {
        if (init?.method === 'PUT') {
          putCount += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, channel: null }),
          };
        }
        getCount += 1;
        if (getCount === 1) {
          await new Promise((r) => { releaseSlowGet = r; });
          return {
            ok: true,
            status: 200,
            json: async () => ({ channel: 'npm', explicit: 'npm' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ channel: 'npm', explicit: 'npm' }),
        };
      },
    });
    const slowNonForce = useUpdateStore.getState().ensureCcAutoChannelAligned({ force: false });
    const forced = useUpdateStore.getState().ensureCcAutoChannelAligned({ force: true });
    assert.notEqual(forced, slowNonForce, 'C5-dyn: force:true 不得复用旧非 force 在飞 Promise');
    const forcedRes = await forced;
    assert.equal(forcedRes.ok, true, 'C5-dyn: force:true 应成功复位');
    assert.equal(forcedRes.reset, true, 'C5-dyn: 存在旧显式渠道且成功清零应标记 reset:true');
    assert.equal(useUpdateStore.getState().ccChannelExplicit, null, 'C5-dyn: 复位后 ccChannelExplicit 归 null');
    releaseSlowGet();
    const slowRes = await slowNonForce;
    assert.equal(slowRes.stale, true, 'C5-dyn: 晚到的慢旧 GET #1 应标记 stale 并早退');
    assert.equal(useUpdateStore.getState().ccChannelExplicit, null, 'C5-dyn: 慢旧 GET #1 返回 200 不得乱序覆写 ccChannelExplicit');
    assert.equal(putCount, 1, 'C5-dyn: 慢旧 GET #1 晚到不得误发二次 PUT，总 PUT 次数严格为 1');
  } finally {
    setUpdateStoreAdapters(null);
    useUpdateStore.getState().resetForTests();
  }
} finally {
  cleanupDirs(TMP_HOME);
}

console.log('PASS check-r26-c5-channel-auto');
