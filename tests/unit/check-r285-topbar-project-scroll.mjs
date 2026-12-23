// 单测：r285 顶栏选工作区后侧栏滚动定位纯函数（computeOffsetTopInContainer / computeRevealScrollTop）。
import assert from 'node:assert/strict';
import {
  computeOffsetTopInContainer,
  computeRevealScrollTop,
} from '../../client/src/utils/projectPanel.js';

// t1 直接子元素与多级 offsetParent 链累加
{
  const container = { offsetTop: 100, offsetParent: null };
  const direct = { offsetTop: 48, offsetParent: container };
  assert.equal(computeOffsetTopInContainer(direct, container), 48, 't1: 直接挂在 container 下的 offsetTop');

  const section = { offsetTop: 320, offsetParent: container };
  const rowWrap = { offsetTop: 12, offsetParent: section };
  const row = { offsetTop: 4, offsetParent: rowWrap };
  assert.equal(computeOffsetTopInContainer(row, container), 336, 't1: 多级 offsetParent 链累加');

  assert.equal(computeOffsetTopInContainer(container, container), 0, 't1: el === container 返回 0');
}

// t2 找不到容器 / 异常入参安全返回 null
{
  const container = { offsetTop: 0, offsetParent: null };
  const otherRoot = { offsetTop: 0, offsetParent: null };
  const detached = { offsetTop: 20, offsetParent: null };
  const inOther = { offsetTop: 10, offsetParent: otherRoot };

  assert.equal(computeOffsetTopInContainer(null, container), null, 't2: el 为空返回 null');
  assert.equal(computeOffsetTopInContainer(detached, null), null, 't2: container 为空返回 null');
  assert.equal(computeOffsetTopInContainer(detached, container), null, 't2: offsetParent 断链返回 null');
  assert.equal(computeOffsetTopInContainer(inOther, container), null, 't2: 属于其他容器返回 null');

  // 非法循环引用防护
  const a = { offsetTop: 5, offsetParent: null };
  const b = { offsetTop: 5, offsetParent: a };
  a.offsetParent = b;
  assert.equal(computeOffsetTopInContainer(a, container), null, 't2: 循环 offsetParent 链安全终止返回 null');

  // 非有限数 offsetTop 防护
  const bad = { offsetTop: Number.NaN, offsetParent: container };
  assert.equal(computeOffsetTopInContainer(bad, container), null, 't2: NaN offsetTop 返回 null');
}

// t3 computeRevealScrollTop 正常定位与边界钳制
{
  assert.equal(
    computeRevealScrollTop({ rowTop: 240, containerScrollHeight: 1200, containerClientHeight: 400 }),
    234,
    't3: 默认 paddingTop=6 计算目标 scrollTop',
  );
  assert.equal(
    computeRevealScrollTop({ rowTop: 240, containerScrollHeight: 1200, containerClientHeight: 400, paddingTop: 0 }),
    240,
    't3: paddingTop=0 精确生效不回落默认值',
  );
  assert.equal(
    computeRevealScrollTop({ rowTop: 2, containerScrollHeight: 1200, containerClientHeight: 400 }),
    0,
    't3: rowTop < paddingTop 钳制到 0',
  );
  assert.equal(
    computeRevealScrollTop({ rowTop: 950, containerScrollHeight: 1200, containerClientHeight: 400 }),
    800,
    't3: 超过 maxScroll 钳制到 scrollHeight - clientHeight',
  );
  assert.equal(
    computeRevealScrollTop({ rowTop: 120, containerScrollHeight: 300, containerClientHeight: 400 }),
    0,
    't3: 内容未溢出（scrollHeight <= clientHeight）钳制到 0',
  );
  assert.equal(
    computeRevealScrollTop({ rowTop: null, containerScrollHeight: 1200, containerClientHeight: 400 }),
    null,
    't3: rowTop 为 null 返回 null',
  );
  assert.equal(
    computeRevealScrollTop({ rowTop: Number.NaN, containerScrollHeight: 1200, containerClientHeight: 400 }),
    null,
    't3: rowTop 为 NaN 返回 null',
  );
}

console.log('check-r285-topbar-project-scroll: all assertions passed');
