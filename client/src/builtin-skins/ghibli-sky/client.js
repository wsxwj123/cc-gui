// 夏日云海 · 手绘绘本 — T2 客户端特效脚本
// 特效：浅色模式柔和慢飘的夏日蒲公英绒毛；深色模式自动切换为油屋暖金萤火虫微光慢舞。
(function () {
  var root = document.documentElement;
  var body = document.body;
  if (!root || !body) return;
  if (root.getAttribute('data-cgui-skin') !== 'builtin-ghibli-sky') return;
  if (typeof window.__cguiSkinDispose === 'function') {
    try { window.__cguiSkinDispose(); } catch (_) {}
  }
  body.setAttribute('data-cgui-ghibli-sky', '');

  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    window.__cguiSkinDispose = function () {
      body.removeAttribute('data-cgui-ghibli-sky');
    };
    return;
  }

  var disposed = false;
  var canvas = document.createElement('canvas');
  canvas.className = 'cgui-gh-fx-layer';
  canvas.setAttribute('aria-hidden', 'true');
  body.appendChild(canvas);

  var ctx = canvas.getContext ? canvas.getContext('2d') : null;
  var rafId = 0;
  var w = 0;
  var h = 0;
  var dpr = 1;
  var bits = [];

  var isDark = function () {
    var mode = root.getAttribute('data-theme');
    if (mode === 'dark') return true;
    return mode === 'auto' && root.getAttribute('data-theme-system') === 'dark';
  };

  var resize = function () {
    if (disposed) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = window.innerWidth || 1200;
    h = window.innerHeight || 800;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  resize();

  for (var i = 0; i < 18; i++) {
    bits.push({
      x: Math.random() * w,
      y: Math.random() * h,
      r: 1.4 + Math.random() * 2.1,
      vx: 0.16 + Math.random() * 0.28,
      vy: (Math.random() - 0.5) * 0.24,
      p: Math.random() * Math.PI * 2,
      a: 0.24 + Math.random() * 0.34,
    });
  }

  var tick = function () {
    rafId = 0;
    if (disposed || !ctx || document.hidden) return;
    if (document.documentElement.hasAttribute('data-cgui-resizing')) {
      rafId = window.requestAnimationFrame(tick);
      return;
    }
    ctx.clearRect(0, 0, w, h);
    var dark = isDark();
    for (var i = 0; i < bits.length; i++) {
      var b = bits[i];
      b.p += 0.022;
      b.x += b.vx;
      b.y += b.vy + Math.sin(b.p) * 0.22;
      if (b.x > w + 14) b.x = -14;
      if (b.y < -14) b.y = h + 14;
      if (b.y > h + 14) b.y = -14;
      var glow = b.a * (0.55 + 0.45 * Math.sin(b.p * 1.6));
      if (dark) {
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r * 2.4, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(244, 184, 82, ' + (glow * 0.28).toFixed(3) + ')';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r * 0.85, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 232, 160, ' + (glow * 0.95).toFixed(3) + ')';
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 255, 255, ' + (glow * 0.95).toFixed(3) + ')';
        ctx.fill();
        ctx.strokeStyle = 'rgba(79, 157, 105, ' + (glow * 0.55).toFixed(3) + ')';
        ctx.lineWidth = 0.8;
        ctx.stroke();
      }
    }
    rafId = window.requestAnimationFrame(tick);
  };

  var onVis = function () {
    if (!disposed && !document.hidden && !rafId && ctx) {
      rafId = window.requestAnimationFrame(tick);
    }
  };

  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', onVis);
  if (ctx) rafId = window.requestAnimationFrame(tick);

  window.__cguiSkinDispose = function () {
    if (disposed) return;
    disposed = true;
    if (rafId) window.cancelAnimationFrame(rafId);
    rafId = 0;
    window.removeEventListener('resize', resize);
    document.removeEventListener('visibilitychange', onVis);
    canvas.remove();
    body.removeAttribute('data-cgui-ghibli-sky');
  };
})();
