// r327 黑盒验收 · 托管 CLI 安装器主路径与生命周期（T01–T07）
// 依据：.devflow/r327-no-vpn-cli-installer-onboarding-接口.md §2 / §3 / §5
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createMirrorStub,
  findFilesRecursive,
  installFakeSystemClaude,
  makeRunDir,
  rmDirSafe,
  sleep,
  startIsolatedServer,
} from './helpers/r327-harness.mjs';
import { buildValidNpmTarball, getStubClaudeBinary } from './helpers/tar-fixtures.mjs';

const EXPECTED_SOURCE_IDS = ['npmmirror', 'tencent', 'huawei', 'npmjs', 'official-native'];
const JOB_STATUSES = ['idle', 'running', 'done', 'cancelled', 'error'];
const JOB_STAGES = [
  'idle', 'resolving', 'downloading', 'verifying', 'extracting',
  'self-checking', 'activating', 'cancelling', 'done', 'cancelled', 'error',
];

function assertNoStore(headers, label) {
  const cc = String(headers['cache-control'] || headers['Cache-Control'] || '').toLowerCase();
  assert.ok(cc.includes('no-store'), `${label} 必须返回 Cache-Control: no-store，实际: ${cc || '(缺失)'}`);
}

async function withIsolatedEnv(tag, opts, fn) {
  const runDir = makeRunDir(tag);
  let stub = null;
  let srv = null;
  try {
    stub = await createMirrorStub(runDir);
    srv = await startIsolatedServer({ tag, existingRunDir: runDir, stub, ...opts });
    await fn({ runDir, stub, srv });
  } finally {
    if (srv) await srv.stop({ cleanupDir: false });
    if (stub) await stub.close();
    rmDirSafe(runDir);
  }
}

