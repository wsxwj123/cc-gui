// r398-remote-tunnel-accel 黑盒验收（E 组）：主 /ws perMessageDeflate 压缩、敏感帧禁压缩、双优先级调度与背压保护
// 覆盖：T18–T20（BH-29 ~ BH-31）
// 依据：.devflow/INTERFACE-r398-remote-tunnel-accel.md §5 & §8 E
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  buildClientWsFrame,
  httpRaw,
  newUuid,
  openRawWs,
  sleep,
  startIsolatedServer,
  waitFor,
} from './helpers/harness.mjs';

/** 通过公开偏好接口触发指定大约字节数的 normal 优先级 WS 广播（hidden-projects）。 */
async function triggerNormalBroadcast(srv, seq, approxBytes = 4096) {
  const entryCount = Math.max(1, Math.ceil(approxBytes / 66));
  const hidden = Array.from(
    { length: entryCount },
    (_, i) => `proj-r398-${String(seq).padStart(5, '0')}-${'x'.repeat(36)}-${i}`,
  );
  const r = await srv.api('PUT', '/api/prefs/hidden-projects', { hidden });
  assert.equal(r.status, 200, `触发 normal 广播 PUT /api/prefs/hidden-projects 应返 200，实际 ${r.status}: ${r.text}`);
  return r;
}

