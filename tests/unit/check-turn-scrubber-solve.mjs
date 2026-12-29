#!/usr/bin/env node
// 单测：turnWave 既有数学不变量（等距/鱼眼/二分/双内核坐标换算）+
// r341 Antigravity 风格分层折叠刻度引擎与 TurnScrubber 组件守卫。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  layoutCompactPositions,
  distortPositions,
  buildTurnIndex,
  nearestTurnIndex,
  normalizePointerY,
  pointerLocalY,
  calibrateFromProbes,
  buildLayeredScrubberItems,
  resolveLayeredLayoutConfig,
  resolveBandTargetIndex,
  extractTurnReplySummary,
  formatTurnTime,
  formatBandMeta,
  clampPopoverTop,
} from '../../client/src/utils/turnWave.js';

const approx = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// t1 等距紧凑布局：等距/整簇居中/永不溢出/压缩间距（保留既有纯函数不变量）
{
  const p = layoutCompactPositions(5, 400, 8);
  const gaps = p.slice(1).map((v, i) => v - p[i]);
  assert.ok(gaps.every((g) => approx(g, 8)), 't1: 未超高时用首选间距等距');
  assert.ok(approx(p[0], (400 - 32) / 2) && approx(p[4], 400 - (400 - 32) / 2), 't1: 整簇垂直居中');
  const dense = layoutCompactPositions(500, 400, 8);
  assert.equal(dense.length, 500, 't1: 全部回合始终渲染(无抽稀)');
  assert.ok(dense[0] >= 0 && dense[499] <= 400, 't1: 永不溢出容器');
  const dg = dense.slice(1).map((v, i) => v - dense[i]);
  assert.ok(dg.every((g) => approx(g, 240 / 499)), 't1: 超高时在限高(60%)内压缩为等距(r27)');
  assert.ok(approx(dense[499] - dense[0], 240) && approx(dense[0], 80), 't1: 簇高限 60% 且整簇居中');
  assert.deepEqual(layoutCompactPositions(1, 400), [200], 't1: 单点居中');
  assert.deepEqual(layoutCompactPositions(0, 400), [], 't1: 空集');
  assert.deepEqual(layoutCompactPositions(5, 0), [], 't1: 高度未知安全返回');
}

// t2 鱼眼不变量矩阵（保留既有纯函数不变量）
{
  const base = layoutCompactPositions(41, 400, 8);
  const mid = base[20];
  const out = distortPositions(base, mid, { factor: 3 });
  assert.ok(approx(out[0], base[0]) && approx(out[40], base[40]), 't2: 总高守恒,簇边界不变');
  for (let i = 1; i < out.length; i++) assert.ok(out[i] > out[i - 1], 't2: 单调性守恒');
  const gap = (a, i) => a[i + 1] - a[i];
  const centerGap = gap(out, 20);
  const farGap = gap(out, 0);
  assert.ok(centerGap / farGap > 2.5 && centerGap / farGap <= 3.05, `t2: 中心/远端间距比≈3(实测 ${(centerGap / farGap).toFixed(2)})`);
  assert.ok(farGap < gap(base, 0), 't2: 远端间距被按比例压缩补偿');
  assert.ok(gap(out, 17) / gap(base, 17) > 1.4, 't2: ±3 根内变形明显');
  assert.ok(gap(out, 2) / gap(base, 2) < 1.05, 't2: 远处回到 1x 量级');
  assert.deepEqual(distortPositions(base, null), base, 't2: 无指针原样返回');
  const edge = distortPositions(base, base[0], { factor: 3 });
  assert.ok(approx(edge[0], base[0]) && approx(edge[40], base[40]), 't2: 指针压边界仍不越界');
  for (let i = 1; i < edge.length; i++) assert.ok(edge[i] > edge[i - 1], 't2: 边界情形单调仍守恒');
}