test('T01 [正常主路径·状态快照与测速单飞缓存] /status 结构与 /mirrors 5 源、并发单飞合并及 30s 缓存', async () => {
  await withIsolatedEnv('t01', { includeSystemPath: false }, async ({ stub, srv }) => {
    // 1. 初始 status 快照
    const st = await srv.api('GET', '/api/cli-installer/status');
    assert.equal(st.status, 200, `GET /api/cli-installer/status 应返 200，实际 ${st.status}: ${st.text}`);
    assertNoStore(st.headers, 'GET /api/cli-installer/status');
    assert.equal(st.json?.ok, true);
    for (const k of ['platform', 'arch', 'platformKey', 'supported', 'rosettaWarning', 'cliReady', 'activeCli', 'managed', 'job']) {
      assert.equal(Object.prototype.hasOwnProperty.call(st.json, k), true, `status 缺少字段 ${k}`);
    }
    assert.ok(JOB_STATUSES.includes(st.json.job.status), `非法 job.status: ${st.json.job.status}`);
    assert.ok(JOB_STAGES.includes(st.json.job.stage), `非法 job.stage: ${st.json.job.stage}`);
    assert.equal(st.json.job.status, 'idle');
    assert.equal(st.json.job.stage, 'idle');
    assert.equal(st.json.managed.installed, false);
    assert.equal(st.json.cliReady, false);

    // 2. 从未测速时的 mirrors 快照
    const m0 = await srv.api('GET', '/api/cli-installer/mirrors');
    assert.equal(m0.status, 200, `GET /api/cli-installer/mirrors 应返 200，实际 ${m0.status}`);
    assertNoStore(m0.headers, 'GET /api/cli-installer/mirrors');
    assert.equal(m0.json?.ok, true);
    assert.equal(m0.json.probedAt, null, '从未测速时 probedAt 须为 null');
    assert.deepEqual(
      m0.json.sources.map((s) => s.id),
      EXPECTED_SOURCE_IDS,
      'sources 必须精确包含 5 个内置源且顺序符合契约',
    );
    for (const s of m0.json.sources) {
      assert.equal(s.reachable, null, `${s.id}.reachable 初始应为 null`);
      assert.equal(s.latencyMs, null, `${s.id}.latencyMs 初始应为 null`);
      assert.equal(s.latestVersion, null, `${s.id}.latestVersion 初始应为 null`);
      assert.equal(s.viaProxy, false, `${s.id}.viaProxy 须为布尔 false`);
    }
    assert.equal(stub.state.requests.length, 0, 'GET /mirrors 不得触发实时外呼');

    // 3. 配置 tencent 最快，并发 3 个 probe 请求验证单飞合并
    stub.setChannel('npmmirror', { status: 200, latencyMs: 180, version: '2.1.358' });
    stub.setChannel('tencent', { status: 200, latencyMs: 40, version: '2.1.358' });
    stub.setChannel('huawei', { status: 200, latencyMs: 260, version: '2.1.358' });
    stub.setChannel('npmjs', { status: 503, latencyMs: 20 });
    stub.setChannel('official-native', { status: 503, latencyMs: 20 });
    stub.clearLogs();

    const probes = await Promise.all([
      srv.api('POST', '/api/cli-installer/probe', { force: false }),
      srv.api('POST', '/api/cli-installer/probe', { force: false }),
      srv.api('POST', '/api/cli-installer/probe', { force: false }),
    ]);
    for (const p of probes) {
      assert.equal(p.status, 200, `probe 应返 200，实际 ${p.status}: ${p.text}`);
      assertNoStore(p.headers, 'POST /api/cli-installer/probe');
      assert.equal(p.json?.ok, true);
      assert.equal(p.json.recommendedSource, 'tencent', '应推荐延迟最低的国内镜像 tencent');
      assert.ok(typeof p.json.probedAt === 'string' && p.json.probedAt.length > 0);
    }
    assert.ok(stub.hitsFor('tencent').length === 1, `3 个并发 probe 必须单飞合并，tencent 实际命中 ${stub.hitsFor('tencent').length} 次`);
    assert.ok(stub.hitsFor('npmmirror').length === 1, `3 个并发 probe 必须单飞合并，npmmirror 实际命中 ${stub.hitsFor('npmmirror').length} 次`);
    assert.ok(stub.hitsFor('huawei').length === 1, `3 个并发 probe 必须单飞合并，huawei 实际命中 ${stub.hitsFor('huawei').length} 次`);

    // 4. 30s 缓存期内再次 probe 与 GET /mirrors 不触发外呼
    const beforeCacheHits = stub.state.requests.length;
    const pCached = await srv.api('POST', '/api/cli-installer/probe', { force: false });
    assert.equal(pCached.status, 200);
    assert.equal(pCached.json.cached, true, '缓存期内 force:false 应返回 cached:true');
    const mCached = await srv.api('GET', '/api/cli-installer/mirrors');
    assert.equal(mCached.status, 200);
    assert.equal(mCached.json.cached, true);
    assert.equal(stub.state.requests.length, beforeCacheHits, '缓存期内不得重复外呼');

    // 5. force:true 强制重新测速
    const pForced = await srv.api('POST', '/api/cli-installer/probe', { force: true });
    assert.equal(pForced.status, 200);
    assert.equal(pForced.json.cached, false, 'force:true 必须重新探测并标 cached:false');
    assert.ok(stub.state.requests.length > beforeCacheHits, 'force:true 必须重新发起外呼');
  });
});