// ===========================================================================
// T18 [BH-29] 主 /ws permessage-deflate 协商、1024B 阈值、降级、敏感令牌/审批帧禁压缩与 2MiB 炸弹断连
// ===========================================================================
test('T18 [BH-29] 主 /ws 帧压缩阈值、无扩展降级、敏感令牌/审批帧 RSV1=0 禁压缩与 >2MiB 压缩炸弹断连', async () => {
  const srv = await startIsolatedServer({ tag: 'ws-deflate', enableFakeCloudflared: true });
  const wsDeflate = await openRawWs(srv.port, { perMessageDeflate: true });
  const wsPlain = await openRawWs(srv.port, { perMessageDeflate: false });
  let wsTun = null;
  let wsBomb = null;

  try {
    // 1) RFC 7692 握手扩展协商头（含 no_context_takeover）
    const extHdr = String(wsDeflate.headers['sec-websocket-extensions'] || '').toLowerCase();
    assert.ok(extHdr.includes('permessage-deflate'), `101 响应须协商 permessage-deflate，实际=${extHdr}`);
    assert.ok(extHdr.includes('client_no_context_takeover'), `须包含 client_no_context_takeover，实际=${extHdr}`);
    assert.ok(extHdr.includes('server_no_context_takeover'), `须包含 server_no_context_takeover，实际=${extHdr}`);

    // 不支持扩展的客户端正常建连且不返回压缩扩展
    assert.equal(String(wsPlain.headers['sec-websocket-extensions'] || ''), '');

    // 2) 初始敏感帧（如 cu:grant-token）与隧道 auth:ok 绝不压缩 (rsv1 === false)
    await sleep(250);
    for (const f of wsDeflate.messages) {
      if (['cu:grant-token', 'auth:ok', 'subsession-proposals:token'].includes(f.json?.type)) {
        assert.equal(f.rsv1, false, `敏感帧 ${f.json.type} 绝不得压缩 (RSV1 必须为 0)`);
      }
    }

    const tun = await srv.startTunnelAndLogin('standard', 'r398-ws-auth', 'R398!Ws#2026', '203.0.113.80');
    wsTun = await openRawWs(srv.port, {
      perMessageDeflate: true,
      headers: tun.headers(),
    });
    await sleep(250);
    for (const f of wsTun.messages) {
      if (['cu:grant-token', 'auth:ok', 'subsession-proposals:token'].includes(f.json?.type)) {
        assert.equal(f.rsv1, false, `隧道敏感帧 ${f.json.type} 绝不得压缩`);
      }
    }

    // 3) 小帧 (< 1024 B) 不压缩（pong 与小 home-weather 广播）
    const pongStart = wsDeflate.messages.length;
    wsDeflate.sendJson({ type: 'ping' });
    const pongFrame = await wsDeflate.waitMessage((m) => m.json?.type === 'pong', 5_000, pongStart);
    assert.ok(pongFrame, '发 ping 后须收到 pong');
    assert.ok(pongFrame.uncompressedLen < 1024);
    assert.equal(pongFrame.rsv1, false, '小于 1024 B 的 pong 帧绝不得压缩 (RSV1=0)');

    // 4) 大普通帧 (> 2048 B) 对支持客户端必须压缩 (rsv1 === true)，对不支持客户端不压缩 (rsv1 === false)
    const bigStartDef = wsDeflate.messages.length;
    const bigStartPlain = wsPlain.messages.length;
    await triggerNormalBroadcast(srv, 1, 6000);

    const bigDefFrame = await wsDeflate.waitMessage(
      (m) => m.json?.type === 'hidden-projects' && m.uncompressedLen > 2048,
      6_000,
      bigStartDef,
    );
    const bigPlainFrame = await wsPlain.waitMessage(
      (m) => m.json?.type === 'hidden-projects' && m.uncompressedLen > 2048,
      6_000,
      bigStartPlain,
    );
    assert.ok(bigDefFrame, '支持压缩客户端须收到 >2048 B 的 hidden-projects 广播');
    assert.equal(bigDefFrame.rsv1, true, `>2048 B 普通帧必须启用压缩 (RSV1=1)，实际 len=${bigDefFrame.uncompressedLen}`);
    assert.ok(bigDefFrame.rawLen < bigDefFrame.uncompressedLen, '压缩后线缆字节须小于原文');
    assert.ok(bigPlainFrame, '无扩展客户端同样须正常收到大普通帧');
    assert.equal(bigPlainFrame.rsv1, false, '不支持扩展客户端须收到无压缩帧 (RSV1=0)');

    // 5) 超过 1024 B 的敏感审批帧 permission:request 同样绝不压缩 (RSV1=0)
    if (!WIN_SDK_FAKE_CLI_SKIP) {
      const wsDir = srv.createWorkspace('ws-perm');
      const sid = newUuid();
      const bigCmd = `echo "${'sensitive-approval-arg-'.repeat(90)}"`; // > 2000 字节
      srv.writeScript('ws-perm-frame', [
        { askPermission: { toolName: 'Bash', input: { command: bigCmd } } },
        { say: 'WS_PERM_DONE' },
      ]);
      const permStart = wsDeflate.messages.length;
      const chatRes = await srv.api('POST', '/api/chat', {
        sessionId: sid,
        cwd: wsDir.cwd,
        prompt: '触发大体积审批帧 R398_SCRIPT:ws-perm-frame',
        permissionMode: 'default',
      });
      assert.equal(chatRes.status, 200, `触发审批对话应返 200: ${chatRes.text}`);
      const permFrame = await wsDeflate.waitMessage(
        (m) => m.json?.type === 'permission:request',
        12_000,
        permStart,
      );
      assert.ok(permFrame, '须收到 permission:request 审批帧');
      assert.ok(permFrame.uncompressedLen >= 1024, `测试前置: 审批帧原文须 >=1024B，实际=${permFrame.uncompressedLen}`);
      assert.equal(permFrame.rsv1, false, '即使 >1024B，permission:request 敏感审批帧也绝不得压缩 (RSV1 必须为 0)');

      // 及时停止该会话进程
      await srv.api('POST', '/api/chat/stop', { pid: chatRes.json?.pid, sessionId: sid }).catch(() => {});
    }

    // 6) 客户端发送解压后 > 2 MiB 的压缩炸弹帧 -> 服务端断开该连接且进程无异常
    wsBomb = await openRawWs(srv.port, { perMessageDeflate: true });
    wsBomb.sendCompressedBomb(2.5 * 1024 * 1024);
    const closedInfo = await wsBomb.waitClose(8_000);
    assert.equal(closedInfo.closed, true, '发送解压后 >2 MiB 压缩炸弹帧服务端必须断开连接');

    // 验证服务端进程仍健康存活
    const health = await httpRaw(srv.port, { path: '/api/health' });
    assert.equal(health.status, 200, '抵御压缩炸弹后服务端进程须保持健康');
  } finally {
    wsBomb?.close();
    wsTun?.close();
    wsPlain.close();
    wsDeflate.close();
    await srv.stop();
  }
});

