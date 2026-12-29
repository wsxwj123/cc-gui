// r343 前端纯函数白盒单元测试（零 DOM / React 依赖，裸 node 运行）。
import assert from 'node:assert/strict';
import {
  MAX_GALLERY_ITEMS,
  analyzeBashCommand,
  clearInlineMediaCaches,
  collectMarkdownInlineMediaKeys,
  extractTurnGalleryItems,
  imageBlockFingerprint,
  loadInlineMediaBlob,
  normalizeMediaDedupeKey,
  parseChatMediaTarget,
  preprocessChatInlineMedia,
  probeInlineMedia,
  splitShellCommands,
} from '../../client/src/utils/chatInlineMedia.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('r343 前端纯函数白盒单元测试');

await test('parseChatMediaTarget: 19 类本地路径、file:// 编码中文/空格、..foo.png 与 POSIX 冒号放行', () => {
  const ws = '/Users/alice/project';
  const r1 = parseChatMediaTarget('./out/chart.png', { workspaceRoot: ws });
  assert.equal(r1.kind, 'local');
  assert.equal(r1.mediaKind, 'image');
  assert.equal(r1.path, '/Users/alice/project/out/chart.png');
  assert.ok(r1.streamUrl.startsWith('/api/files/inline-media?path='));
  assert.ok(r1.streamUrl.includes('within='));

  const rDotDot = parseChatMediaTarget('./out/..foo.png', { workspaceRoot: ws });
  assert.equal(rDotDot.kind, 'local');
  assert.equal(rDotDot.path, '/Users/alice/project/out/..foo.png');

  const rFileUri = parseChatMediaTarget('file:///Users/alice/project/%E4%B8%AD%E6%96%87/my%20pic.avif', { workspaceRoot: ws });
  assert.equal(rFileUri.kind, 'local');
  assert.equal(rFileUri.mediaKind, 'image');
  assert.equal(rFileUri.path, '/Users/alice/project/中文/my pic.avif');

  const rWinFileUri = parseChatMediaTarget('file:///C:/repo/out.mp4', { workspaceRoot: 'C:\\repo' });
  assert.equal(rWinFileUri.kind, 'local');
  assert.equal(rWinFileUri.mediaKind, 'video');
  assert.equal(rWinFileUri.path, 'C:/repo/out.mp4');

  const rPosixColon = parseChatMediaTarget('./out/shot 12:30.png', { workspaceRoot: ws });
  assert.equal(rPosixColon.kind, 'local');

  const rWinColon = parseChatMediaTarget('C:\\repo\\a.png:hidden', { workspaceRoot: 'C:\\repo' });
  assert.equal(rWinColon.kind, 'blocked');
  assert.equal(rWinColon.reason, 'ads-or-colon');
});

await test('parseChatMediaTarget: 精准拦截站内 /api/...（含折叠与回环 URL），放行外域 /api/ 图床进远程确认', () => {
  const opts = { workspaceRoot: '/ws', currentOrigin: 'http://localhost:6677' };
  for (const blockedApi of [
    '/api/files/read?path=/Users/me/private.png&raw=1',
    '/foo/../api/files/read?path=/a.png&raw=1',
    '/foo/..//api/files/read?path=/a.png&raw=1',
    '/foo/..%2f/api/files/read?path=/a.png&raw=1',
    'http://127.0.0.1:6677/api/files/inline-media?path=/other/a.png&within=/other',
    'http://127.0.0.1:6677//api/files/read?path=/a.png&raw=1',
    'http://localhost:6677/api/files/read?path=/a.png&raw=1',
    'http://localhost.:6677/api/files/read?path=/a.png&raw=1',
    'http://a.localhost:6677/api/files/read?path=/a.png&raw=1',
    'http://a.localhost.:6677/api/files/read?path=/a.png&raw=1',
    'http://[::1]:6677/api/files/read?path=/a.png&raw=1',
    'http://[::]:6677/api/files/read?path=/a.png&raw=1',
    'http://[::ffff:127.0.0.1]:6677/api/files/read?path=/a.png&raw=1',
    'http://[::ffff:0.0.0.0]:6677/api/files/read?path=/a.png&raw=1',
  ]) {
    const r = parseChatMediaTarget(blockedApi, opts);
    assert.equal(r.kind, 'blocked', `should block ${blockedApi}`);
    assert.equal(r.reason, 'internal-api-url');
  }

  const extCdn = parseChatMediaTarget('https://cdn.example.com/api/v1/chart.png?token=secret', opts);
  assert.equal(extCdn.kind, 'remote');
  assert.equal(extCdn.remoteKind, 'image');
  assert.equal(extCdn.displayOrigin, 'https://cdn.example.com');
  assert.equal(extCdn.displayPath, '/api/v1/chart.png');
  assert.ok(!extCdn.displayPath.includes('secret'));

  const extVideo = parseChatMediaTarget('https://example.com/clip.mp4?secret=tok', opts);
  assert.equal(extVideo.kind, 'remote');
  assert.equal(extVideo.remoteKind, 'av');
  assert.equal(extVideo.mediaKind, 'video');
});

