#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  turnWaveWidth,
  buildLayeredScrubberItems,
  resolveBandTargetIndex,
} from '../../client/src/utils/turnWave.js';

const scrubber = readFileSync(new URL('../../client/src/components/TurnScrubber.jsx', import.meta.url), 'utf8');

assert.equal(turnWaveWidth(0), 18, '指针中心线宽必须是 18px');
assert.equal(turnWaveWidth(48), 6, '48px 外必须回到 6px 静止宽度');
assert.equal(turnWaveWidth(96), 6, '48px 外线宽不能继续变化');
for (let distance = 1; distance <= 48; distance += 1) {
  assert.ok(turnWaveWidth(distance) <= turnWaveWidth(distance - 1), '线宽必须随距离单调不增');
  assert.ok(turnWaveWidth(distance - 1) - turnWaveWidth(distance) <= 0.5, '相邻 1px 采样变化不能超过 0.5px');
}

// r341 分层折叠纯函数不变量与组件结构守卫（替代过时的 r11-④ 鱼眼线性波形正则）
const shortRes = buildLayeredScrubberItems({ total: 10, focusIndex: 9 });
assert.equal(shortRes.items.length, 10, '短会话不得折叠');
assert.ok(shortRes.items.every((it) => it.kind === 'dot'), '短会话全部为独立圆点');

const longRes = buildLayeredScrubberItems({ total: 45, focusIndex: 44 });
const longDots = longRes.items.filter((it) => it.kind === 'dot');
const longBands = longRes.items.filter((it) => it.kind === 'band');
assert.ok(longDots.length >= 8 && longDots.length < 35, '长会话近焦点展开为适量独立圆点');
assert.ok(longBands.length >= 2, '长会话远端回合须聚合成竖向短线条带');

const switched = buildLayeredScrubberItems({
  total: 45,
  focusIndex: resolveBandTargetIndex(longBands[0], 45),
});
assert.equal(switched.dotStart, 0, '点击首个短线条带后焦点窗口应重算展开早期回合');
assert.equal(switched.hasBottomFold, true, '切换至早期后较晚回合应收拢为底部短线条带');

assert.match(scrubber, /data-scrubber-kind="dot"/, '分层刻度必须渲染近焦点圆点');
assert.match(scrubber, /data-scrubber-kind="band"/, '分层刻度必须渲染远端短线条带');
assert.match(scrubber, /data-testid="scrubber-preview-card"/, '悬停圆点须提供单回合预览浮卡');
assert.match(scrubber, /data-testid="scrubber-group-card"/, '悬停短线条带须提供回合组清单浮卡');
assert.match(scrubber, /requestAnimationFrame\(\(\) =>/, '滚动焦点追踪必须以 rAF 节流');
assert.match(scrubber, /data-cgui-resizing/, '窗口拖拽期间必须暂停刻度滚动与尺寸追踪');

console.log('PASS check-turn-wave');