test('T02 [正常主路径·自动择优安装与真实 SSE 6 阶段进度流] 实测下载字节、ETA 平滑、自检激活与终态收敛', async () => {
  await withIsolatedEnv('t02', { includeSystemPath: false }, async ({ runDir, stub, srv }) => {
    const bigTar = buildValidNpmTarball(stub.binDir, {
      version: '2.1.358',
      extraEntries: [{ name: 'package/filler.bin', typeflag: '0', content: Buffer.alloc(700 * 1024, 0x41), mode: 0o644 }],
      gzipLevel: 0,
    });
    assert.ok(bigTar.length > 600 * 1024, `测试归档需 > 600 KiB，实际 ${bigTar.length}`);

    stub.setChannel('npmmirror', {
      status: 200, latencyMs: 20, version: '2.1.358', tarball: bigTar,
      chunkBytes: 64 * 1024, chunkIntervalMs: 120,
    });
    stub.setChannel('tencent', { status: 503, latencyMs: 10 });
    stub.setChannel('huawei', { status: 200, latencyMs: 90, version: '2.1.358', tarball: bigTar });
    stub.clearLogs();

    const start = await srv.api('POST', '/api/cli-installer/install', {
      source: 'auto', version: '2.1.358', autoFallback: true, activate: true,
    });
    assert.equal(start.status, 202, `install 应返 202，实际 ${start.status}: ${start.text}`);
    assertNoStore(start.headers, 'POST /api/cli-installer/install');
    const jobId = start.json?.jobId;
    assert.ok(typeof jobId === 'string' && jobId.length > 0, 'install 必须返回非空 jobId');

    const sse = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(jobId)}`);
    try {
      const hdr = await sse.headersPromise;
      assert.equal(hdr.status, 200);
      assert.ok(String(hdr.headers['content-type'] || '').includes('text/event-stream'), 'SSE content-type 错误');
      assertNoStore(hdr.headers, 'GET /api/cli-installer/stream');
      assert.equal(String(hdr.headers['x-accel-buffering'] || '').toLowerCase(), 'no', 'SSE 须带 X-Accel-Buffering: no');

      const snap = await sse.waitForEvent('snapshot', 5_000);
      assert.equal(snap.data.jobId, jobId);

      const done = await sse.waitForEvent('done', 25_000);
      assert.equal(done.data.jobId, jobId);
      assert.equal(done.data.status, 'done');
      assert.equal(done.data.stage, 'done');
      assert.equal(done.data.version, '2.1.358');
      assert.equal(done.data.activated, true);
      assert.equal(done.data.effectiveSource, 'managed');
      assert.ok(typeof done.data.path === 'string' && fs.existsSync(done.data.path), 'done.path 必须指向真实落盘二进制');

      // 校验阶段流转与进度帧契约
      const stages = sse.events.filter((e) => e.event === 'stage').map((e) => e.data.stage);
      for (const required of ['resolving', 'downloading', 'verifying', 'extracting', 'self-checking', 'activating']) {
        assert.ok(stages.includes(required), `SSE 缺少阶段 ${required}，实际阶段序列: ${stages.join(' -> ')}`);
      }
      const progressEvents = sse.events.filter((e) => e.event === 'progress');
      assert.ok(progressEvents.length >= 2, `慢速流应产生多条 progress 事件，实际 ${progressEvents.length}`);
      const firstProg = progressEvents[0].data;
      assert.equal(firstProg.jobId, jobId);
      assert.equal(firstProg.totalBytes, bigTar.length);
      if (firstProg.receivedBytes < 512 * 1024) {
        assert.equal(firstProg.etaSeconds, null, '下载初期不足 512 KiB 时 etaSeconds 必须为 null');
      }
      assert.ok(progressEvents.some((e) => e.data.percent !== null && e.data.percent > 0), '有 Content-Length 时 percent 须递增');

      // 校验 status 终态与正式目录无残包
      const after = await srv.api('GET', '/api/cli-installer/status');
      assert.equal(after.status, 200);
      assert.equal(after.json.cliReady, true);
      assert.equal(after.json.managed.installed, true);
      assert.equal(after.json.managed.version, '2.1.358');
      assert.equal(after.json.managed.active, true);
      assert.equal(after.json.activeCli.method, 'managed');
      assert.equal(after.json.activeCli.source, 'managed');
      assert.equal(after.json.activeCli.effectiveSource, 'managed');

      const versionDir = path.dirname(done.data.path);
      const leftoverArchives = findFilesRecursive(versionDir, (p) => /\.(tgz|tar\.gz)$/i.test(p));
      assert.deepEqual(leftoverArchives, [], `正式版本目录不得残留压缩包: ${leftoverArchives.join(', ')}`);
      assert.equal(stub.hitsFor('official-native').length, 0, 'auto 国内成功时不得访问 official-native');
    } finally {
      sse.close();
    }

    // 终态后再次订阅同一 jobId：仅收 1 条 snapshot 并立刻关闭
    const replay = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(jobId)}`);
    try {
      const closed = await replay.waitForClose(5_000);
      assert.equal(closed, true, '已终态任务订阅 SSE 必须立即关闭');
      assert.equal(replay.events.length, 1, `已终态任务 SSE 必须仅推 1 条 snapshot，实际 ${replay.events.length}`);
      assert.equal(replay.events[0].event, 'snapshot');
      assert.equal(replay.events[0].data.status, 'done');
    } finally {
      replay.close();
    }
    assert.ok(fs.existsSync(runDir));
  });
});