await test('parseChatMediaTarget: 危险协议、保留名、编码分隔符、非本机 file:// 与超大 data URI', () => {
  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '//evil.example/a.png',
    '/\\evil\\a.png',
    'file://evil.host/a.png',
    'file://user@localhost/a.png',
    'file://localhost:8080/a.png',
    'file:////host/share/a.png',
    './dir/a%2fb.png',
    './dir/CON%5ca.png',
    'C:\\ws\\CON\\a.png',
    './nul .mp4',
    './COM\u00b9.png',
    './a.png::$DATA',
    '../../escape.png',
  ]) {
    const r = parseChatMediaTarget(bad, { workspaceRoot: '/ws' });
    assert.equal(r.kind, 'blocked', `expected blocked for ${bad}, got ${JSON.stringify(r)}`);
  }

  // 10,000 字符合法 data:image/png（大于 4096 路径上限且小于 300k 上限）必须正常解析放行
  const medB64 = `data:image/png;base64,${'A'.repeat(10_000)}`;
  const rMed = parseChatMediaTarget(medB64, { workspaceRoot: '/ws' });
  assert.equal(rMed.kind, 'data-image', '10,000 字符合法 data:image/png 不得被 4096 上限拦截');
  assert.equal(Boolean(rMed.oversized), false);
  assert.equal(rMed.src, medB64);

  // 非 data: 路径超过 4096 字符仍应拦截
  const longLocal = `/ws/${'a'.repeat(4200)}.png`;
  const rLongLocal = parseChatMediaTarget(longLocal, { workspaceRoot: '/ws' });
  assert.equal(rLongLocal.kind, 'blocked');
  assert.equal(rLongLocal.reason, 'invalid');

  // 裸隐藏文件 .png 拒收为 unsupported
  const rBareHidden = parseChatMediaTarget('./.png', { workspaceRoot: '/ws' });
  assert.notEqual(rBareHidden.kind, 'local');

  const bigB64 = `data:image/png;base64,${'A'.repeat(300_500)}`;
  const rBig = parseChatMediaTarget(bigB64, { workspaceRoot: '/ws' });
  assert.equal(rBig.kind, 'data-image');
  assert.equal(rBig.oversized, true);
  assert.ok(rBig.note);

  const svgData = 'data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3C%2Fsvg%3E';
  const rSvg = parseChatMediaTarget(svgData, {
    workspaceRoot: '/ws',
    sanitizeSvg: (raw) => (raw.includes('<svg') ? 'data:image/svg+xml;charset=utf-8,clean' : null),
  });
  assert.equal(rSvg.kind, 'data-image');
  assert.equal(rSvg.isSvg, true);
  assert.equal(rSvg.src, 'data:image/svg+xml;charset=utf-8,clean');
});

