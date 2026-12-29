// r347 纯黑盒验收（后端 HTTP）：本地 HTML 隔离预览会话池、显式 DELETE、24 项白名单、安全头与限流边界
// 覆盖：T15 [B15]、T17 [B17]
// 依据：.devflow/r347-visual-canvas-annotations-接口.md（§2.2, §2.3, §2.4, B15, B17）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  assertErrorJson,
  assertLocalPreviewSecurityHeaders,
  assertNoStoreJson,
  assertSafePort,
  createIsolatedServer,
  httpRaw,
  rawTcpHttp,
  sleep,
} from './helpers/harness.mjs';
import { getAll24StaticResourceSpecs } from './helpers/media-fixtures.mjs';

const PREVIEW_URL_RE = /^http:\/\/127\.0\.0\.1:(\d+)\/_cgui_local\/([0-9a-f]{64})\/(.+)$/;

function parsePreviewUrl(previewUrl) {
  const m = String(previewUrl || '').match(PREVIEW_URL_RE);
  assert.ok(m, `previewUrl 格式须匹配 http://127.0.0.1:<port>/_cgui_local/<64-hex>/<file>，实际: ${previewUrl}`);
  const port = assertSafePort(Number(m[1]), 'local-file ephemeral port', { requireRange: false });
  const token = m[2];
  const filePart = m[3];
  return { port, token, filePart, origin: `http://127.0.0.1:${port}` };
}