// t3 变形坐标二分命中（保留既有纯函数不变量）
{
  const base = layoutCompactPositions(101, 300, 8);
  const pointer = base[50] + 1.2;
  const distorted = distortPositions(base, pointer, { factor: 3 });
  const idx = buildTurnIndex(distorted);
  for (const k of [0, 3, 47, 50, 53, 100]) {
    assert.equal(nearestTurnIndex(idx, distorted[k]), k, `t3: 精确落在第 ${k} 根命中它`);
  }
  const linear = (arr, y) => arr.reduce((b, v, i) => (Math.abs(v - y) < Math.abs(arr[b] - y) ? i : b), 0);
  for (let y = 0; y <= 300; y += 7) {
    const bi = nearestTurnIndex(idx, y);
    const li = linear(distorted, y);
    assert.ok(Math.abs(distorted[bi] - y) <= Math.abs(distorted[li] - y) + 1e-9, `t3: y=${y} 二分不劣于线性`);
  }
  assert.equal(nearestTurnIndex(buildTurnIndex([]), 10), -1, 't3: 空集 -1');
}

// t4 r11-p5-1 无量纲比例法与 r14-3 双内核混合坐标换算（保留既有纯函数不变量）
{
  const H = 300;
  const zoom = 1.3;
  const base = layoutCompactPositions(101, H, 8);
  const semA = { rect: { top: 40 * zoom, height: H * zoom }, clientYOf: (y) => 40 * zoom + y * zoom };
  const semB = { rect: { top: 40, height: H }, clientYOf: (y) => 40 + y };
  for (const [name, sem] of [['A(缩放版)', semA], ['B(不缩放版)', semB]]) {
    for (const k of [0, 25, 50, 75, 100]) {
      const y = normalizePointerY(sem.clientYOf(base[k]), sem.rect, H);
      assert.ok(Math.abs(y - base[k]) < 1e-6, `t4: 语义${name} k=${k} 归一化精确`);
      assert.equal(nearestTurnIndex(buildTurnIndex(base), y), k, `t4: 语义${name} 第 ${k} 根命中不漂`);
    }
    for (const cy of [-1e4, sem.rect.top - 50, sem.rect.top + sem.rect.height + 50, 1e4]) {
      const y = normalizePointerY(cy, sem.rect, H);
      assert.ok(y >= 0 && y <= H, `t4: 语义${name} 中心夹紧 [0,H](cy=${cy})`);
    }
  }
  assert.equal(normalizePointerY(140, { top: 40, height: 0 }, 260), 100, 't4: rect.height=0 兜底不除');
  assert.equal(normalizePointerY(1e4, { top: 40, height: 0 }, 260), 260, 't4: 兜底路径夹紧');
  assert.equal(normalizePointerY(140, { top: 40, height: 260 }, 260), 100, 't4: zoom=1 恒等');

  const H2 = 400; const ZOOM = 1.2; const TRUE_Y = 103.34; const CLIENT_Y = 196;
  const chromium = calibrateFromProbes({ top: 71.99 }, { top: 191.99 }, 100, ZOOM);
  assert.ok(Math.abs(pointerLocalY({ clientY: CLIENT_Y }, H2, chromium) - TRUE_Y) < 0.1, 't4: Chromium 语义得真值');
  const webkit = calibrateFromProbes({ top: 59.99 }, { top: 159.99 }, 100, ZOOM);
  assert.ok(Math.abs(pointerLocalY({ clientY: CLIENT_Y }, H2, webkit) - TRUE_Y) < 0.1, 't4: WebKit 语义得同一真值');
  const plain = calibrateFromProbes({ top: 100 }, { top: 200 }, 100, 1);
  assert.equal(pointerLocalY({ clientY: 300 }, H2, plain), 200, 't4: zoom=1 恒等');
  assert.equal(pointerLocalY({ clientY: 0 }, H2, chromium), 0, 't4: 上越界夹紧');
  assert.equal(pointerLocalY({ clientY: 99999 }, H2, chromium), H2, 't4: 下越界夹紧');
  assert.equal(calibrateFromProbes({ top: 5 }, { top: 5 }, 100, 1), null, 't4: 零跨度防除零');
  assert.equal(pointerLocalY({}, H2, chromium), 0, 't4: 无 clientY 不抛');
}

