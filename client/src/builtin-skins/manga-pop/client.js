// 热血漫画 · 黑墨网点 — T2 客户端特效脚本
// 特效：点击发送按钮时，在按钮中心瞬间弹出纯矢量漫画爆发星芒（340ms 自动消散）。
(function () {
  var root = document.documentElement;
  var body = document.body;
  if (!root || !body) return;
  if (root.getAttribute('data-cgui-skin') !== 'builtin-manga-pop') return;
  if (typeof window.__cguiSkinDispose === 'function') {
    try { window.__cguiSkinDispose(); } catch (_) {}
  }
  body.setAttribute('data-cgui-manga-pop', '');

  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    window.__cguiSkinDispose = function () {
      body.removeAttribute('data-cgui-manga-pop');
    };
    return;
  }

  var disposed = false;
  var NS = 'http://www.w3.org/2000/svg';
  var activeNodes = [];
  var timers = [];

  var spawnBurst = function (x, y) {
    if (disposed) return;
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 120 120');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'cgui-mg-burst');
    svg.style.left = x + 'px';
    svg.style.top = y + 'px';

    var star = document.createElementNS(NS, 'polygon');
    star.setAttribute('points', '60,6 70,40 108,26 82,56 114,80 74,78 76,114 56,84 22,102 42,70 8,58 44,48');
    star.setAttribute('stroke-width', '3');
    star.setAttribute('fill', 'rgba(255, 225, 53, 0.35)');
    svg.appendChild(star);

    body.appendChild(svg);
    activeNodes.push(svg);
    var tid = window.setTimeout(function () {
      svg.remove();
      var idx = activeNodes.indexOf(svg);
      if (idx >= 0) activeNodes.splice(idx, 1);
      var tIdx = timers.indexOf(tid);
      if (tIdx >= 0) timers.splice(tIdx, 1);
    }, 360);
    timers.push(tid);
  };

  var onClick = function (e) {
    if (disposed || root.hasAttribute('data-cgui-resizing')) return;
    var t = e.target && e.target.closest
      ? e.target.closest('[data-cgui="send-btn"], [data-testid="home-send"]')
      : null;
    if (!t) return;
    var r = t.getBoundingClientRect();
    spawnBurst(r.left + r.width / 2, r.top + r.height / 2);
  };

  document.addEventListener('click', onClick, true);

  window.__cguiSkinDispose = function () {
    if (disposed) return;
    disposed = true;
    document.removeEventListener('click', onClick, true);
    for (var i = 0; i < timers.length; i++) window.clearTimeout(timers[i]);
    timers.length = 0;
    for (var j = 0; j < activeNodes.length; j++) activeNodes[j].remove();
    activeNodes.length = 0;
    body.removeAttribute('data-cgui-manga-pop');
  };
})();