test('T03 [正常主路径+错误路径·自动切备源与国内全败绝不静默切官方] fallback 通知及官方代理提醒文案', async () => {
  await withIsolatedEnv('t03', { includeSystemPath: false }, async ({ stub, srv }) => {
    const tar = buildValidNpmTarball(stub.binDir, { version: '2.1.358' });

    // A. npmmirror 502 -> 自动切 tencent 成功
    stub.setChannel('npmmirror', { status: 502, latencyMs: 10 });
    stub.setChannel('tencent', { status: 200, latencyMs: 20, version: '2.1.358', tarball: tar });
    stub.setChannel('huawei', { status: 200, latencyMs: 50, version: '2.1.358', tarball: tar });
    stub.setChannel('npmjs', { status: 503, latencyMs: 10 });
    stub.setChannel('official-native', { status: 200, latencyMs: 10, version: '2.1.358' });
    stub.clearLogs();

    const r1 = await srv.api('POST', '/api/cli-installer/install', { source: 'auto', autoFallback: true, activate: false });
    assert.equal(r1.status, 202, `install(A) 应返 202，实际 ${r1.status}: ${r1.text}`);
    const sse1 = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r1.json.jobId)}`);
    try {
      const fb = await sse1.waitForEvent('fallback', 15_000);
      assert.equal(fb.data.fromSource, 'npmmirror');
      assert.equal(fb.data.toSource, 'tencent');
      assert.equal(fb.data.toSourceLabel, '腾讯云镜像');
      const done = await sse1.waitForEvent('done', 15_000);
      assert.equal(done.data.source, 'tencent');
      assert.equal(stub.hitsFor('official-native').length, 0, '严禁静默切往 official-native');
    } finally {
      sse1.close();
    }

    // B. 全部源测速不可达 -> probe 仍返 200 且 recommendedSource:null
    stub.setChannel('npmmirror', { status: 503, latencyMs: 10 });
    stub.setChannel('tencent', { status: 503, latencyMs: 10 });
    stub.setChannel('huawei', { status: 503, latencyMs: 10 });
    stub.setChannel('npmjs', { status: 503, latencyMs: 10 });
    stub.setChannel('official-native', { status: 503, latencyMs: 10 });
    const pAll = await srv.api('POST', '/api/cli-installer/probe', { force: true });
    assert.equal(pAll.status, 200);
    assert.equal(pAll.json.recommendedSource, null, '全源不可达时 recommendedSource 须为 null');

    // C. 国内 3 家全败且无代理/npmjs 不可达 -> 快速失败且绝不静默切 official-native，提示含官方代理提醒
    stub.clearLogs();
    const t0 = Date.now();
    const r2 = await srv.api('POST', '/api/cli-installer/install', { source: 'auto', autoFallback: true });
    assert.equal(r2.status, 202);
    const sse2 = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r2.json.jobId)}`);
    try {
      const errEvt = await sse2.waitForEvent('error', 30_000);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 30_000, `断网无代理应在 30s 内快速失败，实际耗时 ${elapsed}ms`);
      assert.equal(errEvt.data.errorCode, 'SOURCE_UNREACHABLE');
      assert.equal(errEvt.data.cleaned, true);
      const combinedMsg = `${errEvt.data.error || ''} ${errEvt.data.recoveryHint || ''}`;
      assert.ok(
        combinedMsg.includes('国内镜像暂时不可用，若你有代理/VPN，可切换官方通道下载'),
        `国内全败提示必须包含官方代理/VPN提醒，实际: ${combinedMsg}`,
      );
      assert.equal(stub.hitsFor('official-native').length, 0, '国内镜像全败绝不允许静默请求 official-native');
    } finally {
      sse2.close();
    }
  });
});