// 辅助：验证 items 无遗漏、无重叠、严格升序完整覆盖 [0, total - 1]
function assertExactPartition(res, total) {
  let cursor = 0;
  let activeCount = 0;
  for (const item of res.items) {
    if (item.kind === 'dot') {
      assert.equal(item.index, cursor, `分区连续性：期望 dot index=${cursor}，实得 ${item.index}`);
      if (item.isActive) activeCount += 1;
      cursor += 1;
    } else if (item.kind === 'band') {
      assert.equal(item.startIndex, cursor, `分区连续性：期望 band start=${cursor}，实得 ${item.startIndex}`);
      assert.ok(item.endIndex >= item.startIndex, 'band endIndex >= startIndex');
      assert.equal(item.count, item.endIndex - item.startIndex + 1, 'band count 与范围一致');
      cursor = item.endIndex + 1;
    } else {
      assert.fail(`未知节点类型: ${item.kind}`);
    }
  }
  assert.equal(cursor, total, `分区必须完整覆盖 0..${total - 1}`);
  if (total > 0) assert.equal(activeCount, 1, '非空会话必须恰好有 1 个激活圆点');
}

// t5 r341 分层折叠算法：短会话全圆点、长会话边界展开、点击短线条带切换、极长会话上限
{
  // 空/非法输入
  assert.deepEqual(buildLayeredScrubberItems({ total: 0 }).items, [], 't5: 空集安全返回');
  assert.deepEqual(buildLayeredScrubberItems({ total: -3 }).items, [], 't5: 负数安全返回');

  // 短会话（4 轮与边界 18 轮）：全部渲染为独立圆点，零条带
  for (const n of [2, 4, 18]) {
    const res = buildLayeredScrubberItems({ total: n, focusIndex: n - 1 });
    assertExactPartition(res, n);
    assert.equal(res.items.length, n, `t5: 短会话 ${n} 轮应全量展开为圆点`);
    assert.ok(res.items.every((x) => x.kind === 'dot'), `t5: 短会话 ${n} 轮不得出现短线条带`);
    assert.equal(res.hasTopFold, false);
    assert.equal(res.hasBottomFold, false);
  }

  // 45 轮长会话，焦点在末轮（44）：近邻补足 15 个圆点 + 上方远端多个短线条带
  const tail45 = buildLayeredScrubberItems({ total: 45, focusIndex: 44 });
  assertExactPartition(tail45, 45);
  const dots45 = tail45.items.filter((x) => x.kind === 'dot');
  const bands45 = tail45.items.filter((x) => x.kind === 'band');
  assert.equal(dots45.length, 15, 't5: 末边界自动向左侧补足 15 个独立圆点');
  assert.equal(dots45[0].index, 30);
  assert.equal(dots45[dots45.length - 1].index, 44);
  assert.ok(bands45.length >= 2 && bands45.length <= 6, `t5: 上方远端聚合为 2–6 个条带（实得 ${bands45.length}）`);
  assert.equal(tail45.hasTopFold, true);
  assert.equal(tail45.hasBottomFold, false);

  // 点击顶部首个条带 → 焦点切换至该组目标并展开为圆点，底部自动收拢为条带
  const firstBand = bands45[0];
  const targetIdx = resolveBandTargetIndex(firstBand, 45);
  assert.equal(targetIdx, 0, 't5: 顶部首组目标索引落第 1 轮（0）');
  const head45 = buildLayeredScrubberItems({ total: 45, focusIndex: targetIdx });
  assertExactPartition(head45, 45);
  const headDots = head45.items.filter((x) => x.kind === 'dot');
  const headBands = head45.items.filter((x) => x.kind === 'band');
  assert.equal(headDots.length, 15, 't5: 首边界自动向右侧补足 15 个圆点');
  assert.equal(headDots[0].index, 0);
  assert.equal(head45.hasTopFold, false);
  assert.equal(head45.hasBottomFold, true);
  assert.ok(headBands.length >= 2, 't5: 切换至早期后较晚回合自动折为底部短线条带');

  // 焦点居中（45 轮，focus = 22）：上下两侧均有条带
  const mid45 = buildLayeredScrubberItems({ total: 45, focusIndex: 22 });
  assertExactPartition(mid45, 45);
  assert.equal(mid45.hasTopFold, true);
  assert.equal(mid45.hasBottomFold, true);
  const midDots = mid45.items.filter((x) => x.kind === 'dot');
  assert.equal(midDots.length, 15);
  assert.equal(midDots[0].index, 15);
  assert.equal(midDots[14].index, 29);

  // 中间组目标索引取中点、末组取末轮
  assert.equal(resolveBandTargetIndex({ startIndex: 10, endIndex: 18 }, 45), 14, 't5: 中间组目标取中段');
  assert.equal(resolveBandTargetIndex({ startIndex: 37, endIndex: 44 }, 45), 44, 't5: 末组目标取末轮');

  // 极长会话（300 轮）条带数受上限约束不溢出屏幕
  const huge = buildLayeredScrubberItems({ total: 300, focusIndex: 150 });
  assertExactPartition(huge, 300);
  assert.ok(huge.items.length <= 15 + 12, `t5: 300 轮总节点数受上限控制（实得 ${huge.items.length}）`);

  // R1 重要 4：任意高度档位（含中矮与极矮容器 < 220px）下，最坏节点总渲染高度严格不溢出容器
  for (const h of [60, 100, 150, 180, 219, 220, 289, 290, 360, 439, 440, 600]) {
    const cfg = resolveLayeredLayoutConfig(h);
    for (const total of [4, 15, 18, 25, 45, 200]) {
      for (const focus of [0, Math.floor(total / 2), total - 1]) {
        const res = buildLayeredScrubberItems({
          total,
          focusIndex: focus,
          shortThreshold: cfg.shortThreshold,
          nearRadius: cfg.nearRadius,
          maxBandsPerSide: cfg.maxBandsPerSide,
        });
        assertExactPartition(res, total);
        let renderedH = 0;
        if (res.hasTopFold) renderedH += cfg.arrowSlot;
        if (res.hasBottomFold) renderedH += cfg.arrowSlot;
        for (const it of res.items) renderedH += it.kind === 'band' ? cfg.bandSlot : cfg.dotSlot;
        assert.ok(renderedH <= h, `t5: h=${h} total=${total} focus=${focus} 渲染高度 ${renderedH} 不得超过容器高度 ${h}`);
      }
    }
  }
}

