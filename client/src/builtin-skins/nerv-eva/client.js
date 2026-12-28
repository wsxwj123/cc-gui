// 初号机 · MAGI 指挥台 — T2 客户端特效脚本
// 特效：点击发送与快捷卡片时扩散橙紫六边形同步涟漪（无背景简笔画水印）。
(function () {
  var root = document.documentElement;
  var body = document.body;
  if (!root || !body) return;
  if (root.getAttribute('data-cgui-skin') !== 'builtin-nerv-eva') return;
  if (typeof window.__cguiSkinDispose === 'function') {
    try { window.__cguiSkinDispose(); } catch (_) {}
  }
  body.setAttribute('data-cgui-nerv-eva', '');

  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    window.__cguiSkinDispose = function () {
      body.removeAttribute('data-cgui-nerv-eva');
    };
    return;
  }

  var disposed = false;
  var canvas = document.createElement('canvas');
  canvas.className = 'cgui-eva-fx-layer';
  canvas.setAttribute('aria-hidden', 'true');
  body.appendChild(canvas);

  var ctx = canvas.getContext ? canvas.getContext('2d') : null;
  var rafId = 0;
  var w = 0;
  var h = 0;
  var dpr = 1;
  var waves = [];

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

  var drawHex = function (x, y, rad, color, lw) {
    ctx.beginPath();
    for (var i = 0; i < 6; i++) {
      var a = (Math.PI / 3) * i - Math.PI / 6;
      var px = x + Math.cos(a) * rad;
      var py = y + Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.stroke();
  };

  var tick = function () {
    rafId = 0;
    if (disposed || !ctx) return;
    if (document.documentElement.hasAttribute('data-cgui-resizing')) {
      if (waves.length > 0) rafId = window.requestAnimationFrame(tick);
      return;
    }
    if (document.hidden) {
      waves.length = 0;
      ctx.clearRect(0, 0, w, h);
      return;
    }
    ctx.clearRect(0, 0, w, h);
    for (var i = waves.length - 1; i >= 0; i--) {
      var q = waves[i];
      q.r += q.vr;
      q.life -= 0.028;
      if (q.life <= 0) {
        waves.splice(i, 1);
        continue;
      }
      drawHex(q.x, q.y, q.r, 'rgba(255, 107, 0, ' + (q.life * 0.72).toFixed(3) + ')', 1.8);
      drawHex(q.x, q.y, q.r * 0.68, 'rgba(124, 58, 237, ' + (q.life * 0.55).toFixed(3) + ')', 1.2);
    }
    if (waves.length > 0) rafId = window.requestAnimationFrame(tick);
  };

  var spawnWave = function (x, y) {
    if (disposed || !ctx || document.hidden) return;
    waves.push({ x: x, y: y, r: 14, vr: 3.4, life: 1 });
    if (!rafId) rafId = window.requestAnimationFrame(tick);
  };

  var onClick = function (e) {
    if (disposed) return;
    var t = e.target && e.target.closest
      ? e.target.closest('[data-cgui="send-btn"], [data-testid="home-send"], [data-cgui="panel-dock"] button[aria-pressed]')
      : null;
    if (!t) return;
    var r = t.getBoundingClientRect();
    spawnWave(r.left + r.width / 2, r.top + r.height / 2);
  };

  var onVis = function () {
    if (disposed || !ctx) return;
    if (document.hidden) {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      waves.length = 0;
      ctx.clearRect(0, 0, w, h);
    }
  };

  window.addEventListener('resize', resize);
  document.addEventListener('click', onClick, true);
  document.addEventListener('visibilitychange', onVis);

  window.__cguiSkinDispose = function () {
    if (disposed) return;
    disposed = true;
    if (rafId) window.cancelAnimationFrame(rafId);
    rafId = 0;
    waves.length = 0;
    window.removeEventListener('resize', resize);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('visibilitychange', onVis);
    canvas.remove();
    body.removeAttribute('data-cgui-nerv-eva');
  };
})();