test('T04 [边界·无 Content-Length、断开不中止后台与最多保留 2 个版本] percent/eta 置空与旧版本清理', async () => {
  await withIsolatedEnv('t04', { includeSystemPath: false }, async ({ stub, srv }) => {
    const tar356 = buildValidNpmTarball(stub.binDir, { version: '2.1.356' });
    const tar357 = buildValidNpmTarball(stub.binDir, { version: '2.1.357' });
    const tar358 = buildValidNpmTarball(stub.binDir, {
      version: '2.1.358',
      extraEntries: [{ name: 'package/pad.bin', typeflag: '0', content: Buffer.alloc(160 * 1024, 0x42), mode: 0o644 }],
      gzipLevel: 0,
    });

    // 无 Content-Length 分块流 + 客户端断开不中止后台
    stub.setChannel('npmmirror', {
      status: 200, latencyMs: 10, version: '2.1.358', tarball: tar358,
      omitContentLength: true, chunkBytes: 32 * 1024, chunkIntervalMs: 150,
    });
    const r = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version: '2.1.358', autoFallback: false });
    assert.equal(r.status, 202, `install 应返 202，实际 ${r.status}`);
    const jobId = r.json.jobId;
    const sseA = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(jobId)}`);
    const prog = await sseA.waitForEvent('progress', 10_000);
    assert.equal(prog.data.totalBytes, null, '无 Content-Length 时 totalBytes 须为 null');
    assert.equal(prog.data.percent, null, '无 Content-Length 时 percent 须为 null');
    assert.equal(prog.data.etaSeconds, null, '无 Content-Length 时 etaSeconds 须为 null');
    sseA.close(); // 中途断开订阅

    const sseB = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(jobId)}`);
    try {
      const done = await sseB.waitForEvent('done', 15_000);
      assert.equal(done.data.version, '2.1.358', '客户端断开不得中止后台安装');
    } finally {
      sseB.close();
    }

    // 顺序安装 3 个版本，核验最多保留最近 2 个托管版本
    for (const [ver, tar] of [['2.1.356', tar356], ['2.1.357', tar357]]) {
      stub.setChannel('npmmirror', {
        status: 200, latencyMs: 5, version: ver, tarball: tar,
        omitContentLength: false, chunkBytes: 0, chunkIntervalMs: 0,
      });
      const res = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version: ver, autoFallback: false });
      assert.equal(res.status, 202);
      const s = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(res.json.jobId)}`);
      try {
        await s.waitForEvent('done', 15_000);
      } finally {
        s.close();
      }
    }
    const st = await srv.api('GET', '/api/cli-installer/status');
    assert.equal(st.status, 200);
    assert.ok(st.json.managed.retainedVersions <= 2, `最多保留 2 个托管版本，实际 ${st.json.managed.retainedVersions}`);
  });
});

test('T05 [边界·取消幂等、cancelling 态锁定、未知 jobId 与重启清理遗留暂存] 安全取消与脏目录回收', async () => {
  await withIsolatedEnv('t05', { includeSystemPath: false }, async ({ runDir, stub, srv }) => {
    // 1. 空态取消幂等
    const cIdle = await srv.api('POST', '/api/cli-installer/cancel', {});
    assert.equal(cIdle.status, 200, `空态取消应返 200，实际 ${cIdle.status}: ${cIdle.text}`);
    assert.equal(cIdle.json.ok, true);
    assert.equal(cIdle.json.cancelled, false);
    assert.equal(cIdle.json.state, 'idle');

    // 2. 启动慢速下载并中途取消
    const slowTar = buildValidNpmTarball(stub.binDir, {
      version: '2.1.358',
      extraEntries: [{ name: 'package/slow.bin', typeflag: '0', content: Buffer.alloc(1024 * 1024, 0x55), mode: 0o644 }],
      gzipLevel: 0,
    });
    stub.setChannel('npmmirror', {
      status: 200, latencyMs: 10, version: '2.1.358', tarball: slowTar,
      chunkBytes: 16 * 1024, chunkIntervalMs: 200,
    });
    const start = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version: '2.1.358', autoFallback: false });
    assert.equal(start.status, 202);
    const jobId = start.json.jobId;
    const sse = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(jobId)}`);
    try {
      await sse.waitForEvent('progress', 10_000);

      // 传未知 jobId 调取消 -> 404 且不影响活跃任务
      const cBad = await srv.api('POST', '/api/cli-installer/cancel', { jobId: 'cli-nonexistent-999' });
      assert.equal(cBad.status, 404, `活跃期传未知 jobId 取消应返 404，实际 ${cBad.status}`);
      assert.equal(cBad.json.code, 'JOB_NOT_FOUND');

      const stStillRunning = await srv.api('GET', '/api/cli-installer/status');
      assert.equal(stStillRunning.json.job.status, 'running', '未知 jobId 取消绝不能影响活跃任务');

      // 正确取消活跃任务
      const cOk = await srv.api('POST', '/api/cli-installer/cancel', { jobId });
      assert.equal(cOk.status, 200);
      assert.equal(cOk.json.ok, true);
      assert.equal(cOk.json.cancelled, true);
      assert.equal(cOk.json.state, 'cancelling');

      const cancelled = await sse.waitForEvent('cancelled', 10_000);
      assert.equal(cancelled.data.status, 'cancelled');
      assert.equal(cancelled.data.stage, 'cancelled');
      assert.equal(cancelled.data.cleaned, true);

      // 取消终态再次传同一 jobId 幂等返 200 { cancelled: false, state: "cancelled" }
      const cAgain = await srv.api('POST', '/api/cli-installer/cancel', { jobId });
      assert.equal(cAgain.status, 200);
      assert.equal(cAgain.json.cancelled, false);
      assert.equal(cAgain.json.state, 'cancelled');
    } finally {
      sse.close();
    }

    // 3. 真实流式下载进行中异常终止（SIGKILL），黑盒验证磁盘残留暂存文件在重启后自动清理且服务可继续安装
    const watchRoots = [
      path.join(runDir, 'home'),
      path.join(runDir, 'tmp'),
    ];
    const snapshotFiles = () => {
      const map = new Map();
      for (const root of watchRoots) {
        for (const full of findFilesRecursive(root, (_p, e) => e.isFile())) {
          try {
            map.set(full, fs.statSync(full).size);
          } catch { /* ignore transient race */ }
        }
      }
      return map;
    };
    const snapshotDirs = () => {
      const set = new Set();
      for (const root of watchRoots) {
        for (const full of findFilesRecursive(root, (_p, e) => e.isDirectory())) {
          set.add(full);
        }
      }
      return set;
    };

    const beforeFiles = snapshotFiles();
    const beforeDirs = snapshotDirs();

    const crashTar = buildValidNpmTarball(stub.binDir, {
      version: '2.1.358',
      extraEntries: [{ name: 'package/crash-pad.bin', typeflag: '0', content: Buffer.alloc(1024 * 1024, 0x66), mode: 0o644 }],
      gzipLevel: 0,
    });
    stub.setChannel('npmmirror', {
      status: 200, latencyMs: 10, version: '2.1.358', tarball: crashTar,
      chunkBytes: 32 * 1024, chunkIntervalMs: 180,
    });

    const crashStart = await srv.api('POST', '/api/cli-installer/install', {
      source: 'npmmirror', version: '2.1.358', autoFallback: false,
    });
    assert.equal(crashStart.status, 202, `断电测试 install 应返 202，实际 ${crashStart.status}: ${crashStart.text}`);
    const crashJobId = crashStart.json.jobId;
    const crashSse = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(crashJobId)}`);
    try {
      await crashSse.waitForEvent(
        (e) => e.event === 'progress' && e.data?.stage === 'downloading' && Number(e.data?.receivedBytes || 0) > 0,
        10_000,
      );
      const diskWaitEnd = Date.now() + 3_000;
      while (Date.now() < diskWaitEnd) {
        const cur = snapshotFiles();
        let sawNonEmptyNewFile = false;
        for (const [fp, sz] of cur.entries()) {
          if (!beforeFiles.has(fp) && sz > 0 && !/\.json$/i.test(fp)) {
            sawNonEmptyNewFile = true;
            break;
          }
        }
        if (sawNonEmptyNewFile) break;
        await sleep(60);
      }
      // 直接 SIGKILL 模拟断电/异常崩溃，不走优雅退出清理
      await srv.killNow({ cleanupDir: false });
    } finally {
      crashSse.close();
    }

    const afterKillFiles = snapshotFiles();
    const newFilesAfterKill = [];
    for (const [fp, sz] of afterKillFiles.entries()) {
      if (!beforeFiles.has(fp) && sz > 0) newFilesAfterKill.push({ path: fp, size: sz });
    }
    const nonJsonLeftovers = newFilesAfterKill.filter((f) => !/\.json$/i.test(f.path));
    const trackedLeftoverFiles = nonJsonLeftovers.length > 0 ? nonJsonLeftovers : newFilesAfterKill;
    assert.ok(
      trackedLeftoverFiles.length >= 1,
      `下载中异常终止（SIGKILL）后应在隔离目录遗留未完成暂存文件，实际新增文件: ${JSON.stringify(newFilesAfterKill)}`,
    );
    const afterKillDirs = snapshotDirs();
    const trackedLeftoverJobDirs = [...afterKillDirs].filter((d) => !beforeDirs.has(d) && d.includes(crashJobId));

    const srv2 = await startIsolatedServer({
      tag: 't05-restart', existingRunDir: runDir, stub, includeSystemPath: false,
    });
    try {
      const cleanDeadline = Date.now() + 5_000;
      while (Date.now() < cleanDeadline) {
        const filesGone = trackedLeftoverFiles.every((f) => !fs.existsSync(f.path));
        const dirsGone = trackedLeftoverJobDirs.every((d) => !fs.existsSync(d));
        if (filesGone && dirsGone) break;
        await sleep(100);
      }
      for (const f of trackedLeftoverFiles) {
        assert.equal(fs.existsSync(f.path), false, `服务重启后应自动清理上次遗留暂存文件: ${f.path}`);
      }
      for (const d of trackedLeftoverJobDirs) {
        assert.equal(fs.existsSync(d), false, `服务重启后应自动清理上次遗留任务暂存目录: ${d}`);
      }

      // 重启后服务无卡死、回归 idle，且可正常发起并完成下一次安装
      const stRestarted = await srv2.api('GET', '/api/cli-installer/status');
      assert.equal(stRestarted.status, 200);
      assert.equal(stRestarted.json.job.status, 'idle', '服务重启清理后应处于 idle 状态');

      const fastTar = buildValidNpmTarball(stub.binDir, { version: '2.1.358' });
      stub.setChannel('npmmirror', {
        status: 200, latencyMs: 10, version: '2.1.358', tarball: fastTar,
        chunkBytes: 0, chunkIntervalMs: 0,
      });
      const nextStart = await srv2.api('POST', '/api/cli-installer/install', {
        source: 'npmmirror', version: '2.1.358', autoFallback: false, activate: true,
      });
      assert.equal(nextStart.status, 202, `重启后再次安装应返 202，实际 ${nextStart.status}: ${nextStart.text}`);
      const nextSse = srv2.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(nextStart.json.jobId)}`);
      try {
        const done = await nextSse.waitForEvent('done', 15_000);
        assert.equal(done.data.status, 'done');
        assert.equal(done.data.version, '2.1.358');
      } finally {
        nextSse.close();
      }
    } finally {
      await srv2.stop({ cleanupDir: false });
    }
  });
});