// t6 摘要提取（含边收集边早停哨兵）、布尔时间戳拒绝与浮卡上下边界夹紧
{
  assert.equal(
    extractTurnReplySummary({ text: ['  第一段\n\n第二段  ', '第三段'] }, 20),
    '第一段 第二段 第三段',
    't6: 数组 text 清洗多余空白',
  );
  assert.equal(
    extractTurnReplySummary({ blocks: [{ type: 'thinking', content: '忽略思考' }, { type: 'text', content: '只取正文回复' }] }, 50),
    '只取正文回复',
    't6: blocks 仅取 text 块不泄漏 thinking',
  );
  assert.equal(extractTurnReplySummary({ content: 'abcdefghij' }, 5), 'abcde…', 't6: 超长截断带省略号');
  assert.equal(extractTurnReplySummary({ content: 'abcde   ' }, 5), 'abcde', 't6: 恰满长度且尾部仅空白不误加省略号');
  assert.equal(extractTurnReplySummary(null), '', 't6: 空消息安全返回空串');

  // R1 重要 1 哨兵：大长回复必须边收集边早停，超出 limit 后绝不访问后续文本块
  let touchedTailBlock = false;
  const lazyBlocks = [
    { type: 'text', content: 'A'.repeat(200) },
    {
      type: 'text',
      get content() {
        touchedTailBlock = true;
        return 'B'.repeat(50_000);
      },
    },
  ];
  const earlySummary = extractTurnReplySummary({ blocks: lazyBlocks }, 40);
  assert.equal(earlySummary, `${'A'.repeat(40)}…`, 't6: 边收集边早停返回正确截断摘要');
  assert.equal(touchedTailBlock, false, 't6: 满额后不得继续遍历后续大文本块');

  const ts1 = new Date(2026, 11, 23, 9, 5).toISOString();
  const ts2 = new Date(2026, 11, 23, 9, 28).toISOString();
  assert.equal(formatTurnTime(ts1), '09:05', 't6: 单轮时间 HH:mm 补零');
  assert.equal(formatTurnTime('invalid'), '', 't6: 非法时间返回空串');
  // R1 建议 6：布尔/对象/空串/NaN 严禁误解析为 1970-01-01
  assert.equal(formatTurnTime(true), '', 't6: 拒绝布尔 true 解析为 1970');
  assert.equal(formatTurnTime(false), '', 't6: 拒绝布尔 false 解析为 1970');
  assert.equal(formatTurnTime(NaN), '', 't6: 拒绝 NaN');
  assert.equal(formatTurnTime({}), '', 't6: 拒绝对象');
  assert.equal(
    formatBandMeta([{ ts: ts1 }, { ts: ts2 }], 0, 1),
    '12月23日 09:05 – 09:28 · 2 turns',
    't6: 同日条带头部展示 MM月DD日 HH:mm – HH:mm · N turns',
  );
  assert.equal(
    formatBandMeta([{ ts: true }, { ts: false }, { text: 'c' }], 0, 2),
    '第 1–3 回合 · 3 turns',
    't6: 布尔时间戳降级为 第 A–B 回合 · N turns',
  );

  assert.equal(clampPopoverTop(10, 200, 500, 8), 8, 't6: 顶部夹紧防截断');
  assert.equal(clampPopoverTop(495, 200, 500, 8), 292, 't6: 底部夹紧防截断');
  assert.equal(clampPopoverTop(250, 100, 500, 8), 200, 't6: 中部垂直居中对齐锚点');
}

