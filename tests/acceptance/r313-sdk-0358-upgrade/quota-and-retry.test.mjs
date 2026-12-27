// r313-sdk-0358-upgrade 黑盒验收测试 · 组 3：官方订阅额度精确百分比与 API 限额重置看门狗保护
// 覆盖接口文档行为清单 16–19 及对应错误契约（全部经公开 HTTP API 与公开 SSE 流观测）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer as _createIsolatedServer,
  sleep,
} from './helpers/harness.mjs';

const createIsolatedServer = (tag, opts = {}) => _createIsolatedServer(tag, { portRange: [6730, 6739], ...opts });

test('T16 [正常主路径与边界钳位·行为16] GET /api/subscription-usage 返回 1 位小数 percentPrecise、保留整数 percent 分档基线并钳位 [0, 100]', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  // 组 1：89.84 → 89.8 (整数 90)，99.8 → 99.8 (整数 100)，12.44 → 12.4 (整数 12)
  const inst1 = await createIsolatedServer('t16a', {
    cliConfig: {
      version: '2.1.358 (Claude Code)',
      usageResponse: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 90, utilization_precise: 89.84, resets_at: '2027-01-01T00:00:00Z' },
          seven_day: { utilization: 100, utilization_precise: 99.8, resets_at: '2027-01-05T00:00:00Z' },
          seven_day_sonnet: { utilization: 12, utilization_precise: 12.44, resets_at: '2027-01-05T00:00:00Z' },
        },
      },
    },
  });
  try {
    const r1 = await inst1.api('GET', '/api/subscription-usage?probe=1');
    assert.equal(r1.status, 200, r1.text);
    assert.equal(r1.body?.status, 'available', r1.text);

    assert.equal(r1.body.session?.percent, 90);
    assert.equal(r1.body.session?.percentPrecise, 89.8, `session.percentPrecise 应保留 1 位小数 89.8: ${r1.text}`);
    assert.equal(r1.body.weekAll?.percent, 100);
    assert.equal(r1.body.weekAll?.percentPrecise, 99.8, `weekAll.percentPrecise 应为 99.8: ${r1.text}`);
    assert.equal(r1.body.weekScoped?.percent, 12);
    assert.equal(r1.body.weekScoped?.percentPrecise, 12.4, `weekScoped.percentPrecise 应为 12.4: ${r1.text}`);
  } finally {
    await inst1.stop();
  }

  // 组 2：越界精确值钳位至 [0, 100]（负值 → 0，超 100 → 100）
  const inst2 = await createIsolatedServer('t16b', {
    cliConfig: {
      version: '2.1.358 (Claude Code)',
      usageResponse: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 0, utilization_precise: -4.6, resets_at: '2027-01-01T00:00:00Z' },
          seven_day: { utilization: 100, utilization_precise: 103.9, resets_at: '2027-01-05T00:00:00Z' },
        },
      },
    },
  });
  try {
    const r2 = await inst2.api('GET', '/api/subscription-usage?probe=1');
    assert.equal(r2.status, 200, r2.text);
    assert.equal(r2.body?.status, 'available', r2.text);
    assert.equal(r2.body.session?.percent, 0);
    assert.equal(r2.body.session?.percentPrecise, 0, `负值应钳位到 0: ${r2.text}`);
    assert.equal(r2.body.weekAll?.percent, 100);
    assert.equal(r2.body.weekAll?.percentPrecise, 100, `超 100 应钳位到 100: ${r2.text}`);
  } finally {
    await inst2.stop();
  }
});