test('T06 [边界·已有系统 CLI 与手动覆盖诚实反馈] override 不伪报激活，activate 安全切换与非布尔校验', async () => {
  const runDir = makeRunDir('t06');
  const stub = await createMirrorStub(runDir);
  const sysBinDir = path.join(runDir, 'sys-claude-bin');
  const sysClaude = installFakeSystemClaude(sysBinDir, '2.1.300');
  const srv = await startIsolatedServer({
    tag: 't06', existingRunDir: runDir, stub, fakePathDirs: [sysBinDir], includeSystemPath: false,
  });
  try {
    // 经公开接口设置手动覆盖路径（不直接写私有配置文件）
    const setOverride = await srv.api('PUT', '/api/claude-active', { path: sysClaude });
    assert.equal(setOverride.status, 200, `前置设置手动覆盖应返 200，实际 ${setOverride.status}: ${setOverride.text}`);

    const tar = buildValidNpmTarball(stub.binDir, { version: '2.1.358' });
    stub.setChannel('npmmirror', { status: 200, latencyMs: 10, version: '2.1.358', tarball: tar });

    // 存在手动覆盖时安装 activate:true，终态必须诚实报告 override 且 activated:false
    const r = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version: '2.1.358', activate: true });
    assert.equal(r.status, 202, `install 应返 202，实际 ${r.status}: ${r.text}`);
    const sse = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r.json.jobId)}`);
    let managedPath;
    try {
      const done = await sse.waitForEvent('done', 15_000);
      assert.equal(done.data.effectiveSource, 'override', '存在手动覆盖时不得伪报 managed');
      assert.equal(done.data.activated, false, '存在手动覆盖时 activated 须为 false');
      managedPath = done.data.path;
    } finally {
      sse.close();
    }

    // 非布尔参数 -> 400 INVALID_INPUT
    const badAct = await srv.api('POST', '/api/cli-installer/activate', { preferOverSystem: 'yes' });
    assert.equal(badAct.status, 400);
    assert.equal(badAct.json.code, 'INVALID_INPUT');

    // preferOverSystem:true 清除手动覆盖并切换托管版
    const actOn = await srv.api('POST', '/api/cli-installer/activate', { preferOverSystem: true });
    assert.equal(actOn.status, 200);
    assert.equal(actOn.json.preferOverSystem, true);
    assert.equal(actOn.json.activated, true);
    assert.equal(actOn.json.effectiveSource, 'managed');
    assert.equal(actOn.json.activeCli.method, 'managed');
    assert.equal(actOn.json.activeCli.source, 'managed');

    // preferOverSystem:false 回落系统 CLI
    const actOff = await srv.api('POST', '/api/cli-installer/activate', { preferOverSystem: false });
    assert.equal(actOff.status, 200);
    assert.equal(actOff.json.preferOverSystem, false);
    assert.equal(actOff.json.activated, false);
    assert.equal(actOff.json.effectiveSource, 'system');

    // PUT /api/claude-active 传入托管路径时转为 preferOverSystem:true，不产生带版本号的手动覆盖
    const putManaged = await srv.api('PUT', '/api/claude-active', { path: managedPath });
    assert.equal(putManaged.status, 200, `PUT /api/claude-active 传托管路径应返 200，实际 ${putManaged.status}`);
    const installs = await srv.api('GET', '/api/claude-installs');
    assert.equal(installs.status, 200);
    assert.equal(installs.json.overrideDead, false, '托管路径切换不应触发失效手动覆盖');
  } finally {
    await srv.stop({ cleanupDir: false });
    await stub.close();
    rmDirSafe(runDir);
  }
});

test('T07 [边界·未装启用 404、三态幂等卸载与防越权删除] 外部哨兵与符号链保护、卸载回落系统 CLI', async () => {
  const runDir = makeRunDir('t07');
  const stub = await createMirrorStub(runDir);
  const sysBinDir = path.join(runDir, 'sys-claude-bin');
  installFakeSystemClaude(sysBinDir, '2.1.300');
  const sentinelPath = path.join(runDir, 'outside-sentinel.txt');
  fs.writeFileSync(sentinelPath, 'DO-NOT-DELETE');
  const srv = await startIsolatedServer({
    tag: 't07', existingRunDir: runDir, stub, fakePathDirs: [sysBinDir], includeSystemPath: false,
  });
  try {
    // 未装托管版启用 -> 404 MANAGED_NOT_INSTALLED
    const notInst = await srv.api('POST', '/api/cli-installer/activate', { preferOverSystem: true });
    assert.equal(notInst.status, 404, `未装启用应返 404，实际 ${notInst.status}`);
    assert.equal(notInst.json?.code, 'MANAGED_NOT_INSTALLED', `未装启用错误码应为 MANAGED_NOT_INSTALLED，实际: ${notInst.text.slice(0, 120)}`);

    // 未装托管版卸载 -> 200 removed:false 幂等
    const delEmpty = await srv.api('DELETE', '/api/cli-installer/managed', {});
    assert.equal(delEmpty.status, 200);
    assert.equal(delEmpty.json.ok, true);
    assert.equal(delEmpty.json.removed, false);
    assert.equal(delEmpty.json.pendingCleanup, false);
    assert.equal(delEmpty.json.overrideCleared, false);

    // 安装并激活托管版
    const tar = buildValidNpmTarball(stub.binDir, { version: '2.1.358' });
    stub.setChannel('npmmirror', { status: 200, latencyMs: 5, version: '2.1.358', tarball: tar });
    const r = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version: '2.1.358', activate: true });
    assert.equal(r.status, 202);
    const sse = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r.json.jobId)}`);
    let managedPath;
    try {
      const done = await sse.waitForEvent('done', 15_000);
      managedPath = done.data.path;
    } finally {
      sse.close();
    }

    // 在托管目录内埋入指向外部哨兵文件的符号链，卸载不得删到外部哨兵
    try {
      fs.symlinkSync(sentinelPath, path.join(path.dirname(managedPath), 'outside-link'));
    } catch { /* ignore */ }

    const delOk = await srv.api('DELETE', '/api/cli-installer/managed', {});
    assert.equal(delOk.status, 200);
    assert.equal(delOk.json.ok, true);
    assert.equal(delOk.json.removed, true);
    assert.equal(delOk.json.pendingCleanup, false);
    assert.equal(delOk.json.fallbackActiveCli?.installed, true, '卸载托管版后应回落至系统 CLI');
    assert.equal(fs.existsSync(sentinelPath), true, '托管目录外哨兵文件绝不能被卸载删除');
    assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'DO-NOT-DELETE');
    assert.ok(fs.existsSync(path.join(sysBinDir, 'claude')), '系统 CLI 绝不能被卸载删除');

    // 重复卸载幂等
    const delAgain = await srv.api('DELETE', '/api/cli-installer/managed', {});
    assert.equal(delAgain.status, 200);
    assert.equal(delAgain.json.removed, false);
    assert.equal(delAgain.json.pendingCleanup, false);

    // 验证 getStubClaudeBinary 导出正常无未使用警告
    assert.ok(getStubClaudeBinary(stub.binDir, '2.1.358').length > 0);
  } finally {
    await srv.stop({ cleanupDir: false });
    await stub.close();
    rmDirSafe(runDir);
  }
});