// t7 新版分层刻度组件守卫（含 R1 审查全部守卫项）
{
  const src = readFileSync(new URL('../../client/src/components/TurnScrubber.jsx', import.meta.url), 'utf8');
  assert.match(src, /data-cgui="turn-scrubber"/, 't7: 保留 data-cgui 锚点');
  assert.match(src, /data-cgui="scrubber-scope"/, 't7: 保留进度范围补加载按钮');
  assert.match(src, /role="slider"/, 't7: 保留 role=slider');
  assert.match(src, /aria-orientation="vertical"/, 't7: 保留纵向 slider 无障碍属性');
  assert.match(src, /if \(e\.target !== e\.currentTarget\) return;/, 't7: 键盘导航防冒泡误触发');
  assert.match(src, /ArrowDown[\s\S]{0,200}ArrowUp/, 't7: 保留键盘上下步进');
  assert.match(src, /buildLayeredScrubberItems\(/, 't7: 接入分层折叠纯函数');
  assert.match(src, /resolveLayeredLayoutConfig\(/, 't7: 接入高度自适应不溢出配置');
  assert.match(src, /data-scrubber-kind="dot"/, 't7: 渲染独立圆点节点');
  assert.match(src, /data-scrubber-kind="band"/, 't7: 渲染远端短线条带节点');
  assert.match(src, /data-scrubber-active=\{item\.isActive \? '1' : undefined\}/, 't7: 标记当前激活焦点圆点');
  assert.match(src, /data-testid="scrubber-preview-card"/, 't7: 单回合预览浮卡 testid');
  assert.match(src, /data-testid="scrubber-group-card"/, 't7: 回合组清单浮卡 testid');
  assert.match(src, /data-testid="scrubber-group-turn"/, 't7: 组内逐轮可点行 testid');
  assert.match(src, /!node\.isConnected/, 't7: 缓动期间检测节点卸载防误滚顶部');
  assert.match(src, /scrollAnimRef\.current !== 0[\s\S]{0,80}mountPollRef\.current !== 0/, 't7: 在途动画与挂载轮询均纳入滚动锁守卫');
  assert.match(src, /CSS\.escape/, 't7: querySelector uuid 须经 CSS.escape 转义');
  assert.match(src, /\[data-turn-uuid\]\[data-turn-role="user"\]/, 't7: 仅查询用户回合节点');
  assert.match(src, /--cgui-pane-w/, 't7: 浮卡兜底宽度走窗格语义变量而非裸 100vw');
  assert.doesNotMatch(src, /calc\(100vw/, 't7: 禁止裸 calc(100vw...) 导致 --ui-zoom/分屏失配');
  assert.match(src, /data-cgui-resizing/, 't7: 窗口宽度拖拽期间暂停滚动与尺寸重测');
  assert.match(src, /clearTransientState/, 't7: 统一清理函数覆盖切会话/归零/卸载');
}

console.log('check-turn-scrubber-solve: all passed (legacy invariants + r341 layered scrubber)');