test('T17 [边界与错误契约·行为17] utilization_precise 缺失/null/非法返回 null（含 modelScoped[]）；基础 utilization 为 null 整段为 null；全缺失返回 CLI_RESPONSE_INVALID；临时失败降级 stale 保留 percentPrecise', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  // 1) utilization_precise 缺失 / null / 非法字符串（含分模型窗口 modelScoped[]）→ 缺失时 percentPrecise 为 null、有效值保留 1 位小数
  const inst1 = await createIsolatedServer('t17a', {
    cliConfig: {
      version: '2.1.358 (Claude Code)',
      usageResponse: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 42, resets_at: '2027-01-01T00:00:00Z' },
          seven_day: { utilization: 65, utilization_precise: null, resets_at: '2027-01-05T00:00:00Z' },
          seven_day_opus: { utilization: 33, resets_at: '2027-01-05T00:00:00Z' },
          seven_day_sonnet: { utilization: 18, utilization_precise: 'not-a-number', resets_at: '2027-01-05T00:00:00Z' },
          model_scoped: [
            { display_name: 'Opus', rate_limit_type: 'seven_day_opus', utilization: 33, resets_at: '2027-01-05T00:00:00Z' },
            { display_name: 'Sonnet', rate_limit_type: 'seven_day_sonnet', utilization: 18, utilization_precise: 'not-a-number', resets_at: '2027-01-05T00:00:00Z' },
            { display_name: 'Haiku', rate_limit_type: 'seven_day_haiku', utilization: 10, utilization_precise: 9.84, resets_at: '2027-01-05T00:00:00Z' },
          ],
        },
      },
    },
  });
  try {
    const r1 = await inst1.api('GET', '/api/subscription-usage?probe=1');
    const firstProbeAt = Date.now();
    assert.equal(r1.status, 200, r1.text);
    assert.equal(r1.body?.status, 'available', r1.text);
    assert.equal(Object.prototype.hasOwnProperty.call(r1.body.session || {}, 'percentPrecise'), true, `session 须显式包含 percentPrecise 字段: ${r1.text}`);
    assert.equal(r1.body.session?.percent, 42);
    assert.equal(r1.body.session?.percentPrecise, null);
    assert.equal(Object.prototype.hasOwnProperty.call(r1.body.weekAll || {}, 'percentPrecise'), true);
    assert.equal(r1.body.weekAll?.percent, 65);
    assert.equal(r1.body.weekAll?.percentPrecise, null);
    assert.equal(Object.prototype.hasOwnProperty.call(r1.body.weekScoped || {}, 'percentPrecise'), true);
    assert.equal(r1.body.weekScoped?.percent, 33);
    assert.equal(r1.body.weekScoped?.percentPrecise, null);

    assert.equal(Array.isArray(r1.body.modelScoped), true, `应返回 modelScoped 数组: ${r1.text}`);
    assert.equal(r1.body.modelScoped.length, 3, `modelScoped 应包含 3 个分模型窗口: ${r1.text}`);
    for (const item of r1.body.modelScoped) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(item || {}, 'percentPrecise'),
        true,
        `modelScoped[] 每个元素须显式含 percentPrecise 字段: ${JSON.stringify(item)}`,
      );
    }
    const opus1 = r1.body.modelScoped.find((x) => x.label === 'Opus');
    const sonnet1 = r1.body.modelScoped.find((x) => x.label === 'Sonnet');
    const haiku1 = r1.body.modelScoped.find((x) => x.label === 'Haiku');
    assert.ok(opus1 && sonnet1 && haiku1, `modelScoped 应包含 Opus/Sonnet/Haiku: ${JSON.stringify(r1.body.modelScoped)}`);
    assert.equal(opus1.percent, 33);
    assert.equal(opus1.percentPrecise, null);
    assert.equal(sonnet1.percent, 18);
    assert.equal(sonnet1.percentPrecise, null);
    assert.equal(haiku1.percent, 10);
    assert.equal(haiku1.percentPrecise, 9.8);

    // 预置 inst1 下一次探测临时失败，等待 60s 缓存窗期间并发完成子场景 2、3
    inst1.setCliConfig({ usageError: 'simulated temporary outage' });

    // 2) 单窗口基础 utilization 为 null（即使带了 utilization_precise）→ 该段返回 null，不伪造 0/0.0；单独 seven_day_opus 缺失 precise 返回 null
    const inst2 = await createIsolatedServer('t17b', {
      cliConfig: {
        version: '2.1.358 (Claude Code)',
        usageResponse: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: null, utilization_precise: 12.3, resets_at: '2027-01-01T00:00:00Z' },
            seven_day: { utilization: 50, utilization_precise: 49.5, resets_at: '2027-01-05T00:00:00Z' },
            seven_day_opus: { utilization: 25, resets_at: '2027-01-05T00:00:00Z' },
          },
        },
      },
    });
    try {
      const r2 = await inst2.api('GET', '/api/subscription-usage?probe=1');
      assert.equal(r2.status, 200, r2.text);
      assert.equal(r2.body?.status, 'available');
      assert.equal(r2.body.session, null, `基础 utilization 为 null 时整段必须为 null，不得伪造 0: ${r2.text}`);
      assert.equal(r2.body.weekAll?.percent, 50);
      assert.equal(r2.body.weekAll?.percentPrecise, 49.5);
      assert.equal(Object.prototype.hasOwnProperty.call(r2.body.weekScoped || {}, 'percentPrecise'), true);
      assert.equal(r2.body.weekScoped?.percent, 25);
      assert.equal(r2.body.weekScoped?.percentPrecise, null);
    } finally {
      await inst2.stop();
    }

    // 3) rate_limits_available: true 但全部窗口 utilization 缺失 → unavailable + CLI_RESPONSE_INVALID
    const inst3 = await createIsolatedServer('t17c', {
      cliConfig: {
        version: '2.1.358 (Claude Code)',
        usageResponse: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: null, resets_at: '2027-01-01T00:00:00Z' },
            seven_day: { utilization: null, resets_at: '2027-01-05T00:00:00Z' },
          },
        },
      },
    });
    try {
      const r3 = await inst3.api('GET', '/api/subscription-usage?probe=1');
      assert.equal(r3.status, 200, r3.text);
      assert.equal(r3.body?.status, 'unavailable', r3.text);
      assert.equal(r3.body?.code, 'CLI_RESPONSE_INVALID', r3.text);
      assert.equal(r3.body?.session, null);
      assert.equal(r3.body?.weekAll, null);
      assert.equal(r3.body?.weekScoped, null);
    } finally {
      await inst3.stop();
    }

    // 4) 缓存降级 stale 场景：跨过 60s 正缓存窗口后探测临时失败 → 200, status === 'stale', degraded === true, 非空窗口均显式含 percentPrecise
    const waitRemainMs = Math.max(0, 61_500 - (Date.now() - firstProbeAt));
    if (waitRemainMs > 0) await sleep(waitRemainMs);

    const rStale = await inst1.api('GET', '/api/subscription-usage?probe=1');
    assert.equal(rStale.status, 200, `临时失败降级 stale 应返回 200: ${rStale.text}`);
    assert.equal(rStale.body?.status, 'stale', `有上次成功缓存时临时失败应降级为 stale: ${rStale.text}`);
    assert.equal(rStale.body?.degraded, true, `stale 降级响应须标记 degraded === true: ${rStale.text}`);
    assert.equal(rStale.body?.fetchedAt, r1.body.fetchedAt, `stale 响应应保留上次成功的 fetchedAt: ${rStale.text}`);

    for (const key of ['session', 'weekAll', 'weekScoped']) {
      assert.ok(rStale.body?.[key], `stale 响应应保留非空窗口 ${key}: ${rStale.text}`);
      assert.equal(
        Object.prototype.hasOwnProperty.call(rStale.body[key], 'percentPrecise'),
        true,
        `stale 响应非空窗口 ${key} 须显式含 percentPrecise: ${JSON.stringify(rStale.body[key])}`,
      );
    }
    assert.equal(rStale.body.session.percent, 42);
    assert.equal(rStale.body.session.percentPrecise, null);
    assert.equal(rStale.body.weekAll.percent, 65);
    assert.equal(rStale.body.weekAll.percentPrecise, null);
    assert.equal(rStale.body.weekScoped.percent, 33);
    assert.equal(rStale.body.weekScoped.percentPrecise, null);

    assert.equal(Array.isArray(rStale.body.modelScoped) && rStale.body.modelScoped.length, 3, `stale 应保留 modelScoped[]: ${rStale.text}`);
    for (const item of rStale.body.modelScoped) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(item || {}, 'percentPrecise'),
        true,
        `stale modelScoped[] 每个元素须显式含 percentPrecise: ${JSON.stringify(item)}`,
      );
    }
    assert.equal(rStale.body.modelScoped.find((x) => x.label === 'Opus')?.percentPrecise, null);
    assert.equal(rStale.body.modelScoped.find((x) => x.label === 'Sonnet')?.percentPrecise, null);
    assert.equal(rStale.body.modelScoped.find((x) => x.label === 'Haiku')?.percentPrecise, 9.8);
  } finally {
    await inst1.stop();
  }
});