await test('preprocessChatInlineMedia: 独立行 file:// 与音视频转换、围栏免疫与流式末行保护', () => {
  const md = [
    'file:///ws/out/a.png',
    '/ws/out/demo.mp4',
    '```bash',
    '/ws/out/in-fence.mp4',
    'file:///ws/out/in-fence.png',
    '```',
    '    /ws/out/indented.mp3',
    '/ws/out/tail.mp3',
  ].join('\n');

  const settled = preprocessChatInlineMedia(md, false);
  assert.ok(settled.includes('![](file:///ws/out/a.png)'));
  assert.ok(settled.includes('![](/ws/out/demo.mp4)'));
  assert.ok(!settled.includes('![](/ws/out/in-fence.mp4)'));
  assert.ok(!settled.includes('![](file:///ws/out/in-fence.png)'));
  assert.ok(!settled.includes('![](/ws/out/indented.mp3)'));
  assert.ok(settled.includes('![](/ws/out/tail.mp3)'));

  const streaming = preprocessChatInlineMedia(md, true);
  assert.ok(!streaming.includes('![](/ws/out/tail.mp3)'), '流式末行不得提前转换');
});

await test('splitShellCommands & analyzeBashCommand: 双平台转义、只读跳过、重定向例外与 ffmpeg -i 排除', () => {
  const ro = analyzeBashCommand('ls output && find . -name "*.png" && git status');
  assert.equal(ro.skipAll, true);

  const del = analyzeBashCommand('rm -f old.png && stat check.mp4');
  assert.equal(del.skipAll, true);

  const heredoc = analyzeBashCommand("cat <<'EOF' > out/diagram.svg\n<svg/>\nEOF");
  assert.equal(heredoc.skipAll, false);
  assert.ok(heredoc.outputs.includes('out/diagram.svg'));

  const echoSvg = analyzeBashCommand('echo "<svg/>" > chart.svg');
  assert.equal(echoSvg.skipAll, false);
  assert.ok(echoSvg.outputs.includes('chart.svg'));

  const ff = analyzeBashCommand('ffmpeg -y -i "old input.mp4" -c:v libx264 "out new.mp4"');
  assert.equal(ff.skipAll, false);
  assert.ok(ff.inputs.includes('old input.mp4'));
  assert.ok(ff.outputs.includes('out new.mp4'));

  const winCmd = splitShellCommands('ffmpeg -i "C:\\repo\\in.mp4" C:\\repo\\out.mp4');
  assert.equal(winCmd.length, 1);
  assert.ok(winCmd[0].tokens.some((t) => t.text === 'C:\\repo\\in.mp4'));
  assert.ok(winCmd[0].tokens.some((t) => t.text === 'C:\\repo\\out.mp4'));

  const py = analyzeBashCommand('python3 -c "import matplotlib.pyplot as plt; plt.savefig(\'out/fig.png\')"');
  assert.equal(py.skipAll, false);
  assert.ok(py.outputs.includes('out/fig.png'));
});

