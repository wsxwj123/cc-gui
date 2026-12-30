// r361a-rollback-queue-steer-think 纯黑盒 API 验收（二）：T07a, T17a
// 覆盖 B07/B08/B12（/api/prefs/busy-send-mode 缺省/损坏回落、缓存头、持久化、WS广播、400非法值、公网 standard & readonly-approve 403、写盘失败 500）、
// 及 B17（已并入消息与打断丢弃消息的 compact-segment 400 / rewind-files 404 边界）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  httpRaw,
  isoAt,
  newUuid,
  sleep,
  startIsolatedServer,
} from './helpers/r361a-harness.mjs';

test('T07a [B07/B08/B12-API] /api/prefs/busy-send-mode 完整契约：缺省与损坏只读回落 queue、Cache-Control、PUT 持久化与 WS 广播、400 非法值、公网双档 403 Fail-Closed、写盘失败 500 脱敏', async (t) => {
  // 1) 空白缺失 prefs.json：只读返回 queue，且不向空白存储写入文件
  await t.test('1) 配置缺失与损坏文件一律只读回落 queue，且带 no-store 缓存头', async () => {
    const sEmpty = await startIsolatedServer({ tag: 'prefs-empty', omitPrefsFile: true, enableFakeCloudflared: false });
    try {
      assert.equal(fs.existsSync(sEmpty.prefsPath), false, '前置：空白环境 prefs.json 不应存在');
      const r = await sEmpty.api('GET', '/api/prefs/busy-send-mode');
      assert.equal(r.status, 200, `缺失配置 GET 须返 200，实际 ${r.status}: ${r.text}`);
      assert.deepEqual(r.json, { ok: true, value: 'queue' });
      const cc = String(r.headers.get('cache-control') || '').toLowerCase();
      assert.ok(
        cc.includes('no-store') && cc.includes('no-cache') && cc.includes('must-revalidate'),
        `Cache-Control 须包含 no-store, no-cache, must-revalidate，实际: ${cc}`,
      );
      assert.equal(fs.existsSync(sEmpty.prefsPath), false, '只读 GET 不得向空白存储写入默认值文件');
    } finally {
      await sEmpty.stop();
    }

    const sCorrupt = await startIsolatedServer({ tag: 'prefs-corrupt', corruptPrefsFile: true, enableFakeCloudflared: false });
    try {
      const rawBefore = fs.readFileSync(sCorrupt.prefsPath, 'utf8');
      const r = await sCorrupt.api('GET', '/api/prefs/busy-send-mode');
      assert.equal(r.status, 200, `损坏配置 GET 须安全回落 200: ${r.text}`);
      assert.deepEqual(r.json, { ok: true, value: 'queue' });
      assert.equal(fs.readFileSync(sCorrupt.prefsPath, 'utf8'), rawBefore, '损坏配置只读回落不得改写原磁盘文件');
    } finally {
      await sCorrupt.stop();
    }
  });

  // 2) 合法读写持久化、WS 实时广播、非法值 400、公网 standard & readonly-approve Fail-Closed、写盘失败 500 脱敏
  const srv = await startIsolatedServer({ tag: 'prefs-main', enableFakeCloudflared: true });
  try {
    const wsClient = await srv.connectWs();
    try {
      // 合法写入 steer -> 200 + 持久化 + WS 广播
      const pSteer = await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'steer' });
      assert.equal(pSteer.status, 200, `PUT steer 须返 200: ${pSteer.text}`);
      assert.deepEqual(pSteer.json, { ok: true, value: 'steer' });
      const wsEvt = await wsClient.waitEvent((e) => e?.type === 'busy-send-mode' && e?.value === 'steer', 5000);
      assert.ok(wsEvt, `PUT 成功后须向已连接客户端广播 { type: "busy-send-mode", value: "steer" }，已收到: ${JSON.stringify(wsClient.events)}`);

      const gAfter = await srv.api('GET', '/api/prefs/busy-send-mode');
      assert.equal(gAfter.status, 200);
      assert.deepEqual(gAfter.json, { ok: true, value: 'steer' });

      // 非法值校验（非 queue/steer、缺字段、非对象）-> 400 BUSY_SEND_MODE_INVALID 且不改盘不广播
      const evtCountBeforeBad = wsClient.events.length;
      for (const badBody of [
        { value: 'invalid' },
        { value: 'QUEUE' },
        { value: '' },
        { value: null },
        { value: 123 },
        {},
        'steer',
        ['steer'],
      ]) {
        const rBad = await srv.api('PUT', '/api/prefs/busy-send-mode', badBody);
        assert.equal(rBad.status, 400, `非法请求体 ${JSON.stringify(badBody)} 须返 400，实际 ${rBad.status}: ${rBad.text}`);
        assert.deepEqual(rBad.json, {
          ok: false,
          code: 'BUSY_SEND_MODE_INVALID',
          error: 'value 必须是 queue / steer 之一',
        });
      }
      assert.equal((await srv.api('GET', '/api/prefs/busy-send-mode')).json?.value, 'steer', '非法请求不得破坏已保存的 steer');
      await sleep(150);
      assert.equal(
        wsClient.events.slice(evtCountBeforeBad).filter((e) => e?.type === 'busy-send-mode').length,
        0,
        '非法值被拒不得发送 WS 广播',
      );

      // 公网受限模式（standard & readonly-approve）：GET 200，PUT 403 TUNNEL_SCOPE_RESTRICTED，不改盘不广播
      for (const profile of ['standard', 'readonly-approve']) {
        const tun = await srv.startTunnelAndLogin(profile, `r361a-${profile}`);
        const gTun = await httpRaw(srv.port, {
          method: 'GET',
          path: '/api/prefs/busy-send-mode',
          headers: tun.headers(),
        });
        assert.equal(gTun.status, 200, `${profile} 档 GET /api/prefs/busy-send-mode 须返 200: ${gTun.text}`);
        assert.deepEqual(gTun.json, { ok: true, value: 'steer' });

        const evCount = wsClient.events.length;
        const pTun = await httpRaw(srv.port, {
          method: 'PUT',
          path: '/api/prefs/busy-send-mode',
          headers: tun.headers(),
          body: { value: 'queue' },
        });
        assert.equal(pTun.status, 403, `${profile} 档 PUT /api/prefs/busy-send-mode 须返 403，实际 ${pTun.status}: ${pTun.text}`);
        assert.equal(pTun.json?.code, 'TUNNEL_SCOPE_RESTRICTED', `${profile} 档 code 须为 TUNNEL_SCOPE_RESTRICTED`);
        assert.equal((await srv.api('GET', '/api/prefs/busy-send-mode')).json?.value, 'steer', `${profile} 档被拒不得改动磁盘偏好`);
        await sleep(150);
        assert.equal(
          wsClient.events.slice(evCount).filter((e) => e?.type === 'busy-send-mode').length,
          0,
          `${profile} 档被拒不得发送 WS 广播`,
        );
      }

      // 停掉隧道并重启后端验证持久化
      await srv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
    } finally {
      wsClient.close();
    }

    await srv.restart();
    const gRestart = await srv.api('GET', '/api/prefs/busy-send-mode');
    assert.equal(gRestart.status, 200);
    assert.deepEqual(gRestart.json, { ok: true, value: 'steer' }, '重启后端后偏好仍须保持 steer');

    // 写盘失败 -> 500 STORAGE_WRITE_FAILED 且不泄露本机路径或配置原文（非 root POSIX 有效）
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const guiDir = path.dirname(srv.prefsPath);
      fs.chmodSync(guiDir, 0o500);
      try {
        const rFail = await srv.api('PUT', '/api/prefs/busy-send-mode', { value: 'queue' });
        assert.equal(rFail.status, 500, `只读目录写盘失败须返 500，实际 ${rFail.status}: ${rFail.text}`);
        assert.deepEqual(rFail.json, {
          ok: false,
          code: 'STORAGE_WRITE_FAILED',
          error: '保存失败，请重试',
        });
        assert.equal(rFail.text.includes(srv.home), false, '500 错误体不得泄露隔离 HOME 路径');
        const user = os.userInfo().username;
        if (user && user.length >= 3) {
          assert.equal(rFail.text.includes(`/Users/${user}`), false, '500 错误体不得泄露宿主机路径');
        }
      } finally {
        fs.chmodSync(guiDir, 0o700);
      }
    }
  } finally {
    await srv.stop();
  }
});