test('T15 [B15·本地 HTML 打开、同文件双会话、4 会话池与显式 DELETE] 同文件双开获独立 sessionId 互不干扰、带 ?query 资源正常、第 5 会话 LRU 淘汰且 DELETE 强制 sessionId', async () => {
  const inst = await createIsolatedServer('api-t15');
  try {
    // 在子目录 sub/ 下放目标 HTML 及相对静态资源；在上层根目录放 parent-only.html 以校验静态根自动收窄至 sub/
    const html1 = inst.writeWsFile('sub/pelican-bicycle.html', '<!doctype html><html><head><link rel="stylesheet" href="./style.css?v=1"></head><body><h1>PELICAN_OK</h1><script src="./app.js?t=2026"></script></body></html>\n');
    inst.writeWsFile('sub/style.css', 'body { background: #fff; }\n');
    inst.writeWsFile('sub/app.js', 'window.__pelicanLoaded = "OK_QUERY_ASSET";\n');
    inst.writeWsFile('parent-only.html', '<!doctype html><html><body>PARENT_SHOULD_NOT_EXPOSED</body></html>\n');

    // 1) 同文件连续双开（模拟双分屏）→ 两个独立 sessionId 互不干扰
    const r1 = await inst.api('POST', '/api/web-preview/local-file', {
      filePath: html1,
      workspaceRoot: inst.ws,
    });
    assert.equal(r1.status, 200, `首次打开本地 HTML 应返 200，实际 ${r1.status}: ${r1.text}`);
    assertNoStoreJson(r1, 'POST local-file #1');
    assert.equal(r1.json?.ok, true);
    assert.equal(typeof r1.json?.sessionId, 'string');
    assert.ok(r1.json.sessionId.length > 0);
    assert.equal(r1.json?.displayName, 'pelican-bicycle.html');
    assert.equal(fs.realpathSync(r1.json?.filePath), fs.realpathSync(html1));
    const p1 = parsePreviewUrl(r1.json.previewUrl);
    assert.equal(p1.filePart, 'pelican-bicycle.html');

    const r2 = await inst.api('POST', '/api/web-preview/local-file', {
      filePath: html1,
      workspaceRoot: inst.ws,
    });
    assert.equal(r2.status, 200, `同文件二次打开应返 200，实际 ${r2.status}: ${r2.text}`);
    assertNoStoreJson(r2, 'POST local-file #2');
    assert.equal(r2.json?.ok, true);
    assert.notEqual(r2.json.sessionId, r1.json.sessionId, '同文件双开必须分配彼此独立的 sessionId');
    const p2 = parsePreviewUrl(r2.json.previewUrl);

    // 验证两路会话均可访问入口 HTML 及同目录带 ?query 的相对静态资源
    for (const [label, parsed] of [['会话1', p1], ['会话2', p2]]) {
      const gHtml = await httpRaw(parsed.port, {
        path: `/_cgui_local/${parsed.token}/pelican-bicycle.html`,
        requireRange: false,
      });
      assert.equal(gHtml.status, 200, `${label} 入口 HTML 应返 200`);
      assert.ok(gHtml.text.includes('PELICAN_OK'));
      assertLocalPreviewSecurityHeaders(gHtml.headers, `${label} HTML`);

      const gJs = await httpRaw(parsed.port, {
        path: `/_cgui_local/${parsed.token}/app.js?v=123&mode=strict`,
        requireRange: false,
      });
      assert.equal(gJs.status, 200, `${label} 带 ?query 的相对脚本资源应返 200`);
      assert.ok(gJs.text.includes('OK_QUERY_ASSET'));
      assertLocalPreviewSecurityHeaders(gJs.headers, `${label} JS`);

      const gCss = await httpRaw(parsed.port, {
        path: `/_cgui_local/${parsed.token}/style.css?hash=abc999`,
        requireRange: false,
      });
      assert.equal(gCss.status, 200, `${label} 带 ?query 的相对样式应返 200`);
      assertLocalPreviewSecurityHeaders(gCss.headers, `${label} CSS`);

      // 验证静态根目录自动收窄至 sub/，上层 parent-only.html 不可经 ../ 或根路径读到
      const gParent = await rawTcpHttp(parsed.port, {
        rawTarget: `/_cgui_local/${parsed.token}/../parent-only.html`,
      });
      assert.equal(gParent.status, 403, `${label} 静态根须收窄至目标 HTML 所在目录，越出父目录返 403`);
    }

    // 2) DELETE 校验：缺失或非法 sessionId 返 400 PREVIEW_INVALID_INPUT，不误杀现有会话
    for (const badBody of [{}, { sessionId: '' }, { sessionId: '   ' }, { sessionId: 12345 }, { sessionId: null }]) {
      const delBad = await inst.api('DELETE', '/api/web-preview/local-file', badBody);
      assertErrorJson(delBad, 400, 'PREVIEW_INVALID_INPUT', `DELETE 非法入参 ${JSON.stringify(badBody)}`);
    }
    const delNonJson = await inst.api('DELETE', '/api/web-preview/local-file', 'not-json', {
      headers: { 'Content-Type': 'text/plain' },
    });
    assertErrorJson(delNonJson, 415, 'PREVIEW_UNSUPPORTED_MEDIA_TYPE', 'DELETE 非 JSON Content-Type');

    // 精准关闭会话 1：返 200 { ok: true, closed: true }，会话 1 释放，会话 2 不受影响
    const del1 = await inst.api('DELETE', '/api/web-preview/local-file', { sessionId: r1.json.sessionId });
    assert.equal(del1.status, 200, del1.text);
    assertNoStoreJson(del1, 'DELETE #1');
    assert.deepEqual(del1.json, { ok: true, closed: true });

    // 重复关闭会话 1 或关闭未知 sessionId → 幂等 200 { ok: true, closed: false }
    const del1Again = await inst.api('DELETE', '/api/web-preview/local-file', { sessionId: r1.json.sessionId });
    assert.equal(del1Again.status, 200, del1Again.text);
    assertNoStoreJson(del1Again, 'DELETE #1 idempotent');
    assert.deepEqual(del1Again.json, { ok: true, closed: false });

    // 确认会话 2 依然可用，会话 1 已关闭不可访问
    const p2Alive = await httpRaw(p2.port, {
      path: `/_cgui_local/${p2.token}/pelican-bicycle.html`,
      requireRange: false,
    });
    assert.equal(p2Alive.status, 200, '关闭同文件会话 1 绝不得影响会话 2');

    let p1ClosedOk = false;
    try {
      const p1Dead = await httpRaw(p1.port, {
        path: `/_cgui_local/${p1.token}/pelican-bicycle.html`,
        timeoutMs: 2_000,
        requireRange: false,
      });
      p1ClosedOk = p1Dead.status >= 400;
    } catch {
      p1ClosedOk = true;
    }
    assert.equal(p1ClosedOk, true, '显式 DELETE 后会话 1 端口应已释放或拒绝访问');

    // 先关闭会话 2，准备 5 会话 LRU 池测试
    await inst.api('DELETE', '/api/web-preview/local-file', { sessionId: r2.json.sessionId });

    // 3) 4 会话有界池：依次打开 4 个会话，访问会话 1 使其刷新为最近使用，再开第 5 个会话 → 淘汰最久未用的会话 2
    const sessions = [];
    for (let i = 1; i <= 5; i += 1) {
      const f = inst.writeWsFile(`pool/p${i}/index.html`, `<!doctype html><html><body>POOL_PAGE_${i}</body></html>\n`);
      if (i === 5) {
        // 开第 5 个前先触达第 1 个会话以刷新其 LRU 活跃时间，使第 2 个成为最久未用
        await sleep(30);
        const touch1 = await httpRaw(sessions[0].parsed.port, {
          path: `/_cgui_local/${sessions[0].parsed.token}/index.html`,
          requireRange: false,
        });
        assert.equal(touch1.status, 200, '触达第 1 个会话应返 200');
        await sleep(30);
      }
      const res = await inst.api('POST', '/api/web-preview/local-file', {
        filePath: f,
        workspaceRoot: inst.ws,
      });
      assert.equal(res.status, 200, `开启第 ${i} 个会话应返 200: ${res.text}`);
      sessions.push({ idx: i, sessionId: res.json.sessionId, parsed: parsePreviewUrl(res.json.previewUrl) });
      await sleep(25);
    }

    // 验证最久未用的会话（#2，若按 FIFO 淘汰则 #1；这里核验前 2 个中恰有 1 个被淘汰，优先期望 #2 被 LRU 淘汰）
    const checkAlive = async (s) => {
      try {
        const res = await httpRaw(s.parsed.port, {
          path: `/_cgui_local/${s.parsed.token}/index.html`,
          timeoutMs: 2_000,
          requireRange: false,
        });
        return res.status === 200;
      } catch {
        return false;
      }
    };
    const states = await Promise.all(sessions.map((s) => checkAlive(s)));
    const aliveCount = states.filter(Boolean).length;
    assert.equal(aliveCount, 4, `有界会话池上限为 4，实际存活数 ${aliveCount}: ${JSON.stringify(states)}`);
    assert.equal(states[1], false, `触达会话 #1 后最久未用的会话 #2 应被 LRU 淘汰并强制关闭，实际存活状态: ${JSON.stringify(states)}`);
    assert.equal(states[4], true, '新开启的第 5 个会话必须正常存活');

    // 清理剩余活跃会话
    for (const s of sessions) {
      await inst.api('DELETE', '/api/web-preview/local-file', { sessionId: s.sessionId }).catch(() => {});
    }
  } finally {
    await inst.stop();
  }
});