test('T18 [正常主路径与恢复·行为18] api_retry 携带未来 usage_limit.resets_at 延长看门狗并保留常规宽限；正文输出后立即恢复常规静默超时', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t18', {
    extraEnv: { CGUI_STALL_MS: '2000' },
  });
  const never = 't18-never-finish';
  try {
    const sid = crypto.randomUUID();
    // retry_delay_ms=400 短于 2000ms，但 usage_limit.resets_at 在 4 秒后；
    // 静默 4.4 秒（超过常规 2s，但落在 4s+2s宽限=6s 内）后吐正文，再继续静默以验证看门狗恢复为 2s。
    inst.writeScript('t18-retry-limit', {
      steps: [
        { toolUse: { id: 'toolu_t18_1', name: 'Task', input: { subagent_type: 'general-purpose', description: 'retry-wait', prompt: 'run' } } },
        {
          emit: {
            type: 'system',
            subtype: 'api_retry',
            attempt: 1,
            max_retries: 3,
            retry_delay_ms: 400,
            error_status: 429,
            error: 'rate_limit',
            usage_limit: { rate_limit_type: 'five_hour', resets_at_offset_sec: 4 },
          },
        },
        { sleep: 4_400 },
        { say: 'T18_RECOVERED_AFTER_LIMIT' },
        { waitFile: never },
      ],
      noResult: true,
    });

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T18 api_retry resets_at R313_SCRIPT:t18-retry-limit',
      permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);

    const sse = inst.openSse(chat.body.pid);
    try {
      const retryEv = await sse.waitEvent((e) => e && e.type === 'system' && e.subtype === 'api_retry', 8_000);
      assert.ok(retryEv, 'SSE 应收到 system/api_retry 事件');
      assert.equal(retryEv.usage_limit?.rate_limit_type, 'five_hour');
      assert.equal(Number.isFinite(retryEv.usage_limit?.resets_at), true, 'SSE 应透传有限数值 resets_at');

      const recoveredFrame = await sse.waitFrame(
        (f) => f.data?.type === 'assistant' && JSON.stringify(f.data).includes('T18_RECOVERED_AFTER_LIMIT'),
        10_000,
      );
      assert.ok(recoveredFrame, `限额等待 4.4s 期间回合不应被 2s 看门狗误杀，已收事件: ${JSON.stringify(sse.events.map((e) => e.type))}`);

      const earlyStalls = sse.frames.filter((f) => f.data?.type === 'stall_notice' && f.at <= recoveredFrame.at);
      assert.equal(earlyStalls.length, 0, `正文恢复前不得出现任何 stall_notice: ${JSON.stringify(earlyStalls.map((f) => f.data))}`);

      // 正文输出后继续静默，应在常规 2s 静默窗口内（1.2s–5s）触发 stall_notice
      const lateStall = await sse.waitFrame(
        (f) => f.data?.type === 'stall_notice' && f.at > recoveredFrame.at,
        6_500,
      );
      assert.ok(lateStall, '正文开始输出后应立即恢复常规 2s 静默超时并触发 stall_notice');
      const delayMs = lateStall.at - recoveredFrame.at;
      assert.ok(delayMs >= 1_200 && delayMs <= 5_500, `恢复常规静默超时耗时应在 1.2s–5.5s 内，实际 ${delayMs}ms`);
    } finally {
      inst.touchCtl(never);
      sse.close();
    }
  } finally {
    await inst.stop();
  }
});