await test('extractTurnGalleryItems: 三源去重、同工具绑定、只读/失败过滤、中段指纹与 12 项上限', () => {
  const ws = '/ws';
  const bodyKeys = collectMarkdownInlineMediaKeys('看图：![结果](./out/plot.png)', { workspaceRoot: ws });
  assert.ok(bodyKeys.has(normalizeMediaDedupeKey('/ws/out/plot.png')));

  // 同头尾不同中段的两个 PNG 载荷指纹必须不同
  const head = 'A'.repeat(80);
  const tail = 'Z'.repeat(80);
  const fp1 = imageBlockFingerprint('image/png', `${head}${'1'.repeat(200)}${tail}`);
  const fp2 = imageBlockFingerprint('image/png', `${head}${'2'.repeat(200)}${tail}`);
  assert.notEqual(fp1, fp2);

  const turn = {
    blocks: [
      // r352 M14: Read 读取用户本轮上传原图（通过 userAttachmentPaths 排除）→ 跳过不重复回贴
      { type: 'tool_use', toolCall: { id: 't-read-user', name: 'Read', input: { file_path: '/ws/user-upload.png' }, result: { content: '', images: [{ mime: 'image/png', data: 'iVBORw0KGgoAAA' }], isError: false } } },
      // r352 M14: Agent/Task/Skill 日志散落旧路径（P5 禁止）→ 跳过
      { type: 'tool_use', toolCall: { id: 't-agent-noise', name: 'Agent', input: { prompt: 'check' }, result: { content: 'see "/ws/noise-log.png"\n/ws/raw-line.png', isError: false } } },
      // 失败工具：跳过
      { type: 'tool_use', toolCall: { id: 't-err', name: 'Bash', input: { command: 'echo x > /ws/fail.svg' }, result: { content: 'error', isError: true } } },
      // 中断工具：跳过
      { type: 'tool_use', toolCall: { id: 't-int', name: 'Write', input: { file_path: '/ws/interrupted.svg' }, result: { content: '', isError: false, interrupted: true } } },
      // 只读 Bash：跳过 command 与 stdout
      { type: 'tool_use', toolCall: { id: 't-ls', name: 'Bash', input: { command: 'ls /ws/out' }, result: { content: '/ws/out/old.png', isError: false } } },
      // 工具 A：产出与正文重复的 plot.png + 同时带内存图 → 联合条目被正文整体扣除
      {
        type: 'tool_use',
        toolCall: {
          id: 't-dup-body',
          name: 'mcp__img__gen',
          input: {},
          result: {
            content: JSON.stringify({ saved_path: '/ws/out/plot.png' }),
            images: [{ mime: 'image/png', data: `${head}${'1'.repeat(200)}${tail}` }],
            isError: false,
          },
        },
      },
      // 工具 B：同工具同时返回落盘路径与内存图 → 合并成 1 条带 fallbackImage
      {
        type: 'tool_use',
        toolCall: {
          id: 't-pair',
          name: 'mcp__img__gen',
          input: {},
          result: {
            content: JSON.stringify({ outputPath: '/ws/out/gen.png' }),
            images: [{ mime: 'image/png', data: `${head}${'2'.repeat(200)}${tail}` }],
            isError: false,
          },
        },
      },
      // 工具 C：ffmpeg 输入老文件排除，仅保留新输出
      {
        type: 'tool_use',
        toolCall: {
          id: 't-ff',
          name: 'Bash',
          input: { command: 'ffmpeg -i "/ws/old in.mp4" "/ws/out new.mp4"' },
          result: { content: 'Input #0: /ws/old in.mp4\nOutput: /ws/out new.mp4', isError: false },
        },
      },
    ],
  };

  const items = extractTurnGalleryItems(turn, {
    workspaceRoot: ws,
    bodyMediaKeys: bodyKeys,
    userAttachmentPaths: new Set(['/ws/user-upload.png']),
  });
  const paths = items.filter((i) => i.itemType === 'local').map((i) => i.path);
  assert.deepEqual(paths, ['/ws/out/gen.png', '/ws/out new.mp4']);
  assert.equal(items.length, 2, '正文已展示的联合条目与内存图不得重复出现');
  assert.ok(items[0].fallbackImage, '同工具落盘与内存图应绑定 fallbackImage');

  // r352 M14: Read 读非上传图片纳入 P3.5 候选，并由 15 分钟新鲜窗口门控
  const readFreshTurn = {
    timestamp: '2026-12-30T10:00:00.000Z',
    blocks: [
      {
        type: 'tool_use',
        toolCall: {
          id: 't-read-fresh',
          name: 'Read',
          input: { file_path: '/ws/new-chart.png' },
          result: { content: '', images: [{ mime: 'image/png', data: `${head}${'3'.repeat(200)}${tail}` }], isError: false },
        },
      },
    ],
  };
  const readItems = extractTurnGalleryItems(readFreshTurn, { workspaceRoot: ws });
  assert.equal(readItems.length, 1);
  assert.equal(readItems[0].path, '/ws/new-chart.png');
  assert.equal(readItems[0].fromReadTool, true);
  assert.equal(readItems[0].priority, 3.5);
  assert.ok(readItems[0].fallbackImage, 'Read 应绑定 fallbackImage 以支持 403 白名单外回退');

  // 14 张图截断至 MAX_GALLERY_ITEMS = 12
  const manyTurn = {
    toolCalls: Array.from({ length: 14 }, (_, idx) => ({
      id: `w-${idx}`,
      name: 'Write',
      input: { file_path: `/ws/img-${idx}.svg` },
      result: { content: 'ok', isError: false },
    })),
  };
  const manyItems = extractTurnGalleryItems(manyTurn, { workspaceRoot: ws });
  assert.equal(manyItems.length, MAX_GALLERY_ITEMS);

  // 独立内存图优先级高于低置信 P4/P5 本地候选，不被 12 项低置信候选挤掉
  const lowConfLines = Array.from({ length: 14 }, (_, i) => `saved: /ws/low-${i}.png`).join('\n');
  const mixedMemLowTurn = {
    toolCalls: [
      { id: 't-low', name: 'Bash', input: { command: 'python3 gen.py' }, result: { content: lowConfLines, isError: false } },
      { id: 't-mem', name: 'mcp__img__only', input: {}, result: { content: 'done', images: [{ mime: 'image/png', data: `${head}${'9'.repeat(200)}${tail}` }], isError: false } },
    ],
  };
  const mixedItems = extractTurnGalleryItems(mixedMemLowTurn, { workspaceRoot: ws });
  assert.equal(mixedItems.length, MAX_GALLERY_ITEMS);
  assert.equal(mixedItems[0].itemType, 'memory-image', '独立内存图必须排在低置信本地候选之前');

  // ReDoS 线性耗时断言：对抗性 2000 段重复路径与超长点号串必须真实穿透文本解析并在 50ms 内完成
  const adversarialTurn = {
    toolCalls: [
      {
        id: 't-redos',
        name: 'Bash',
        input: { command: 'python3 render.py' },
        result: {
          content: `saved: ${'a/'.repeat(2000)}x\nsaved: ${'x'.repeat(200)}${'.'.repeat(2000)}\nsaved: /ws/real-ok.png.`,
          isError: false,
        },
      },
    ],
  };
  const t0 = performance.now();
  const redosItems = extractTurnGalleryItems(adversarialTurn, { workspaceRoot: ws });
  const elapsedMs = performance.now() - t0;
  assert.equal(redosItems.length, 1, '合法行 /ws/real-ok.png 应被准确提取以证明文本解析真实执行');
  assert.equal(redosItems[0].path, '/ws/real-ok.png');
  assert.ok(elapsedMs < 50, `extractTurnGalleryItems ReDoS 防护耗时 ${elapsedMs.toFixed(2)}ms 超过 50ms 阈值`);
});