// ===========================================================================
// T19 [BH-30] 双优先级队列：大批量 normal 待发期间 high 抢占先达，provider-change 与 model 保持 FIFO
// ===========================================================================
test('T19 [BH-30] 大批量 normal 待发期间新插入 high 帧抢占先达，且 provider-change 与 model 严格保持先后序', async () => {
  const srv = await startIsolatedServer({ tag: 'ws-priority' });
  const ws = await openRawWs(srv.port, { perMessageDeflate: false });

  try {
    // 预置两个自定义 provider 用于通过公开接口触发连续高优事件（provider-change + 同优 FIFO 保序）
    const created1 = await srv.api('POST', '/api/custom-providers', {
      name: 'R398 Priority Provider A',
      type: 'anthropic',
      baseURL: 'http://127.0.0.1:6899',
      apiKey: 'sk-r398-priority-a',
      models: ['r398-prio-model-a'],
      defaultModel: 'r398-prio-model-a',
    });
    const created2 = await srv.api('POST', '/api/custom-providers', {
      name: 'R398 Priority Provider B',
      type: 'anthropic',
      baseURL: 'http://127.0.0.1:6898',
      apiKey: 'sk-r398-priority-b',
      models: ['r398-prio-model-b'],
      defaultModel: 'r398-prio-model-b',
    });
    assert.equal(created1.status, 200, `创建自定义 provider A 应返 200: ${created1.text}`);
    assert.equal(created2.status, 200, `创建自定义 provider B 应返 200: ${created2.text}`);
    const providerA = created1.json?.provider?.id || created1.json?.id;
    const providerB = created2.json?.provider?.id || created2.json?.id;
    assert.ok(providerA && providerB, '须拿到两个 providerId');

    await sleep(150);
    const baseIdx = ws.messages.length;

    // 暂停客户端读取制造内核发送缓冲背压，使服务端 50 条 × 52 KB (~2.6 MB) normal 帧排入待发队列
    ws.pauseReading();

    const normalTotal = 50;
    for (let b = 0; b < normalTotal; b += 10) {
      await Promise.all(
        Array.from({ length: 10 }, (_, k) => triggerNormalBroadcast(srv, 100 + b + k, 52 * 1024)),
      );
    }

    // 在大批量 normal 积压期间顺序插入高优帧：provider/switch(A) -> provider/switch(B) -> ping(pong)
    const swA = await srv.api('POST', '/api/provider/switch', { id: providerA, model: 'r398-prio-model-a' });
    const swB = await srv.api('POST', '/api/provider/switch', { id: providerB, model: 'r398-prio-model-b' });
    assert.equal(swA.status, 200, `切换 provider A 应返 200: ${swA.text}`);
    assert.equal(swB.status, 200, `切换 provider B 应返 200: ${swB.text}`);
    ws.sendJson({ type: 'ping' });

    await sleep(120);
    ws.resumeReading();

    // 等待全部高优帧与正常帧到达
    const gotAll = await waitFor(() => {
      const slice = ws.messages.slice(baseIdx);
      const hasPong = slice.some((m) => m.json?.type === 'pong');
      const provChanges = slice.filter((m) => m.json?.type === 'provider-change');
      const normalCount = slice.filter((m) => m.json?.type === 'hidden-projects').length;
      return (hasPong && provChanges.length >= 2 && normalCount >= 20) ? true : null;
    }, 15_000, 50);
    assert.ok(gotAll, '恢复消费后须收到高优帧与批量 normal 帧');

    // 等待尾部 normal 排空以便观察完整顺序关系
    await sleep(400);
    const received = ws.messages.slice(baseIdx);
    const seq = received.map((m) => m.json?.type);

    const pongIdx = seq.indexOf('pong');
    const provIndices = seq.map((t, i) => (t === 'provider-change' ? i : -1)).filter((i) => i >= 0);
    const firstProvIdx = provIndices[0];
    const secondProvIdx = provIndices[1];
    const lastNormalIdx = seq.lastIndexOf('hidden-projects');

    assert.ok(pongIdx >= 0, '必须收到 pong');
    assert.ok(provIndices.length >= 2, `必须收到 2 次 provider-change，实际=${provIndices.length}`);
    assert.ok(lastNormalIdx >= 0, '必须收到批量 normal (hidden-projects) 帧');

    // 强因果同优 FIFO 校验：第一次切换 (A) 严格早于第二次切换 (B)；若伴随 model 帧亦须位于其后
    const firstProvStr = JSON.stringify(received[firstProvIdx].json);
    const secondProvStr = JSON.stringify(received[secondProvIdx].json);
    assert.ok(
      firstProvIdx < secondProvIdx && (!firstProvStr.includes('r398-prio-model-b') || secondProvStr.includes('r398-prio-model-b')),
      `同优高优事件须保持 FIFO 先后序 (first=${firstProvIdx}, second=${secondProvIdx})`,
    );
    const trailingModelIdx = seq.findIndex((t, i) => t === 'model' && i >= firstProvIdx);
    if (trailingModelIdx >= 0) {
      assert.ok(trailingModelIdx > firstProvIdx, `model (${trailingModelIdx}) 须位于触发它的 provider-change (${firstProvIdx}) 之后`);
    }

    assert.ok(
      firstProvIdx < lastNormalIdx || pongIdx < lastNormalIdx,
      `high 帧 (provider-change=${firstProvIdx}, pong=${pongIdx}) 必须早于未发完的后续 normal 帧 (lastNormal=${lastNormalIdx}) 送达`,
    );
  } finally {
    ws.close();
    await srv.stop();
  }
});

