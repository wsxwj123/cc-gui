// 玄墨金漆 · 东方神话 — T2 客户端特效脚本
// 特效：1) 缓慢上浮飘散的鎏金余烬灵韵粒子（篝火金灰感）；2) 发送时泛起水墨金环波纹。
(function () {
  var root = document.documentElement;
  var body = document.body;
  if (!root || !body) return;
  if (root.getAttribute('data-cgui-skin') !== 'builtin-black-myth') return;
  if (typeof window.__cguiSkinDispose === 'function') {
    try { window.__cguiSkinDispose(); } catch (_) {}
  }
  body.setAttribute('data-cgui-black-myth', '');

  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    window.__cguiSkinDispose = function () {
      body.removeAttribute('data-cgui-black-myth');
    };
    return;
  }

  var disposed = false;
  var canvas = document.createElement('canvas');
  canvas.className = 'cgui-bm-fx-layer';
  canvas.setAttribute('aria-hidden', 'true');
  body.appendChild(canvas);

  var ctx = canvas.getContext ? canvas.getContext('2d') : null;
  var rafId = 0;
  var w = 0;
  var h = 0;
  var dpr = 1;
  var embers = [];
  var rings = [];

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

  for (var i = 0; i < 24; i++) {
    embers.push({
      x: Math.random() * w,
      y: Math.random() * h,
      r: 0.9 + Math.random() * 1.9,
      vy: -0.22 - Math.random() * 0.38,
      drift: (Math.random() - 0.5) * 0.25,
      a: 0.18 + Math.random() * 0.36,
      p: Math.random() * Math.PI * 2,
      red: i % 5 === 0,
    });
  }

  var onClick = function (e) {
    if (disposed) return;
    var t = e.target && e.target.closest ? e.target.closest('[data-cgui="send-btn"], [data-testid="home-send"]') : null;
    if (!t) return;
    var r = t.getBoundingClientRect();
    rings.push({ x: r.left + r.width / 2, y: r.top + r.height / 2, rad: 12, life: 1 });
  };

  var tick = function () {
    rafId = 0;
    if (disposed || !ctx || document.hidden) return;
    if (document.documentElement.hasAttribute('data-cgui-resizing')) {
      rafId = window.requestAnimationFrame(tick);
      return;
    }
    ctx.clearRect(0, 0, w, h);
    for (var i = 0; i < embers.length; i++) {
      var m = embers[i];
      m.p += 0.022;
      m.y += m.vy;
      m.x += m.drift + Math.sin(m.p) * 0.22;
      if (m.y < -12) {
        m.y = h + 12;
        m.x = Math.random() * w;
      }
      var alpha = m.a * (0.55 + 0.45 * Math.sin(m.p * 1.4));
      ctx.beginPath();
      ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2);
      ctx.fillStyle = m.red
        ? 'rgba(217, 67, 50, ' + alpha.toFixed(3) + ')'
        : 'rgba(228, 184, 88, ' + alpha.toFixed(3) + ')';
      ctx.fill();
    }
    for (var j = rings.length - 1; j >= 0; j--) {
      var g = rings[j];
      g.rad += 2.6;
      g.life -= 0.032;
      if (g.life <= 0) {
        rings.splice(j, 1);
        continue;
      }
      ctx.beginPath();
      ctx.arc(g.x, g.y, g.rad, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(217, 164, 65, ' + (g.life * 0.72).toFixed(3) + ')';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
    rafId = window.requestAnimationFrame(tick);
  };

  var onVis = function () {
    if (!disposed && !document.hidden && !rafId && ctx) {
      rafId = window.requestAnimationFrame(tick);
    }
  };

  window.addEventListener('resize', resize);
  document.addEventListener('click', onClick, true);
  document.addEventListener('visibilitychange', onVis);
  if (ctx) rafId = window.requestAnimationFrame(tick);

  window.__cguiSkinDispose = function () {
    if (disposed) return;
    disposed = true;
    if (rafId) window.cancelAnimationFrame(rafId);
    rafId = 0;
    window.removeEventListener('resize', resize);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('visibilitychange', onVis);
    canvas.remove();
    body.removeAttribute('data-cgui-black-myth');
  };
})();