await test('probeInlineMedia & loadInlineMediaBlob: 4 槽并发池、429 退避重试与 SVG LRU 不建 blob:', async () => {
  clearInlineMediaCaches();
  let maxInFlight = 0;
  let curInFlight = 0;
  let attemptsFor0 = 0;
  let createdBlobUrls = 0;

  const mockFetch = async (url, { method }) => {
    curInFlight += 1;
    maxInFlight = Math.max(maxInFlight, curInFlight);
    await new Promise((r) => setTimeout(r, 15));
    curInFlight -= 1;

    if (method === 'HEAD') {
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'x-cgui-media-kind' ? 'image' : 'image/png') },
      };
    }

    if (url.includes('img-0.png')) {
      attemptsFor0 += 1;
      if (attemptsFor0 <= 2) {
        return {
          ok: false,
          status: 429,
          headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '0.05' : '') },
        };
      }
    }
    if (url.includes('.svg')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'image/svg+xml' },
        text: async () => '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'image/png' },
      blob: async () => ({ size: 16 }),
    };
  };

  // 并发 10 个 GET，池上限严格 <= 4 且 429 重试后 10/10 全部成功
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) => loadInlineMediaBlob(`/api/files/inline-media?path=%2Fws%2Fimg-${i}.png`, {
      isSvg: false,
      fetchFn: mockFetch,
      createObjectURLFn: () => { createdBlobUrls += 1; return `blob:mock-${createdBlobUrls}`; },
    })),
  );
  assert.ok(results.every((r) => r.ok), '10 张并发图含 429 重试应全部加载成功');
  assert.ok(maxInFlight <= 4, `并发峰值 ${maxInFlight} 不得超过 4`);
  assert.equal(attemptsFor0, 3);

  // SVG 加载不调用 createObjectURL 且命中清洗缓存
  let svgFetchCount = 0;
  const svgFetch = async (u, opts) => { svgFetchCount += 1; return mockFetch(u, opts); };
  const s1 = await loadInlineMediaBlob('/api/files/inline-media?path=%2Fws%2Fa.svg', {
    isSvg: true,
    fetchFn: svgFetch,
    sanitizeSvg: () => 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E',
    createObjectURLFn: () => { throw new Error('SVG must never createObjectURL'); },
  });
  const s2 = await loadInlineMediaBlob('/api/files/inline-media?path=%2Fws%2Fa.svg', {
    isSvg: true,
    fetchFn: svgFetch,
    sanitizeSvg: () => 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E',
    createObjectURLFn: () => { throw new Error('SVG must never createObjectURL'); },
  });
  assert.equal(s1.ok, true);
  assert.equal(s1.isObjectUrl, false);
  assert.equal(s2.src, s1.src);
  assert.equal(svgFetchCount, 1, 'SVG 二次加载应命中内存 LRU');

  // HEAD 探测命中缓存
  let headCount = 0;
  const hFetch = async (u, opts) => { headCount += 1; return mockFetch(u, opts); };
  const p1 = await probeInlineMedia('/api/files/inline-media?path=%2Fws%2Fh.png', { fetchFn: hFetch });
  const p2 = await probeInlineMedia('/api/files/inline-media?path=%2Fws%2Fh.png', { fetchFn: hFetch });
  assert.equal(p1.ok, true);
  assert.equal(p2.ok, true);
  assert.equal(headCount, 1);

  // 同 URL 双订阅者共享探测：订阅者 1 中途 abort 后订阅者 2 依然收到 ok: true，且仅发 1 次底层 HEAD
  clearInlineMediaCaches();
  let sharedCalls = 0;
  let sharedInnerAborted = false;
  let releaseShared = null;
  const sharedFetch = (url, { signal }) => {
    sharedCalls += 1;
    signal?.addEventListener?.('abort', () => { sharedInnerAborted = true; });
    return new Promise((resolve, reject) => {
      signal?.addEventListener?.('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
      releaseShared = () => resolve({
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'x-cgui-media-kind' ? 'image' : 'image/png') },
      });
    });
  };
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const sharedUrl = '/api/files/inline-media?path=%2Fws%2Fshared.png';
  const sub1 = probeInlineMedia(sharedUrl, { signal: ac1.signal, fetchFn: sharedFetch });
  const sub2 = probeInlineMedia(sharedUrl, { signal: ac2.signal, fetchFn: sharedFetch });
  await new Promise((r) => setTimeout(r, 10));
  ac1.abort();
  const res1 = await sub1;
  assert.equal(res1.ok, false);
  assert.equal(res1.aborted, true);
  assert.equal(sharedInnerAborted, false, '尚有在挂订阅者时底层 HEAD 不得被中止');
  releaseShared();
  const res2 = await sub2;
  assert.equal(res2.ok, true);
  assert.equal(res2.status, 200);
  assert.equal(sharedCalls, 1, '双订阅者应共享同一在途 HEAD 请求');

  // 全部订阅者均 abort 时应立即中止底层 HEAD 释放槽位
  clearInlineMediaCaches();
  let allAborted = false;
  const cancelFetch = (_u, { signal }) => new Promise((_resolve, reject) => {
    signal?.addEventListener?.('abort', () => {
      allAborted = true;
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    });
  });
  const acOnly = new AbortController();
  const onlyP = probeInlineMedia('/api/files/inline-media?path=%2Fws%2Fonly.png', {
    signal: acOnly.signal,
    fetchFn: cancelFetch,
  });
  await new Promise((r) => setTimeout(r, 10));
  acOnly.abort();
  const onlyRes = await onlyP;
  assert.equal(onlyRes.aborted, true);
  assert.equal(allAborted, true, '全部订阅者均取消时底层 HEAD 应同步中止');
});

console.log(`\ncheck-r343-inline-media-client: ${passed} passed, 0 failed`);