// ===========================================================================
// T20 [BH-31] 慢消费连接 normal 队列超限淘汰发 resync-required；超 8MiB 背压强断且不影响健康连接
// ===========================================================================
test('T20 [BH-31] 慢消费连接队列溢出淘汰并收 resync-required；超 8MiB 积压强断且同进程健康连接不受影响', async () => {
  const srv = await startIsolatedServer({ tag: 'ws-backpressure' });
  const wsSlow = await openRawWs(srv.port, { perMessageDeflate: false });
  const wsHealthy = await openRawWs(srv.port, { perMessageDeflate: false });

  try {
    await sleep(150);

    // 阶段 1：暂停 wsSlow 读取，灌入 >300 条 normal 广播触发队列超限（>256 条 / >2 MiB）淘汰
    const slowStart1 = wsSlow.messages.length;
    wsSlow.pauseReading();

    const batch1Count = 310;
    for (let b = 0; b < batch1Count; b += 10) {
      await Promise.all(
        Array.from({ length: Math.min(10, batch1Count - b) }, (_, k) => triggerNormalBroadcast(srv, 1000 + b + k, 12 * 1024)),
      );
    }

    // 期间健康连接始终在线可用
    const hPingStart = wsHealthy.messages.length;
    wsHealthy.sendJson({ type: 'ping' });
    assert.ok(await wsHealthy.waitMessage((m) => m.json?.type === 'pong', 5_000, hPingStart), '阶段 1 健康连接应正常响应 pong');

    // 恢复慢连接读取 -> 队列排空后须收到 resync-required 且不主动断开
    wsSlow.resumeReading();
    const resyncMsg = await wsSlow.waitMessage(
      (m) => m.json?.type === 'resync-required' && m.json?.reason === 'queue_overflow',
      15_000,
      slowStart1,
    );
    assert.ok(resyncMsg, '慢连接超 256 条/2 MiB 淘汰后必须收到 { type: "resync-required", reason: "queue_overflow" }');
    assert.equal(typeof resyncMsg.json.at, 'number', 'resync-required.at 须为时间戳数字');
    assert.equal(wsSlow.closed, false, '仅 normal 队列溢出淘汰后慢连接应保持在线而非断开');

    // 阶段 2：再次彻底卡死 wsSlow 读取，持续注入超过 8 MiB 的高优帧积压突破硬红线 -> 服务端强断 wsSlow
    wsSlow.pauseReading();
    const HIGH_TARGET_BYTES = 18 * 1024 * 1024; // 留足余量覆盖 OS loopback TCP 缓冲 + 8 MiB 用户态红线
    let injectedHighBytes = 0;
    let disconnected = false;
    const activeChats = [];

    try {
      if (!WIN_SDK_FAKE_CLI_SKIP) {
        const wsDir = srv.createWorkspace('ws-bp-high');
        const bigHighCmd = `echo "${'H'.repeat(512 * 1024)}"`; // 单条 permission:request 高优帧约 512 KiB
        const stepsPerBatch = 24; // 每轮约 12 MiB
        srv.writeScript('ws-bp-high-flood', [
          ...Array.from({ length: stepsPerBatch }, () => ({
            askPermission: { toolName: 'Bash', input: { command: bigHighCmd } },
          })),
          { say: 'WS_BP_HIGH_DONE' },
        ]);

        const handledPermIds = new Set();
        let permScanIdx = wsHealthy.messages.length;
        let midHealthChecked = false;

        for (let batch = 0; batch < 2 && !disconnected && injectedHighBytes < HIGH_TARGET_BYTES; batch += 1) {
          const sid = newUuid();
          const chatRes = await srv.api('POST', '/api/chat', {
            sessionId: sid,
            cwd: wsDir.cwd,
            prompt: `触发大载荷高优审批帧压测 batch=${batch} R398_SCRIPT:ws-bp-high-flood`,
            permissionMode: 'default',
          });
          assert.equal(chatRes.status, 200, `阶段 2 触发大载荷高优审批会话应返 200: ${chatRes.text}`);
          activeChats.push({ pid: chatRes.json?.pid, sessionId: sid });

          for (let step = 0; step < stepsPerBatch; step += 1) {
            if (wsSlow.closed) { disconnected = true; break; }
            const permFrame = await wsHealthy.waitMessage(
              (m) => m.json?.type === 'permission:request'
                && m.json?.request?.sessionId === sid
                && Boolean(m.json?.request?.id)
                && !handledPermIds.has(m.json.request.id),
              15_000,
              permScanIdx,
            );
            assert.ok(permFrame, `阶段 2 batch=${batch} step=${step} 须在健康连接收到高优 permission:request 帧`);
            const permReq = permFrame.json.request;
            handledPermIds.add(permReq.id);
            const matchedIdx = wsHealthy.messages.indexOf(permFrame, permScanIdx);
            if (matchedIdx >= permScanIdx) permScanIdx = matchedIdx + 1;
            injectedHighBytes += permFrame.uncompressedLen;

            // 发送 1 帧心跳探测：若服务端已销毁慢连接可立即触发 RST 观测断开，否则再叠加高优 pong
            if (!wsSlow.closed) {
              try { wsSlow.sendJson({ type: 'ping' }); } catch { /* ignore */ }
            }

            const respHeaders = permReq.nonce ? { 'X-CGUI-Nonce': permReq.nonce } : {};
            const ackRes = await srv.api(
              'POST',
              `/api/permissions/respond/${encodeURIComponent(permReq.id)}`,
              { decision: 'deny', userConfirmed: true },
              { headers: respHeaders },
            );
            assert.equal(ackRes.status, 200, `放行高优审批帧应返 200，实际 ${ackRes.status}: ${ackRes.text}`);

            if (!midHealthChecked && handledPermIds.size >= 8) {
              midHealthChecked = true;
              const hMidStart = wsHealthy.messages.length;
              wsHealthy.sendJson({ type: 'ping' });
              assert.ok(
                await wsHealthy.waitMessage((m) => m.json?.type === 'pong', 5_000, hMidStart),
                '阶段 2 高优压测期间健康连接须持续正常响应 pong',
              );
            }

            if (wsSlow.closed) { disconnected = true; break; }
            if (injectedHighBytes >= HIGH_TARGET_BYTES) break;
          }

          // 若单条 permission:request 被意外裁小导致整轮总量不足，跳出交由下方高优 pong 兜底补足
          if (batch === 0 && injectedHighBytes < 4 * 1024 * 1024) break;
        }
      }

      // 兜底（Windows 无假 CLI 或高优审批帧体不足时）：向 wsSlow 批量写入 ping 触发 >18 MiB 高优 pong 积压
      if (!disconnected && injectedHighBytes < HIGH_TARGET_BYTES) {
        const pingsPerChunk = 2048;
        const pongFrameBytes = 17; // {"type":"pong"} (15 B) + 2 B WS header
        const pingChunk = Buffer.concat(
          Array.from({ length: pingsPerChunk }, () => buildClientWsFrame(0x01, Buffer.from('{"type":"ping"}', 'utf8'))),
        );
        const maxChunks = Math.ceil((HIGH_TARGET_BYTES - injectedHighBytes) / (pingsPerChunk * pongFrameBytes)) + 16;
        for (let c = 0; c < maxChunks; c += 1) {
          if (wsSlow.closed) { disconnected = true; break; }
          try {
            wsSlow.socket.write(pingChunk);
          } catch {
            disconnected = wsSlow.closed;
            break;
          }
          injectedHighBytes += pingsPerChunk * pongFrameBytes;
          if (c % 4 === 3) await sleep(15);
          if (wsSlow.closed) { disconnected = true; break; }
        }
      }
    } finally {
      for (const ch of activeChats) {
        await srv.api('POST', '/api/chat/stop', ch).catch(() => {});
      }
    }

    assert.ok(
      disconnected || injectedHighBytes > 8 * 1024 * 1024,
      `测试前置: 阶段 2 向 wsSlow 注入的高优帧总量须超过 8 MiB 契约红线，实际=${injectedHighBytes} B`,
    );
    if (!disconnected) {
      // 给服务端完成积压检测与关闭留出短暂窗口，再放开读取以观测 Close/FIN
      await sleep(250);
      wsSlow.resumeReading();
      const c = await wsSlow.waitClose(8_000);
      disconnected = c.closed;
    }
    assert.equal(
      disconnected,
      true,
      `彻底卡死并注入 ${(injectedHighBytes / (1024 * 1024)).toFixed(2)} MiB 高优积压后，服务端必须主动强断慢连接`,
    );

    // 同进程健康连接 wsHealthy 全程不受影响，仍可正常收发
    assert.equal(wsHealthy.closed, false, '强断慢连接不得影响同进程健康连接');
    const hPingEnd = wsHealthy.messages.length;
    wsHealthy.sendJson({ type: 'ping' });
    assert.ok(await wsHealthy.waitMessage((m) => m.json?.type === 'pong', 5_000, hPingEnd), '慢连接强断后健康连接仍须正常收发 pong');
  } finally {
    wsSlow.close();
    wsHealthy.close();
    await srv.stop();
  }
});