test('T17a [B17-API] 已并入消息与打断丢弃消息的边界拒绝：compact-segment 传气泡ID/source_uuid（含大写）均 400 SESSION_INVALID_INPUT，rewind-files 均 404 MESSAGE_NOT_FOUND', async () => {
  const srv = await startIsolatedServer({ tag: 'steer-bounds', enableFakeCloudflared: false });
  try {
    const ws = srv.createWorkspace('b17a');
    const steerSrc = newUuid();
    const droppedUuid = newUuid();
    const sess = srv.writeSession(ws, {
      buildLines: ({ mk, u0 }) => {
        const tu = newUuid();
        const tr = newUuid();
        const att = newUuid();
        const a2 = newUuid();
        const intr = newUuid();
        return {
          att, a2, intr,
          recs: [
            mk.user(u0, null, 'B17A 主提问', isoAt(1, 0)),
            mk.toolUse(tu, u0, 'toolu_b17a', isoAt(1, 2)),
            mk.toolResult(tr, tu, 'toolu_b17a', isoAt(1, 4)),
            mk.queued(att, tr, steerSrc, 'B17A 已并入消息', isoAt(1, 5)),
            mk.asst(a2, att, 'B17A 并入后回复', isoAt(1, 6)),
            mk.droppedInterrupt(intr, a2, [droppedUuid], isoAt(2, 0)),
          ],
        };
      },
    });

    const rawBefore = srv.readRaw(sess);

    // compact-segment 对已并入消息（气泡编号与 source_uuid，含大写变体，before/after 两方向）均返 400 SESSION_INVALID_INPUT
    for (const anchor of [sess.att, sess.att.toUpperCase(), steerSrc, steerSrc.toUpperCase()]) {
      for (const direction of ['before', 'after']) {
        const res = await srv.api('POST', `/api/sessions/${sess.sid}/compact-segment`, {
          projectHash: sess.hash,
          uuid: anchor,
          direction,
          dryRun: true,
        });
        assert.equal(res.status, 400, `compact-segment(${anchor}, ${direction}) 须返 400，实际 ${res.status}: ${res.text}`);
        assert.equal(res.json?.code, 'SESSION_INVALID_INPUT', `code 须为 SESSION_INVALID_INPUT，实际 ${res.text}`);
        assert.match(String(res.json?.error || ''), /主提问|并入/, `错误说明须提示请选用所属主提问，实际: ${res.text}`);
      }
    }

    // rewind-files 对已并入消息与打断丢弃消息均返 404 MESSAGE_NOT_FOUND
    for (const targetUuid of [sess.att, steerSrc, droppedUuid]) {
      const rf = await srv.api('POST', `/api/sessions/${sess.sid}/rewind-files`, {
        projectHash: sess.hash,
        messageUuid: targetUuid,
        dryRun: true,
      });
      assert.equal(rf.status, 404, `rewind-files(${targetUuid}) 须返 404，实际 ${rf.status}: ${rf.text}`);
      assert.equal(rf.json?.code, 'MESSAGE_NOT_FOUND');
    }

    assert.equal(srv.readRaw(sess), rawBefore, '被拒绝的边界请求绝不得改写会话记录');
  } finally {
    await srv.stop();
  }
});
