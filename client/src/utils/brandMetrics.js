// r13-p2-15:字标光学对齐 —— 按【实际渲染字体】度量算图标补偿量。
// 背景:字标字体(Newsreader)是异步加载的网页字体(font-display: swap;r224 起由本机
// client/public/fonts/ 提供,规则在 index.css 开头,原先从谷歌字体加载)。加载完成前或加载失败时
// 显示 Georgia,与 Newsreader 的上/下伸部度量不同,任何固定 px 补偿都会在另一种情况下偏(且顶栏底缘裁切会把
// 向下位移的字底切掉)。所以:文字零位移(靠 line-height 留足余量),补偿全落在图标上,
// 数值由本模块在字体就绪后实测写入 CSS 变量 --brand-optical-dy。

/** 纯函数:由字体度量算「字形视觉中心相对 line box 中心」的偏移(px,正=偏下)。 */
export function opticalDy({ lineBoxH, fontAscent, fontDescent, actualAscent, actualDescent }) {
  if (!(lineBoxH > 0)) return 0;
  const baselineFromTop = (lineBoxH - (fontAscent + fontDescent)) / 2 + fontAscent;
  const glyphCenterFromTop = baselineFromTop - (actualAscent - actualDescent) / 2;
  const dy = glyphCenterFromTop - lineBoxH / 2;
  // 兜底:异常度量(缺字体/度量为 0)不产生离谱位移
  return Number.isFinite(dy) && Math.abs(dy) <= 6 ? dy : 0;
}

/** 量当前 DOM 里的字标并写入 --brand-optical-dy(图标据此上/下移与字形对齐)。 */
export function applyBrandOptical(doc = document) {
  const el = doc.querySelector('.cgui-brand-name');
  if (!el || typeof doc.createElement !== 'function') return null;
  try {
    const cs = getComputedStyle(el);
    const ctx = doc.createElement('canvas').getContext('2d');
    if (!ctx) return null;
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const m = ctx.measureText(el.textContent || 'CC-GUI');
    const dy = opticalDy({
      lineBoxH: parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.35,
      fontAscent: m.fontBoundingBoxAscent,
      fontDescent: m.fontBoundingBoxDescent,
      actualAscent: m.actualBoundingBoxAscent,
      actualDescent: m.actualBoundingBoxDescent,
    });
    doc.documentElement.style.setProperty('--brand-optical-dy', `${dy.toFixed(2)}px`);
    return dy;
  } catch { return null; }
}

/**
 * 挂载:等【字标真正出现在 DOM 里】再量 —— main.jsx 执行时 React 还没渲染,
 * 直接 query 恒为 null(0.2.303 补偿从未生效的原因)。策略:rAF 轮询至多 5s
 * 直到量到为止;字体就绪(fonts.ready)与窗口 resize 再各量一次。
 */
export function watchBrandOptical() {
  let stopped = false;
  let tries = 0;
  const run = () => applyBrandOptical();
  const poll = () => {
    if (stopped) return;
    const dy = run();
    tries += 1;
    if (dy == null && tries < 300) requestAnimationFrame(poll); // ~5s @60fps
  };
  poll();
  try { document.fonts?.ready?.then(() => { if (!stopped) run(); }); } catch {}
  window.addEventListener('resize', run);
  return () => { stopped = true; window.removeEventListener('resize', run); };
}