test('T19 [异常边界与保护上限·行为19] api_retry 携带过期 resets_at/缺重试次数/超长特殊字符类型及超 6h 未来重置时刻：服务端零崩溃且看门狗安全', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t19', {
    extraEnv: { CGUI_STALL_MS: '2000' },
  });
  const never = 't19-never';
  try {
    const weirdType = '<script>alert(1)</script>\x00\r\n' + 'X'.repeat(240);

    // 1) 过期 resets_at + 缺失 attempt/max_retries + 超长特殊字符未知 rate_limit_type → 正常透传并完成回合
    const sidA = crypto.randomUUID();
    inst.writeScript('t19-expired-ok', [
      { toolUse: { id: 'toolu_t19_a', name: 'Task', input: { subagent_type: 'general-purpose', description: 'expired-ok', prompt: 'run' } } },
      {
        emit: {
          type: 'system',
          subtype: 'api_retry',
          retry_delay_ms: 0,
          error_status: 429,
          usage_limit: { rate_limit_type: weirdType, resets_at_offset_sec: -3600 },
        },
      },
      { sleep: 300 },
      { say: 'T19_EXPIRED_DONE' },
    ]);
    const cA = await inst.api('POST', '/api/chat', {
      sessionId: sidA,
      cwd: inst.ws,
      prompt: 'T19A R313_SCRIPT:t19-expired-ok',
      permissionMode: 'default',
    });
    assert.equal(cA.status, 200, cA.text);
    const sseA = inst.openSse(cA.body.pid);
    try {
      const retryA = await sseA.waitEvent((e) => e && e.type === 'system' && e.subtype === 'api_retry', 8_000);
      assert.ok(retryA, 'SSE 应透传边界 api_retry 事件而不崩溃');
      const doneA = await sseA.waitEvent((e) => e && e.type === 'done', 10_000);
      assert.ok(doneA, '过期 resets_at 场景下回合应正常收尾');
    } finally {
      sseA.close();
    }

    // 2) 过期 resets_at 后纯静默 → 不得错误延长看门狗，仍按常规 2s 触发 stall_notice
    const sidB = crypto.randomUUID();
    inst.writeScript('t19-expired-stall', {
      steps: [
        { toolUse: { id: 'toolu_t19_b', name: 'Task', input: { subagent_type: 'general-purpose', description: 'expired-stall', prompt: 'run' } } },
        {
          emit: {
            type: 'system',
            subtype: 'api_retry',
            retry_delay_ms: 0,
            usage_limit: { rate_limit_type: 'seven_day', resets_at_offset_sec: -600 },
          },
        },
        { waitFile: never },
      ],
      noResult: true,
    });
    const cB = await inst.api('POST', '/api/chat', {
      sessionId: sidB,
      cwd: inst.ws,
      prompt: 'T19B R313_SCRIPT:t19-expired-stall',
      permissionMode: 'default',
    });
    assert.equal(cB.status, 200, cB.text);
    const sseB = inst.openSse(cB.body.pid);
    try {
      const retryFrameB = await sseB.waitFrame((f) => f.data?.type === 'system' && f.data?.subtype === 'api_retry', 8_000);
      assert.ok(retryFrameB, '应收到过期 api_retry');
      const stallB = await sseB.waitFrame((f) => f.data?.type === 'stall_notice', 6_500);
      assert.ok(stallB, '过期 resets_at 后持续静默仍应按常规 2s 触发 stall_notice');
      const elapsedB = stallB.at - retryFrameB.at;
      assert.ok(elapsedB >= 1_200 && elapsedB <= 5_500, `过期 resets_at 看门狗耗时应在 1.2s–5.5s 内，实际 ${elapsedB}ms`);
    } finally {
      sseB.close();
    }

    // 3) 超 6 小时未来 resets_at（24 小时后）→ 被上限安全钳制，不因溢出失效，在 3.2s 等待期间不误杀
    const sidC = crypto.randomUUID();
    inst.writeScript('t19-capped-6h', [
      { toolUse: { id: 'toolu_t19_c', name: 'Task', input: { subagent_type: 'general-purpose', description: 'capped-6h', prompt: 'run' } } },
      {
        emit: {
          type: 'system',
          subtype: 'api_retry',
          retry_delay_ms: 0,
          usage_limit: { rate_limit_type: 'seven_day', resets_at_offset_sec: 86_400 },
        },
      },
      { sleep: 3_200 },
      { say: 'T19_CAPPED_6H_OK' },
    ]);
    const cC = await inst.api('POST', '/api/chat', {
      sessionId: sidC,
      cwd: inst.ws,
      prompt: 'T19C R313_SCRIPT:t19-capped-6h',
      permissionMode: 'default',
    });
    assert.equal(cC.status, 200, cC.text);
    const sseC = inst.openSse(cC.body.pid);
    try {
      const doneC = await sseC.waitEvent((e) => e && e.type === 'done', 10_000);
      assert.ok(doneC, '超 6h 重置时间等待 3.2s 后应顺利完成回合');
      const stallsC = sseC.events.filter((e) => e && e.type === 'stall_notice');
      assert.equal(stallsC.length, 0, `超 6h 重置时间钳位保护期间不应误发 stall_notice: ${JSON.stringify(stallsC)}`);
      assert.equal(
        sseC.events.some((e) => e?.type === 'assistant' && JSON.stringify(e).includes('T19_CAPPED_6H_OK')),
        true,
        '应收到等待后的正常回复',
      );
    } finally {
      sseC.close();
    }
  } finally {
    inst.touchCtl(never);
    await inst.stop();
  }
});