test('T17 [B17·本地 HTML 接口、24 项白名单、限流与静态端口边界] 严格门禁/400/403/404/405/413/415/429、24 项白名单词法前置防侧信道与安全响应头', async () => {
  const inst = await createIsolatedServer('api-t17');
  try {
    // 准备静态资源目录与全部 24 项白名单文件 + 各类敏感/非白名单/软链/超大文件样本
    const mainHtml = inst.writeWsFile('site/index.html', '<!doctype html><html><body>MAIN_SITE_OK</body></html>\n');
    const mainHtm = inst.writeWsFile('site/alt.htm', '<!doctype html><html><body>ALT_HTM_OK</body></html>\n');
    const siteDir = path.dirname(mainHtml);
    inst.writeWsFile('site/plain.txt', 'PLAIN_TXT_FORBIDDEN\n');
    inst.writeWsFile('site/app.js', 'console.log("ok");\n');
    inst.writeWsFile('site/UPPER.JS', 'console.log("upper");\n');
    inst.writeWsFile('site/UPPER.PNG', getAll24StaticResourceSpecs().find((x) => x.name === 'res.png').body);
    inst.writeWsFile('site/subdir/nested.js', 'console.log("nested");\n');

    // 全部 24 项合法静态扩展名文件
    const all24 = getAll24StaticResourceSpecs();
    assert.equal(all24.length, 24, '前置自检：扩展名白名单样本必须精确为 24 项');
    for (const item of all24) {
      inst.writeWsFile(`site/${item.name}`, item.body);
    }

    // 禁止类文件（磁盘真实存在，用于验证 403 且与不存在的非法后缀同样返 403 消除存在性侧信道）
    const forbiddenExisting = [
      'site/secret.txt',
      'site/data.sqlite',
      'site/local.db',
      'site/dump.sql',
      'site/conf.yaml',
      'site/conf.yml',
      'site/debug.log',
      'site/run.sh',
      'site/tool.py',
      'site/noextfile',
      'site/.env',
      'site/.env.local',
      'site/credentials.json',
      'site/.git/config',
      'site/.ssh/id_rsa',
      'site/.aws/credentials',
    ];
    for (const rel of forbiddenExisting) {
      inst.writeWsFile(rel, 'SENSITIVE_SHOULD_NEVER_SERVE\n');
    }

    // 外部文件与软链样本
    const outsideHtml = inst.writeOutsideFile('escape.html', '<!doctype html><html><body>OUTSIDE</body></html>\n');
    const outsideJs = inst.writeOutsideFile('escape.js', 'console.log("outside");\n');
    const symOutsideHtml = path.join(inst.ws, 'site', 'sym-outside.html');
    fs.symlinkSync(outsideHtml, symOutsideHtml);
    const symParentJs = path.join(siteDir, 'sym-parent.js');
    fs.symlinkSync(outsideJs, symParentJs);
    const symHomeRoot = path.join(inst.runDir, 'sym-home-root');
    fs.symlinkSync(inst.home, symHomeRoot, 'dir');

    // 1) POST /api/web-preview/local-file 控制接口严格校验
    // 1a. 400 PREVIEW_INVALID_INPUT（缺字段、非法 JSON、非 UTF-8、非 .html/.htm、目录）
    for (const [label, body] of [
      ['缺 filePath', { workspaceRoot: inst.ws }],
      ['缺 workspaceRoot', { filePath: mainHtml }],
      ['非 .html 后缀 .js', { filePath: path.join(siteDir, 'app.js'), workspaceRoot: inst.ws }],
      ['非 .html 后缀 .txt', { filePath: path.join(siteDir, 'plain.txt'), workspaceRoot: inst.ws }],
      ['目标为目录', { filePath: siteDir, workspaceRoot: inst.ws }],
    ]) {
      const r = await inst.api('POST', '/api/web-preview/local-file', body);
      assertErrorJson(r, 400, 'PREVIEW_INVALID_INPUT', `控制接口 400 (${label})`);
    }
    const rBadJson = await inst.api('POST', '/api/web-preview/local-file', '{broken json', {
      headers: { 'Content-Type': 'application/json' },
    });
    assertErrorJson(rBadJson, 400, 'PREVIEW_INVALID_INPUT', '非法 JSON 返 400');

    const rBadUtf8 = await httpRaw(inst.port, {
      method: 'POST',
      path: '/api/web-preview/local-file',
      body: Buffer.from([0x7b, 0xff, 0xfe, 0x7d]),
      headers: { 'Content-Type': 'application/json' },
    });
    assertErrorJson(rBadUtf8, 400, 'PREVIEW_INVALID_INPUT', '非法 UTF-8 字节返 400');

    // 1b. 413 PREVIEW_PAYLOAD_TOO_LARGE（超 8 KiB）
    const rTooBig = await inst.api('POST', '/api/web-preview/local-file', {
      filePath: mainHtml,
      workspaceRoot: inst.ws,
      pad: 'A'.repeat(9 * 1024),
    });
    assertErrorJson(rTooBig, 413, 'PREVIEW_PAYLOAD_TOO_LARGE', '超过 8 KiB 请求体返 413');

    // 1c. 415 PREVIEW_UNSUPPORTED_MEDIA_TYPE（非 application/json 或带压缩 Content-Encoding）
    const rBadCt = await inst.api('POST', '/api/web-preview/local-file', JSON.stringify({ filePath: mainHtml, workspaceRoot: inst.ws }), {
      headers: { 'Content-Type': 'text/plain' },
    });
    assertErrorJson(rBadCt, 415, 'PREVIEW_UNSUPPORTED_MEDIA_TYPE', '非 JSON Content-Type 返 415');

    const rGzip = await inst.api('POST', '/api/web-preview/local-file', { filePath: mainHtml, workspaceRoot: inst.ws }, {
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    });
    assertErrorJson(rGzip, 415, 'PREVIEW_UNSUPPORTED_MEDIA_TYPE', '压缩 Content-Encoding 返 415');

    // 1d. 403 FILE_READ_FORBIDDEN（根/盘符根/主目录/软链主目录/未登记目录/越界/软链逃逸/敏感路径/保留名）
    const unregisteredWs = path.join(inst.runDir, 'unregistered-ws');
    fs.mkdirSync(unregisteredWs, { recursive: true });
    const unregHtml = path.join(unregisteredWs, 'a.html');
    fs.writeFileSync(unregHtml, '<!doctype html><html><body>UNREG</body></html>\n');

    for (const [label, body] of [
      ['根目录 /', { filePath: '/etc/index.html', workspaceRoot: '/' }],
      ['Windows 盘符根 C:\\', { filePath: 'C:\\demo\\a.html', workspaceRoot: 'C:\\' }],
      ['Windows 盘符根 C:/', { filePath: 'C:/demo/a.html', workspaceRoot: 'C:/' }],
      ['用户主目录本身', { filePath: mainHtml, workspaceRoot: inst.home }],
      ['指向主目录的软链根', { filePath: mainHtml, workspaceRoot: symHomeRoot }],
      ['未登记工作区', { filePath: unregHtml, workspaceRoot: unregisteredWs }],
      ['越出工作区边界', { filePath: outsideHtml, workspaceRoot: inst.ws }],
      ['符号链接逃逸', { filePath: symOutsideHtml, workspaceRoot: inst.ws }],
      ['受保护配置目录', { filePath: path.join(inst.guiDir, 'network.html'), workspaceRoot: inst.guiDir }],
      ['Windows 设备保留名 CON.html', { filePath: path.join(siteDir, 'CON.html'), workspaceRoot: inst.ws }],
    ]) {
      const r = await inst.api('POST', '/api/web-preview/local-file', body);
      assertErrorJson(r, 403, 'FILE_READ_FORBIDDEN', `越权隔离 (${label})`);
    }

    // 1e. 404 FILE_NOT_FOUND（已登记工作区内目标 HTML 不存在）
    const r404 = await inst.api('POST', '/api/web-preview/local-file', {
      filePath: path.join(siteDir, 'does-not-exist.html'),
      workspaceRoot: inst.ws,
    });
    assertErrorJson(r404, 404, 'FILE_NOT_FOUND', '不存在的本地 HTML 返 404');

    // 1f. 合法开启（同时验证 .htm 与无 Sec-Fetch-Site / Sec-Fetch-Site: same-origin 放行）
    const openHtm = await inst.api('POST', '/api/web-preview/local-file', {
      filePath: mainHtm,
      workspaceRoot: inst.ws,
    }, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(openHtm.status, 200, `.htm 后缀 + same-origin 应返 200: ${openHtm.text}`);
    await inst.api('DELETE', '/api/web-preview/local-file', { sessionId: openHtm.json.sessionId });

    const opened = await inst.api('POST', '/api/web-preview/local-file', {
      filePath: mainHtml,
      workspaceRoot: inst.ws,
    });
    assert.equal(opened.status, 200, `合法打开应返 200: ${opened.text}`);
    const { port: pPort, token, origin: previewOrigin } = parsePreviewUrl(opened.json.previewUrl);

    try {
      // 1g. 403 PREVIEW_LOCAL_ONLY（边缘转发头、跨站 Origin、Sec-Fetch-Site: cross-site/same-site、活跃预览代理源嵌套）
      for (const [label, extraHeaders] of [
        ['边缘转发头 CF-Ray', { 'CF-Ray': 'abc-HKG' }],
        ['边缘转发头 X-Forwarded-For', { 'X-Forwarded-For': '203.0.113.10' }],
        ['跨站 Origin', { Origin: 'https://evil.example' }],
        ['Sec-Fetch-Site: cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
        ['Sec-Fetch-Site: same-site', { 'Sec-Fetch-Site': 'same-site' }],
        ['来自活跃预览代理源嵌套请求', { Origin: previewOrigin }],
      ]) {
        const rLocalOnly = await inst.api('POST', '/api/web-preview/local-file', {
          filePath: mainHtml,
          workspaceRoot: inst.ws,
        }, { headers: extraHeaders });
        assertErrorJson(rLocalOnly, 403, 'PREVIEW_LOCAL_ONLY', `本地门禁 (${label})`);
      }

      // 2) 静态端口全边界校验
      // 2a. 伪造 Host → 403 FILE_READ_FORBIDDEN
      for (const badHost of [`evil.example:${pPort}`, `localhost:${pPort}`, `127.0.0.1:${inst.port}`]) {
        const rHost = await rawTcpHttp(pPort, {
          rawTarget: `/_cgui_local/${token}/index.html`,
          hostHeader: badHost,
        });
        assert.equal(rHost.status, 403, `伪造 Host=${badHost} 须返 403，实际 ${rHost.status}`);
        assert.equal(rHost.json?.code, 'FILE_READ_FORBIDDEN');
      }

      // 2b. 非 GET/HEAD → 405 METHOD_NOT_ALLOWED；HEAD → 200 空体 + 安全头
      const rPost = await httpRaw(pPort, {
        method: 'POST',
        path: `/_cgui_local/${token}/index.html`,
        body: '{}',
        requireRange: false,
      });
      assert.equal(rPost.status, 405, `静态端口 POST 须返 405，实际 ${rPost.status}`);
      assert.equal(rPost.json?.code, 'METHOD_NOT_ALLOWED');

      const rHead = await httpRaw(pPort, {
        method: 'HEAD',
        path: `/_cgui_local/${token}/index.html`,
        requireRange: false,
      });
      assert.equal(rHead.status, 200, '静态端口 HEAD 应返 200');
      assert.equal(rHead.buf.length, 0, 'HEAD 响应体须为空');
      assertLocalPreviewSecurityHeaders(rHead.headers, 'HEAD index.html');

      // 2c. 变长 / 大写 / 错令牌 / 缺前缀 → 403 FILE_READ_FORBIDDEN
      const flippedToken = `${token[0] === 'a' ? 'b' : 'a'}${token.slice(1)}`;
      for (const [label, target] of [
        ['63位短令牌', `/_cgui_local/${token.slice(0, 63)}/index.html`],
        ['65位长令牌', `/_cgui_local/${token}0/index.html`],
        ['大写十六进制令牌', `/_cgui_local/${token.toUpperCase()}/index.html`],
        ['错误64位令牌', `/_cgui_local/${flippedToken}/index.html`],
        ['无前缀根路径', '/index.html'],
      ]) {
        const rTok = await rawTcpHttp(pPort, { rawTarget: target });
        assert.equal(rTok.status, 403, `非法令牌 (${label}) 须返 403，实际 ${rTok.status}`);
        assert.equal(rTok.json?.code, 'FILE_READ_FORBIDDEN');
      }

      // 2d. 全部 24 项白名单扩展名（含大写扩展名）均 200 + 统一安全响应头（含 X-DNS-Prefetch-Control: off）
      for (const item of [...all24, { name: 'UPPER.JS' }, { name: 'UPPER.PNG' }]) {
        const rOk = await httpRaw(pPort, {
          path: `/_cgui_local/${token}/${item.name}`,
          requireRange: false,
        });
        assert.equal(rOk.status, 200, `白名单静态资源 ${item.name} 应返 200，实际 ${rOk.status}: ${rOk.text}`);
        assertLocalPreviewSecurityHeaders(rOk.headers, `24项白名单 ${item.name}`);
      }

      // 2e. 编码遍历 / 反斜杠 / 空字节 / 冒号 ADS / 敏感目录 / 高危凭据 / Windows 保留名 / 软链 / 目录 / 非白名单后缀（存在与不存在均先返 403 消除侧信道）
      const forbiddenStaticTargets = [
        ['编码 %2E%2E', `/_cgui_local/${token}/%2E%2E/index.html`],
        ['编码 %2e%2e', `/_cgui_local/${token}/%2e%2e/app.js`],
        ['编码正斜杠 %2f', `/_cgui_local/${token}/subdir%2fnested.js`],
        ['编码反斜杠 %5c', `/_cgui_local/${token}/subdir%5cnested.js`],
        ['编码空字节 %00', `/_cgui_local/${token}/app%00.js`],
        ['编码 ADS %3a%3a$DATA', `/_cgui_local/${token}/app.js%3a%3a$DATA`],
        ['非法百分号 %ZZ', `/_cgui_local/${token}/app%ZZ.js`],
        ['原始反斜杠', `/_cgui_local/${token}/subdir\\nested.js`],
        ['原始冒号', `/_cgui_local/${token}/app.js:stream`],
        ['.env 凭据', `/_cgui_local/${token}/.env`],
        ['.env.local 凭据', `/_cgui_local/${token}/.env.local`],
        ['高危凭据 credentials.json', `/_cgui_local/${token}/credentials.json`],
        ['隐藏目录 .git/config', `/_cgui_local/${token}/.git/config`],
        ['隐藏目录 .ssh/id_rsa', `/_cgui_local/${token}/.ssh/id_rsa`],
        ['隐藏目录 .aws/credentials', `/_cgui_local/${token}/.aws/credentials`],
        ['Windows 保留名 CON.txt', `/_cgui_local/${token}/CON.txt`],
        ['Windows 保留名 CON.js', `/_cgui_local/${token}/CON.js`],
        ['Windows 保留名 NUL..js', `/_cgui_local/${token}/NUL..js`],
        ['Windows 保留名 PRN .css', `/_cgui_local/${token}/PRN%20.css`],
        ['软链指向外部 .js', `/_cgui_local/${token}/sym-parent.js`],
        ['子目录路径本身', `/_cgui_local/${token}/subdir`],
        // 非 24 项白名单后缀（存在 + 不存在，均先词法拦 403，绝不返 404 暴露存在性）
        ['存在 .txt', `/_cgui_local/${token}/secret.txt`],
        ['不存在 .txt（侧信道）', `/_cgui_local/${token}/never-existed-999.txt`],
        ['存在 .sqlite', `/_cgui_local/${token}/data.sqlite`],
        ['存在 .db', `/_cgui_local/${token}/local.db`],
        ['存在 .sql', `/_cgui_local/${token}/dump.sql`],
        ['存在 .yaml', `/_cgui_local/${token}/conf.yaml`],
        ['存在 .yml', `/_cgui_local/${token}/conf.yml`],
        ['存在 .log', `/_cgui_local/${token}/debug.log`],
        ['存在 .sh', `/_cgui_local/${token}/run.sh`],
        ['存在 .py', `/_cgui_local/${token}/tool.py`],
        ['存在无后缀文件', `/_cgui_local/${token}/noextfile`],
        ['不存在无后缀文件', `/_cgui_local/${token}/noext-missing`],
      ];
      for (const [label, rawTarget] of forbiddenStaticTargets) {
        const rF = await rawTcpHttp(pPort, { rawTarget });
        assert.equal(rF.status, 403, `静态端口拒绝 (${label}) 须返 403，实际 ${rF.status} (${rF.text.slice(0, 120)})`);
        assert.equal(rF.json?.code, 'FILE_READ_FORBIDDEN', `静态端口拒绝 (${label}) code 须为 FILE_READ_FORBIDDEN`);
      }

      // 2f. 24 项白名单后缀但磁盘不存在 → 404 FILE_NOT_FOUND
      const rMissingJs = await httpRaw(pPort, {
        path: `/_cgui_local/${token}/missing-whitelist-file.js`,
        requireRange: false,
      });
      assert.equal(rMissingJs.status, 404, `白名单后缀磁盘不存在应返 404，实际 ${rMissingJs.status}`);
      assert.equal(rMissingJs.json?.code, 'FILE_NOT_FOUND');

      // 2g. 单文件超过 16 MiB → 413 PAYLOAD_TOO_LARGE
      const hugeJsPath = path.join(siteDir, 'over-16mb.js');
      const fdHuge = fs.openSync(hugeJsPath, 'w');
      try {
        fs.ftruncateSync(fdHuge, 16 * 1024 * 1024 + 2048);
      } finally {
        fs.closeSync(fdHuge);
      }
      const r413 = await httpRaw(pPort, {
        path: `/_cgui_local/${token}/over-16mb.js`,
        requireRange: false,
      });
      assert.equal(r413.status, 413, `单文件超 16 MiB 须返 413，实际 ${r413.status}: ${r413.text}`);
      assert.equal(r413.json?.code, 'PAYLOAD_TOO_LARGE');

      // 2h. HTTP 请求层并发超过 32 → 429 TOO_MANY_REQUESTS + Connection: close
      // 准备一个 12 MiB 合法 .js 文件，打开 32 条慢读（paused socket）TCP 请求占满并发槽位，再发突发请求触发 429
      const mediumJsPath = path.join(siteDir, 'slow-12mb.js');
      fs.writeFileSync(mediumJsPath, Buffer.alloc(12 * 1024 * 1024, 0x20));
      const slowSockets = [];
      try {
        const reqBytes = Buffer.from(
          `GET /_cgui_local/${token}/slow-12mb.js HTTP/1.1\r\nHost: 127.0.0.1:${pPort}\r\nConnection: close\r\n\r\n`,
          'ascii',
        );
        await Promise.all(Array.from({ length: 34 }, () => new Promise((resolve) => {
          const s = net.connect(pPort, '127.0.0.1', () => {
            s.pause(); // 制造读背压，保持响应流在途占满并发槽位
            s.write(reqBytes);
            resolve();
          });
          s.on('error', () => resolve());
          slowSockets.push(s);
        })));
        await sleep(120);

        const burst = await Promise.all(Array.from({ length: 10 }, () => rawTcpHttp(pPort, {
          rawTarget: `/_cgui_local/${token}/app.js`,
          timeoutMs: 6_000,
        }).catch((e) => ({ status: 0, error: String(e) }))));
        const hit429 = burst.find((b) => b.status === 429);
        assert.ok(hit429, `并发超过 32 必须触发 429 TOO_MANY_REQUESTS，实际状态: ${JSON.stringify(burst.map((b) => b.status))}`);
        assert.equal(hit429.json?.code, 'TOO_MANY_REQUESTS');
        assert.match(String(hit429.headers?.connection || ''), /close/i, '429 响应必须附带 Connection: close');
      } finally {
        for (const s of slowSockets) {
          try { s.destroy(); } catch { /* ignore */ }
        }
        await sleep(100);
      }
    } finally {
      await inst.api('DELETE', '/api/web-preview/local-file', { sessionId: opened.json.sessionId }).catch(() => {});
    }
  } finally {
    await inst.stop();
  }
});
