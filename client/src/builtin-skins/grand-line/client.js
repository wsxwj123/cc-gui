// 伟大航路 · 航海令 — T2 客户端特效脚本
// 特效：1) 海风金尘轻粒子缓慢漂浮；2) 点击发送按钮时迸发金色/朱红星辉脉冲。零外部资源，卸载彻底清理。
(function () {
  var root = document.documentElement;
  var body = document.body;
  if (!root || !body) return;
  if (root.getAttribute('data-cgui-skin') !== 'builtin-grand-line') return;
  if (typeof window.__cguiSkinDispose === 'function') {
    try { window.__cguiSkinDispose(); } catch (_) {}
  }
  body.setAttribute('data-cgui-grand-line', '');

  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    window.__cguiSkinDispose = function () {
      body.removeAttribute('data-cgui-grand-line');
    };
    return;
  }

  var disposed = false;
  var canvas = document.createElement('canvas');
  canvas.className = 'cgui-gl-fx-layer';
  canvas.setAttribute('aria-hidden', 'true');
  body.appendChild(canvas);

  var ctx = canvas.getContext ? canvas.getContext('2d') : null;
  var rafId = 0;
  var w = 0;
  var h = 0;
  var dpr = 1;
  var motes = [];
  var sparks = [];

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

  for (var i = 0; i < 20; i++) {
    motes.push({
      x: Math.random() * w,
      y: Math.random() * h,
      r: 1 + Math.random() * 1.8,
      vx: 0.14 + Math.random() * 0.24,
      vy: -0.08 - Math.random() * 0.14,
      a: 0.16 + Math.random() * 0.28,
      p: Math.random() * Math.PI * 2,
    });
  }

  var spawnBurst = function (x, y) {
    if (disposed) return;
    for (var j = 0; j < 14; j++) {
      var ang = (Math.PI * 2 * j) / 14 + (Math.random() - 0.5) * 0.25;
      var spd = 1.1 + Math.random() * 2.1;
      sparks.push({
        x: x,
        y: y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        life: 1,
        r: 1.5 + Math.random() * 2,
        gold: j % 3 !== 0,
      });
    }
  };

  var onClick = function (e) {
    if (disposed) return;
    var t = e.target && e.target.closest ? e.target.closest('[data-cgui="send-btn"], [data-testid="home-send"]') : null;
    if (!t) return;
    var r = t.getBoundingClientRect();
    spawnBurst(r.left + r.width / 2, r.top + r.height / 2);
  };

  var tick = function () {
    rafId = 0;
    if (disposed || !ctx || document.hidden) return;
    if (document.documentElement.hasAttribute('data-cgui-resizing')) {
      rafId = window.requestAnimationFrame(tick);
      return;
    }
    ctx.clearRect(0, 0, w, h);
    for (var i = 0; i < motes.length; i++) {
      var m = motes[i];
      m.p += 0.018;
      m.x += m.vx + Math.sin(m.p) * 0.12;
      m.y += m.vy;
      if (m.x > w + 10) m.x = -10;
      if (m.y < -10) m.y = h + 10;
      ctx.beginPath();
      ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(226, 174, 62, ' + (m.a * (0.65 + 0.35 * Math.sin(m.p))).toFixed(3) + ')';
      ctx.fill();
    }
    for (var j = sparks.length - 1; j >= 0; j--) {
      var s = sparks[j];
      s.x += s.vx;
      s.y += s.vy;
      s.vx *= 0.94;
      s.vy *= 0.94;
      s.life -= 0.036;
      if (s.life <= 0) {
        sparks.splice(j, 1);
        continue;
      }
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r * s.life, 0, Math.PI * 2);
      ctx.fillStyle = s.gold
        ? 'rgba(232, 175, 60, ' + (s.life * 0.85).toFixed(3) + ')'
        : 'rgba(205, 58, 42, ' + (s.life * 0.85).toFixed(3) + ')';
      ctx.fill();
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
    body.removeAttribute('data-cgui-grand-line');
  };
})();
