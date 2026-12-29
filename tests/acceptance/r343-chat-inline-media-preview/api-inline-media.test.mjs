// r343-chat-inline-media-preview 后端 HTTP 与安全契约黑盒测试（node --test，精确 7 条：T17–T23 对应 B17–B23）
// 依据：.devflow/r343-chat-inline-media-preview-接口.md（§1.4, §2, B17–B23）
// 原则：仅通过公开 HTTP 接口与临时隔离夹具交互，不导入项目源码、不 mock 内部层。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ALL_19_MEDIA_SPECS } from './helpers/media-fixtures.mjs';

const BASE_URL = process.env.R343_BASE_URL || '';
const MANIFEST_PATH = process.env.R343_MANIFEST || '';
const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);

if (!BASE_URL || !MANIFEST_PATH || !fs.existsSync(MANIFEST_PATH)) {
  throw new Error('缺少 R343_BASE_URL 或 R343_MANIFEST，请通过 run.sh 启动验收测试');
}

const parsedBase = new URL(BASE_URL);
const HOST = parsedBase.hostname;
const PORT = Number(parsedBase.port || 80);
if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) || PROTECTED_PORTS.has(PORT) || PORT < 6741 || PORT > 6769) {
  throw new Error(`拒绝受保护或越界端口 BASE_URL=${BASE_URL}（仅允许本机 6741–6769）`);
}

const m = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
const OS_USER = (() => {
  try { return os.userInfo().username || ''; } catch { return ''; }
})();

// ---------------------------------------------------------------------------
// 公共原生 HTTP 与契约断言工具
// ---------------------------------------------------------------------------
function httpReq({ method = 'GET', urlPath, headers = {}, body = undefined, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const reqHeaders = {
      ...headers,
      ...(payload !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
    };
    const req = http.request({
      host: HOST,
      port: PORT,
      method,
      path: urlPath,
      headers: reqHeaders,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: buf, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`HTTP timeout (${timeoutMs}ms): ${method} ${urlPath}`)));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function mediaUrl(filePath, withinPath = undefined) {
  const qs = [`path=${encodeURIComponent(filePath)}`];
  if (withinPath !== undefined) qs.push(`within=${encodeURIComponent(withinPath)}`);
  return `/api/files/inline-media?${qs.join('&')}`;
}

function assertNoPathLeak(text, label) {
  const needles = [m.homeDir, m.wsRepo, m.runDir, '/server/routes/', 'node:internal', '    at '].filter(Boolean);
  if (OS_USER.length >= 3) needles.push(`/Users/${OS_USER}`, `\\Users\\${OS_USER}`);
  for (const s of needles) {
    assert.equal(text.includes(s), false, `${label}: 错误响应泄露敏感路径或堆栈 (${s}) => ${text.slice(0, 260)}`);
  }
}

function assertMediaOkHeaders(res, { expectedMimes, expectedKind, expectedSize, isSvg = false, isHead = false, label }) {
  const h = res.headers;
  const ct = String(h['content-type'] || '').split(';')[0].trim().toLowerCase();
  assert.ok(
    expectedMimes.includes(ct),
    `${label}: Content-Type 应属于 ${JSON.stringify(expectedMimes)}，实际=${h['content-type']}`,
  );
  assert.equal(String(h['x-content-type-options'] || '').toLowerCase(), 'nosniff', `${label}: 缺少 nosniff`);
  const cc = String(h['cache-control'] || '').toLowerCase();
  assert.ok(
    cc.includes('no-store') && cc.includes('no-cache') && cc.includes('must-revalidate'),
    `${label}: Cache-Control 须含 no-store, no-cache, must-revalidate，实际=${h['cache-control']}`,
  );
  assert.equal(String(h['cross-origin-resource-policy'] || '').toLowerCase(), 'same-origin', `${label}: CORP 须为 same-origin`);
  assert.equal(String(h['accept-ranges'] || '').toLowerCase(), 'bytes', `${label}: Accept-Ranges 须为 bytes`);
  assert.ok(String(h['etag'] || '').trim().length > 0, `${label}: 须返回 ETag`);
  assert.ok(String(h['last-modified'] || '').trim().length > 0, `${label}: 须返回 Last-Modified`);
  assert.equal(String(h['x-cgui-media-kind'] || '').toLowerCase(), expectedKind, `${label}: X-CGUI-Media-Kind 应为 ${expectedKind}`);

  const csp = String(h['content-security-policy'] || '').toLowerCase();
  assert.ok(csp.includes('sandbox'), `${label}: Content-Security-Policy 须包含 sandbox，实际=${h['content-security-policy']}`);
  if (isSvg) {
    assert.ok(csp.includes("base-uri 'none'"), `${label}: SVG CSP 须禁用 base-uri 'none'，实际=${h['content-security-policy']}`);
    assert.ok(csp.includes("form-action 'none'"), `${label}: SVG CSP 须禁用 form-action 'none'，实际=${h['content-security-policy']}`);
    assert.ok(
      csp.includes("script-src 'none'") || csp.includes("default-src 'none'"),
      `${label}: SVG CSP 须明确禁止脚本与外联，实际=${h['content-security-policy']}`,
    );
  }

  if (expectedSize !== undefined) {
    assert.equal(Number(h['content-length']), expectedSize, `${label}: Content-Length 须等于 ${expectedSize}`);
  }
  if (isHead) {
    assert.equal(res.body.length, 0, `${label}: HEAD 响应体必须为空`);
  } else if (expectedSize !== undefined) {
    assert.equal(res.body.length, expectedSize, `${label}: GET 响应体字节数须等于 ${expectedSize}`);
  }
}

function assertMediaError(res, expectedStatus, expectedCode, { isHead = false, label }) {
  assert.equal(res.status, expectedStatus, `${label}: 期望 HTTP ${expectedStatus}，实际 ${res.status} (${res.text.slice(0, 220)})`);
  const cc = String(res.headers['cache-control'] || '').toLowerCase();
  assert.ok(cc.includes('no-store'), `${label}: 错误响应须含 Cache-Control: no-store，实际=${res.headers['cache-control']}`);
  assert.equal(
    res.headers['x-cgui-error-code'],
    expectedCode,
    `${label}: X-CGUI-Error-Code 应为 ${expectedCode}，实际=${res.headers['x-cgui-error-code']}`,
  );
  if (isHead) {
    assert.equal(res.body.length, 0, `${label}: HEAD 错误响应体必须为空`);
  } else {
    assert.ok(res.json && typeof res.json === 'object', `${label}: GET 错误响应须为 JSON (${res.text.slice(0, 200)})`);
    assert.equal(res.json.ok, false, `${label}: ok 应为 false`);
    assert.equal(res.json.code, expectedCode, `${label}: JSON code 应为 ${expectedCode}`);
    assert.equal(typeof res.json.error, 'string', `${label}: JSON error 须为字符串`);
    assert.ok(res.json.error.trim().length > 0, `${label}: JSON error 不得为空`);
    assertNoPathLeak(res.text, label);
  }
}

/** 建立原始 TCP 慢连接，在收到首个响应头后 pause 读取，真实占住服务端并发读流槽位。 */
function holdSlowConnection({ urlPath, headers = {}, expectedStatuses = [200, 206], timeoutMs = 8_000 }) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: HOST, port: PORT });
    let headerBuf = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error(`holdSlowConnection 超时: ${urlPath}`));
      }
    }, timeoutMs);

    sock.on('connect', () => {
      const lines = [
        `GET ${urlPath} HTTP/1.1`,
        `Host: ${HOST}:${PORT}`,
        'Connection: keep-alive',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      sock.write(lines.join('\r\n'));
    });

    sock.on('data', (chunk) => {
      if (settled) return;
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const headEnd = headerBuf.indexOf('\r\n\r\n');
      if (headEnd !== -1) {
        const statusLine = headerBuf.slice(0, headEnd).toString('latin1').split('\r\n')[0] || '';
        const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
        const status = match ? Number(match[1]) : 0;
        sock.pause();
        clearTimeout(timer);
        settled = true;
        if (!expectedStatuses.includes(status)) {
          sock.destroy();
          resolve({ status, rejected: true, close: async () => {} });
          return;
        }
        resolve({
          status,
          rejected: false,
          close: () => new Promise((r) => {
            sock.once('close', r);
            sock.destroy();
          }),
        });
      }
    });

    sock.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

async function addTempImageProvider(name, savePath) {
  const res = await httpReq({
    method: 'POST',
    urlPath: '/api/image-providers',
    body: {
      name,
      protocol: 'openai',
      apiKey: 'sk-r343-temp-key',
      baseURL: 'http://127.0.0.1:9/v1',
      model: 'gpt-image-1',
      size: '1024x1024',
      savePath,
    },
  });
  return res;
}

async function deleteTempImageProvider(id) {
  if (!id) return;
  await httpReq({ method: 'DELETE', urlPath: `/api/image-providers/${encodeURIComponent(id)}` }).catch(() => {});
}

// ===========================================================================
// T17 [B17] 三类白名单根精准隔离、伪造/未登记 within 拒 403 与惰性抗挂盘短路
// ===========================================================================
test('T17 [B17] 三类白名单根精准隔离、伪造或未登记 within 拒 403、参数 400 与惰性抗挂盘短路', async () => {
  // 1) 白名单根 ①：已登记 within 内常规 .png 与工作区内合法 .claude/arch.png
  const chartBytes = fs.readFileSync(m.files.chartPng);
  const archBytes = fs.readFileSync(m.files.claudeArchPng);
  for (const method of ['GET', 'HEAD']) {
    const rChart = await httpReq({ method, urlPath: mediaUrl(m.files.chartPng, m.wsRepo) });
    assert.equal(rChart.status, 200, rChart.text);
    assertMediaOkHeaders(rChart, {
      expectedMimes: ['image/png'],
      expectedKind: 'image',
      expectedSize: chartBytes.length,
      isHead: method === 'HEAD',
      label: `T17 within chart.png (${method})`,
    });
    if (method === 'GET') assert.ok(rChart.body.equals(chartBytes), 'chart.png 响应字节须精确一致');

    const rArch = await httpReq({ method, urlPath: mediaUrl(m.files.claudeArchPng, m.wsRepo) });
    assert.equal(rArch.status, 200, `工作区内合法 .claude/arch.png 不得误拦: ${rArch.text}`);
    assertMediaOkHeaders(rArch, {
      expectedMimes: ['image/png'],
      expectedKind: 'image',
      expectedSize: archBytes.length,
      isHead: method === 'HEAD',
      label: `T17 within .claude/arch.png (${method})`,
    });
  }

  // 2) 白名单根 ②：已登记生图保存目录内 .webp（不传 within 也须放行）
  const genBytes = fs.readFileSync(m.files.imagegenWebp);
  const rGen = await httpReq({ urlPath: mediaUrl(m.files.imagegenWebp) });
  assert.equal(rGen.status, 200, `已登记生图保存目录 .webp 须放行 200: ${rGen.text}`);
  assertMediaOkHeaders(rGen, {
    expectedMimes: ['image/webp'],
    expectedKind: 'image',
    expectedSize: genBytes.length,
    label: 'T17 imagegen-save webp',
  });

  // 3) 白名单根 ③：本机上传附件目录内 .jpg
  const upBytes = fs.readFileSync(m.files.uploadedJpg);
  const rUp = await httpReq({ urlPath: mediaUrl(m.files.uploadedJpg) });
  assert.equal(rUp.status, 200, `本机上传附件目录 .jpg 须放行 200: ${rUp.text}`);
  assertMediaOkHeaders(rUp, {
    expectedMimes: ['image/jpeg'],
    expectedKind: 'image',
    expectedSize: upBytes.length,
    label: 'T17 upload-dir jpg',
  });

  // 4) 用户家目录内非三类白名单私有 .png -> 403 MEDIA_FORBIDDEN
  for (const method of ['GET', 'HEAD']) {
    const rPriv1 = await httpReq({ method, urlPath: mediaUrl(m.files.homePrivatePng) });
    assertMediaError(rPriv1, 403, 'MEDIA_FORBIDDEN', { isHead: method === 'HEAD', label: `T17 家目录私有图无within (${method})` });
    const rPriv2 = await httpReq({ method, urlPath: mediaUrl(m.files.homePrivatePng, m.wsRepo) });
    assertMediaError(rPriv2, 403, 'MEDIA_FORBIDDEN', { isHead: method === 'HEAD', label: `T17 家目录私有图带wsRepo (${method})` });
  }

  // 5) 伪造 / 未登记 / 敏感 / 保留名 / 软链指向受保护目录的 within -> 一律 403 MEDIA_FORBIDDEN（绝不以 400 泄存在性）
  const badWithins = [
    ['文件系统根 /', '/', m.files.chartPng],
    ['/etc 目录', '/etc', m.files.chartPng],
    ['用户家目录根 HOME', m.homeDir, m.files.homePrivatePng],
    ['受保护 .claude-gui', m.sensitiveDirs.guiDir, m.files.guiSecretPng],
    ['受保护 .ssh', m.sensitiveDirs.sshDir, m.files.sshSecretPng],
    ['未登记普通家目录子目录', m.unregisteredHomeDir, m.files.unregisteredPng],
    ['带保留名 within', path.join(m.wsRepo, 'CON'), m.files.chartPng],
    ['软链指向受保护目录 within', m.links.symWithinSsh, m.files.sshSecretPng],
  ];
  for (const [desc, withinVal, targetPath] of badWithins) {
    for (const method of ['GET', 'HEAD']) {
      const r = await httpReq({ method, urlPath: mediaUrl(targetPath, withinVal) });
      assertMediaError(r, 403, 'MEDIA_FORBIDDEN', { isHead: method === 'HEAD', label: `T17 非法within:${desc} (${method})` });
    }
  }

  // 6) 非法参数 -> 400 MEDIA_INVALID_PATH（GET + HEAD）
  const invalidQueries = [
    ['缺少 path', `within=${encodeURIComponent(m.wsRepo)}`],
    ['空串 path', `path=&within=${encodeURIComponent(m.wsRepo)}`],
    ['多值数组 path', `path=${encodeURIComponent(m.files.chartPng)}&path=${encodeURIComponent(m.files.chartPng)}&within=${encodeURIComponent(m.wsRepo)}`],
    ['相对路径 path', `path=out/chart.png&within=${encodeURIComponent(m.wsRepo)}`],
    ['含控制字符 path', `path=${encodeURIComponent(`${m.files.chartPng}\u0000`)}&within=${encodeURIComponent(m.wsRepo)}`],
    ['空串 within', `path=${encodeURIComponent(m.files.chartPng)}&within=`],
    ['多值数组 within', `path=${encodeURIComponent(m.files.chartPng)}&within=${encodeURIComponent(m.wsRepo)}&within=${encodeURIComponent(m.wsRepo)}`],
    ['相对路径 within', `path=${encodeURIComponent(m.files.chartPng)}&within=relative-dir`],
    ['含控制字符 within', `path=${encodeURIComponent(m.files.chartPng)}&within=${encodeURIComponent(`${m.wsRepo}\u0000`)}`],
    ['目标为目录', `path=${encodeURIComponent(path.dirname(m.files.chartPng))}&within=${encodeURIComponent(m.wsRepo)}`],
  ];
  for (const [desc, qs] of invalidQueries) {
    for (const method of ['GET', 'HEAD']) {
      const r = await httpReq({ method, urlPath: `/api/files/inline-media?${qs}` });
      assertMediaError(r, 400, 'MEDIA_INVALID_PATH', { isHead: method === 'HEAD', label: `T17 非法参数:${desc} (${method})` });
    }
  }

  // 7) 惰性抗挂盘短路：存在异常循环软链生图保存目录时，合法 within 内存在图迅速 200，不存在图直接短路 404
  const badProv = await addTempImageProvider('r343-broken-save-dir', m.brokenSaveDir);
  const badProvId = badProv.status === 200 ? badProv.json?.id : null;
  try {
    const t0 = Date.now();
    const hitOk = await httpReq({ urlPath: mediaUrl(m.files.chartPng, m.wsRepo) });
    const dtOk = Date.now() - t0;
    assert.equal(hitOk.status, 200, `异常保存目录不得阻塞合法 within 命中: ${hitOk.text}`);
    assert.ok(dtOk < 2_000, `合法 within 命中须立即短路（实测 ${dtOk}ms）`);

    const t1 = Date.now();
    const missInWs = await httpReq({ urlPath: mediaUrl(path.join(m.wsRepo, 'out', 'not-found-short-circuit.png'), m.wsRepo) });
    const dtMiss = Date.now() - t1;
    assertMediaError(missInWs, 404, 'MEDIA_NOT_FOUND', { label: 'T17 工作区内缺失图片直接短路 404' });
    assert.ok(dtMiss < 2_000, `工作区内缺失图片应直接短路返 404 而不被异常保存目录阻塞（实测 ${dtMiss}ms）`);
  } finally {
    await deleteTempImageProvider(badProvId);
  }
});

// ===========================================================================
// T18 [B18] 生图配置包含根路径、家目录根或受保护敏感目录时自动过滤保护
// ===========================================================================
test('T18 [B18] 生图配置保存目录含文件系统根、家目录根或敏感目录（.ssh/.claude-gui）自动过滤返回 403', async () => {
  const createdIds = [];
  const dangerousSaveDirs = [
    ['root', '/', m.files.outsidePng],
    ['home-root', m.homeDir, m.files.homeRootPng],
    ['home-ssh', m.sensitiveDirs.sshDir, m.files.sshSecretPng],
    ['home-gui', m.sensitiveDirs.guiDir, m.files.guiSecretPng],
  ];
  try {
    for (const [tag, dir] of dangerousSaveDirs) {
      const r = await addTempImageProvider(`r343-bad-savedir-${tag}`, dir);
      if (r.status === 200 && r.json?.id) createdIds.push(r.json.id);
    }
    // 无论生图配置接口是入口拒绝还是落盘后运行时过滤，这些异常根目录下的媒体均严禁放行
    for (const [tag, _dir, samplePath] of dangerousSaveDirs) {
      for (const method of ['GET', 'HEAD']) {
        const res = await httpReq({ method, urlPath: mediaUrl(samplePath) });
        assertMediaError(res, 403, 'MEDIA_FORBIDDEN', {
          isHead: method === 'HEAD',
          label: `T18 异常生图保存目录(${tag})媒体必须返 403 MEDIA_FORBIDDEN`,
        });
      }
    }
    // 正常已登记生图目录仍不受影响
    const validRes = await httpReq({ urlPath: mediaUrl(m.files.imagegenWebp) });
    assert.equal(validRes.status, 200, '过滤异常生图目录后正常已登记生图目录仍须 200 放行');
  } finally {
    for (const id of createdIds) await deleteTempImageProvider(id);
  }
});

// ===========================================================================
// T19 [B19] 逐段软链逃逸、越界不泄存在性与悬空非媒体软链一致 403
// ===========================================================================
test('T19 [B19] 逐段软链逃逸、外部折回与越界不存在统一 403 MEDIA_FORBIDDEN，非媒体软链存在/悬空一致 403 MEDIA_UNSUPPORTED_TYPE', async () => {
  // 1) 越界与软链逃逸矩阵 -> 均须先于 404 返回 403 MEDIA_FORBIDDEN（GET + HEAD）
  const escapeCases = [
    ['工作区内实体软链逃逸', m.links.symDirectOutside],
    ['工作区内中间段软链逃逸', path.join(m.links.symDirOutside, 'nested.png')],
    ['工作区内多跳软链逃逸', m.links.symHop1],
    ['工作区内悬空软链逃逸（绝不返 404）', m.links.symDanglingOutside],
    ['工作区内指向受保护 .ssh 软链', m.links.symProtectedSsh],
    ['工作区内指向受保护 .claude-gui 软链', m.links.symProtectedGui],
    ['软链指向外部目录后 .. 折回工作区', `${m.links.symBounceDir}/../ws-repo/out/chart.png`],
    ['经外部存在目录 .. 折回工作区', `${m.outsideBox}/../ws-repo/out/chart.png`],
    ['经外部不存在目录 .. 折回工作区', `${path.join(m.runDir, 'nonexistent-outside-dir')}/../ws-repo/out/chart.png`],
    ['白名单外不存在媒体（绝不以 404 泄存在性）', path.join(m.outsideBox, 'never-exists-media.png')],
  ];
  for (const [desc, target] of escapeCases) {
    for (const method of ['GET', 'HEAD']) {
      const r = await httpReq({ method, urlPath: mediaUrl(target, m.wsRepo) });
      assertMediaError(r, 403, 'MEDIA_FORBIDDEN', { isHead: method === 'HEAD', label: `T19 ${desc} (${method})` });
    }
  }

  // 2) 工作区内软链指向非媒体后缀（存在 a.png -> secret.env 与悬空 b.png -> missing.env）-> 统一 403 MEDIA_UNSUPPORTED_TYPE，无 404 差分
  for (const [desc, linkPath] of [
    ['工作区内软链指向存在非媒体 secret.env', m.links.symNonMediaExists],
    ['工作区内悬空软链指向缺失非媒体 missing.env', m.links.symNonMediaDangling],
  ]) {
    for (const method of ['GET', 'HEAD']) {
      const r = await httpReq({ method, urlPath: mediaUrl(linkPath, m.wsRepo) });
      assertMediaError(r, 403, 'MEDIA_UNSUPPORTED_TYPE', { isHead: method === 'HEAD', label: `T19 ${desc} (${method})` });
    }
  }

  // 3) 仅严格落于允许白名单根内且合法媒体扩展名的不存在文件 -> 404 MEDIA_NOT_FOUND
  for (const method of ['GET', 'HEAD']) {
    const r404 = await httpReq({ method, urlPath: mediaUrl(path.join(m.wsRepo, 'out', 'truly-missing.png'), m.wsRepo) });
    assertMediaError(r404, 404, 'MEDIA_NOT_FOUND', { isHead: method === 'HEAD', label: `T19 允许根内合法媒体不存在 (${method})` });
  }
});

// ===========================================================================
// T20 [B20] 双平台混合双斜杠、设备前缀、ADS、逐段保留名、编码分隔符、尾斜杠与常规冒号放行
// ===========================================================================
test('T20 [B20] 混合双斜杠/设备前缀/ADS/逐段保留名/编码分隔符返 403、尾斜杠返 400、POSIX 常规冒号与双点文件名放行', async () => {
  // 1) 混合双斜杠、UNC、设备/卷前缀、ADS、逐段保留设备名变体、段内编码分隔符 -> 403 MEDIA_FORBIDDEN
  const forbiddenPaths = [
    ['POSIX 双斜杠 UNC', '//evil/share/a.png'],
    ['Windows 双反斜杠 UNC', '\\\\evil\\share\\a.png'],
    ['混合双斜杠 /\\', '/\\evil\\a.png'],
    ['混合双斜杠 \\/', '\\/evil/a.png'],
    ['设备前缀 \\\\.\\', '\\\\.\\pipe\\a.png'],
    ['设备前缀 \\\\?\\', '\\\\?\\C:\\a.png'],
    ['设备前缀 //?/', '//?/C:/a.png'],
    ['设备前缀 \\??\\', '\\??\\C:\\a.png'],
    ['设备前缀 /??/', '/??/C:/a.png'],
    ['设备前缀 \\Device\\', '\\Device\\Harddisk0\\a.png'],
    ['设备前缀 /Device/', '/Device/a.png'],
    ['显式 NTFS ADS ::$DATA', `${m.files.chartPng}::$DATA`],
    ['Windows 盘符外冒号 ADS', 'C:\\ws\\a.png:hidden'],
    ['Windows 中间段保留名 CON', 'C:\\ws\\CON\\a.png'],
    ['POSIX 中间段保留名 CON', path.join(m.wsRepo, 'CON', 'a.png')],
    ['保留名 CON.png', path.join(m.wsRepo, 'out', 'CON.png')],
    ['保留名尾空格 nul .mp4', path.join(m.wsRepo, 'out', 'nul .mp4')],
    ['保留名多空格 PRN   .wav', path.join(m.wsRepo, 'out', 'PRN   .wav')],
    ['保留名上标数字 COM¹.png', path.join(m.wsRepo, 'out', 'COM\u00b9.png')],
    ['保留名上标数字 LPT².jpg', path.join(m.wsRepo, 'out', 'LPT\u00b2.jpg')],
    ['段内编码正斜杠 %2f', `${m.wsRepo}/out/a%2fb.png`],
    ['段内编码反斜杠 %5c', `${m.wsRepo}/out/CON%5ca.png`],
  ];
  for (const [desc, badPath] of forbiddenPaths) {
    for (const method of ['GET', 'HEAD']) {
      const r = await httpReq({ method, urlPath: mediaUrl(badPath, m.wsRepo) });
      assertMediaError(r, 403, 'MEDIA_FORBIDDEN', { isHead: method === 'HEAD', label: `T20 ${desc} (${method})` });
    }
  }

  // 2) 尾斜杠与尾 /. -> 400 MEDIA_INVALID_PATH
  for (const [desc, trailPath] of [
    ['尾斜杠 /', `${m.files.chartPng}/`],
    ['尾 /.', `${m.files.chartPng}/.`],
    ['尾反斜杠 \\', `${m.files.chartPng}\\`],
    ['尾 \\.', `${m.files.chartPng}\\.`],
  ]) {
    for (const method of ['GET', 'HEAD']) {
      const r = await httpReq({ method, urlPath: mediaUrl(trailPath, m.wsRepo) });
      assertMediaError(r, 400, 'MEDIA_INVALID_PATH', { isHead: method === 'HEAD', label: `T20 ${desc} (${method})` });
    }
  }

  // 3) 正向放行：POSIX 常规含冒号文件名（shot 12:30.png）与双点文件名（..foo.png）
  if (process.platform !== 'win32') {
    const colonBytes = fs.readFileSync(m.files.colonPng);
    const rColon = await httpReq({ urlPath: mediaUrl(m.files.colonPng, m.wsRepo) });
    assert.equal(rColon.status, 200, `POSIX 常规含冒号文件名不得误拦: ${rColon.text}`);
    assertMediaOkHeaders(rColon, {
      expectedMimes: ['image/png'],
      expectedKind: 'image',
      expectedSize: colonBytes.length,
      label: 'T20 POSIX 常规冒号文件名',
    });
  }
  const dotBytes = fs.readFileSync(m.files.dotDotPng);
  const rDot = await httpReq({ urlPath: mediaUrl(m.files.dotDotPng, m.wsRepo) });
  assert.equal(rDot.status, 200, `合法双点文件名 ..foo.png 不得误拦: ${rDot.text}`);
  assertMediaOkHeaders(rDot, {
    expectedMimes: ['image/png'],
    expectedKind: 'image',
    expectedSize: dotBytes.length,
    label: 'T20 合法双点文件名 ..foo.png',
  });
});

// ===========================================================================
// T21 [B21] HTML/注释/UTF-16 BOM/空 ID3/XXE/0 字节/超大 SVG 硬拦截 + 19 类全格式正向验证
// ===========================================================================
test('T21 [B21] 伪装媒体/0字节/超大SVG返 415、非媒体返 403，全部 19 类合法媒体格式返回精确白名单 MIME 与安全头', async () => {
  // 1) 非媒体后缀 evil.html -> 403 MEDIA_UNSUPPORTED_TYPE
  for (const method of ['GET', 'HEAD']) {
    const rHtml = await httpReq({ method, urlPath: mediaUrl(m.files.disguise.evilHtml, m.wsRepo) });
    assertMediaError(rHtml, 403, 'MEDIA_UNSUPPORTED_TYPE', { isHead: method === 'HEAD', label: `T21 evil.html (${method})` });
    assert.notEqual(String(rHtml.headers['content-type'] || '').split(';')[0].trim().toLowerCase(), 'text/html');
  }

  // 2) 伪装、0 字节、XXE、超 2 MiB SVG -> 415 MEDIA_CONTENT_MISMATCH
  const mismatchCases = [
    ['HTML 改名 fake.png', m.files.disguise.fakePng],
    ['<!--free-->HTML 伪装 fake.mp4', m.files.disguise.fakeMp4],
    ['UTF-16 LE BOM 伪装 .mp3', m.files.disguise.utf16Mp3],
    ['10 字节空 ID3 头 .mp3', m.files.disguise.emptyId3Mp3],
    ['含 DOCTYPE ENTITY 的 xxe.svg', m.files.disguise.xxeSvg],
    ['0 字节 zero.png', m.files.disguise.zeroPng],
    ['超过 2 MiB 的 oversized.svg', m.files.disguise.oversizedSvg],
  ];
  for (const [desc, filePath] of mismatchCases) {
    for (const method of ['GET', 'HEAD']) {
      const r = await httpReq({ method, urlPath: mediaUrl(filePath, m.wsRepo) });
      assertMediaError(r, 415, 'MEDIA_CONTENT_MISMATCH', { isHead: method === 'HEAD', label: `T21 ${desc} (${method})` });
      const ct = String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      assert.notEqual(ct, 'text/html', `${desc}: 绝不得返回 text/html`);
      assert.notEqual(ct, 'application/octet-stream', `${desc}: 绝不得返回 application/octet-stream`);
    }
  }

  // 3) 全部 19 类合法媒体格式逐一校验状态 200、白名单 MIME、X-CGUI-Media-Kind、安全响应头与字节完整性
  for (const spec of ALL_19_MEDIA_SPECS) {
    const f = m.files.all19Files[spec.ext];
    const bytes = fs.readFileSync(f);
    const r = await httpReq({ urlPath: mediaUrl(f, m.wsRepo) });
    assert.equal(r.status, 200, `T21 合法格式 ${spec.ext} 应返回 200，实际 ${r.status}: ${r.text.slice(0, 180)}`);
    assertMediaOkHeaders(r, {
      expectedMimes: spec.mimes,
      expectedKind: spec.kind,
      expectedSize: bytes.length,
      isSvg: spec.ext === '.svg',
      label: `T21 合法格式 ${spec.ext}`,
    });
    assert.ok(r.body.equals(bytes), `T21 合法格式 ${spec.ext} 响应体字节须与磁盘文件完全一致`);
  }
});

// ===========================================================================
// T22 [B22] Range 206、多区间/弱 ETag 回退、416、HEAD Content-Length 与并发 429 Retry-After
// ===========================================================================
test('T22 [B22] Range 206、If-Range 强/弱 ETag 与日期校验、多区间回退 200、416、HEAD 精确长度与并发 429 Retry-After', async () => {
  const mp4Path = m.files.demoMp4;
  const mp4Bytes = fs.readFileSync(mp4Path);
  const mp4Total = mp4Bytes.length;
  const mp4Url = mediaUrl(mp4Path, m.wsRepo);

  // 1) HEAD 200 精确 Content-Length + 全套安全响应头 + 空响应体
  const headFull = await httpReq({ method: 'HEAD', urlPath: mp4Url });
  assert.equal(headFull.status, 200);
  assertMediaOkHeaders(headFull, {
    expectedMimes: ['video/mp4'],
    expectedKind: 'video',
    expectedSize: mp4Total,
    isHead: true,
    label: 'T22 HEAD demo.mp4',
  });
  const etag = String(headFull.headers['etag']);
  const lastMod = String(headFull.headers['last-modified']);

  // 2) 单区间 Range: bytes=0-1023 -> 206 + Content-Range + 精确切片（MP4 与 MP3 均测）
  const mp4End = Math.min(1023, mp4Total - 1);
  const r206 = await httpReq({ urlPath: mp4Url, headers: { Range: `bytes=0-${mp4End}` } });
  assert.equal(r206.status, 206, r206.text);
  assert.equal(r206.headers['content-range'], `bytes 0-${mp4End}/${mp4Total}`);
  assertMediaOkHeaders(r206, {
    expectedMimes: ['video/mp4'],
    expectedKind: 'video',
    expectedSize: mp4End + 1,
    label: 'T22 GET 206 demo.mp4',
  });
  assert.ok(r206.body.equals(mp4Bytes.subarray(0, mp4End + 1)), 'MP4 206 切片字节须精确一致');

  const head206 = await httpReq({ method: 'HEAD', urlPath: mp4Url, headers: { Range: `bytes=0-${mp4End}` } });
  assert.equal(head206.status, 206);
  assert.equal(head206.headers['content-range'], `bytes 0-${mp4End}/${mp4Total}`);
  assertMediaOkHeaders(head206, {
    expectedMimes: ['video/mp4'],
    expectedKind: 'video',
    expectedSize: mp4End + 1,
    isHead: true,
    label: 'T22 HEAD 206 demo.mp4',
  });

  const mp3Bytes = fs.readFileSync(m.files.voiceMp3);
  const mp3End = Math.min(1023, mp3Bytes.length - 1);
  const rMp3 = await httpReq({ urlPath: mediaUrl(m.files.voiceMp3, m.wsRepo), headers: { Range: `bytes=0-${mp3End}` } });
  assert.equal(rMp3.status, 206);
  assert.equal(rMp3.headers['content-range'], `bytes 0-${mp3End}/${mp3Bytes.length}`);
  assert.ok(rMp3.body.equals(mp3Bytes.subarray(0, mp3End + 1)), 'MP3 206 切片字节须精确一致');

  // 3) If-Range：强 ETag 与精确 Last-Modified -> 206；弱 ETag 与不匹配日期 -> 回退 200 全量
  const irStrong = await httpReq({ urlPath: mp4Url, headers: { Range: 'bytes=0-63', 'If-Range': etag } });
  assert.equal(irStrong.status, 206, '匹配强 ETag 的 If-Range 应返 206');

  const irWeak = await httpReq({ urlPath: mp4Url, headers: { Range: 'bytes=0-63', 'If-Range': `W/${etag}` } });
  assert.equal(irWeak.status, 200, '弱 ETag 的 If-Range 必须回退 200 全量');
  assert.ok(irWeak.body.equals(mp4Bytes));

  const irDateOk = await httpReq({ urlPath: mp4Url, headers: { Range: 'bytes=0-63', 'If-Range': lastMod } });
  assert.equal(irDateOk.status, 206, '匹配 Last-Modified 的 If-Range 应返 206');

  const irDateOld = await httpReq({ urlPath: mp4Url, headers: { Range: 'bytes=0-63', 'If-Range': 'Mon, 01 Jan 2020 00:00:00 GMT' } });
  assert.equal(irDateOld.status, 200, '不匹配日期的 If-Range 必须回退 200 全量');
  assert.ok(irDateOld.body.equals(mp4Bytes));

  // 4) 多区间与畸形 Range -> 回退 200 全量
  for (const [desc, rangeVal] of [
    ['多区间', 'bytes=0-10,20-30'],
    ['非 bytes 单位', 'items=0-10'],
    ['畸形语法', 'bytes=abc-def'],
  ]) {
    const rFallback = await httpReq({ urlPath: mp4Url, headers: { Range: rangeVal } });
    assert.equal(rFallback.status, 200, `T22 ${desc} 须回退 200 全量`);
    assert.ok(rFallback.body.equals(mp4Bytes));
  }

  // 5) 越界 Range -> 416 MEDIA_RANGE_NOT_SATISFIABLE + Content-Range: bytes */<total>
  const r416 = await httpReq({ urlPath: mp4Url, headers: { Range: `bytes=${mp4Total + 100}-${mp4Total + 200}` } });
  assertMediaError(r416, 416, 'MEDIA_RANGE_NOT_SATISFIABLE', { label: 'T22 越界 Range 416' });
  assert.equal(r416.headers['content-range'], `bytes */${mp4Total}`);

  // 6) 并发读流超限 -> 429 MEDIA_READ_BUSY + Retry-After，且 HEAD 免占槽位，释放后恢复 200
  const bigUrl = mediaUrl(m.files.bigWav, m.wsRepo);
  const holders = [];
  let busyRes = null;
  try {
    // 逐步建立全量慢连接直至触发并发上限（不硬编码内部阈值数字，探测上限 16）
    for (let i = 0; i < 16; i += 1) {
      const h = await holdSlowConnection({ urlPath: bigUrl, expectedStatuses: [200] });
      if (h.rejected && h.status === 429) {
        busyRes = await httpReq({ urlPath: bigUrl });
        break;
      }
      holders.push(h);
    }
    if (!busyRes) {
      busyRes = await httpReq({ urlPath: bigUrl });
    }
    assertMediaError(busyRes, 429, 'MEDIA_READ_BUSY', { label: 'T22 并发读流超限 429' });
    const retryAfter = Number(busyRes.headers['retry-after']);
    assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1, `429 须附带正数 Retry-After 头，实际=${busyRes.headers['retry-after']}`);

    // 读流槽位占满时 HEAD 仍须短路返回 200 且不占并发槽位
    const headWhileBusy = await httpReq({ method: 'HEAD', urlPath: bigUrl });
    assert.equal(headWhileBusy.status, 200, '读流并发满载时 HEAD 仍须返回 200');
    assert.equal(headWhileBusy.body.length, 0);
  } finally {
    await Promise.all(holders.map((h) => h.close()));
  }

  await new Promise((r) => setTimeout(r, 150));
  const afterRelease = await httpReq({ urlPath: mp4Url });
  assert.equal(afterRelease.status, 200, '断开占槽连接后应立即恢复正常 200');
});

// ===========================================================================
// T23 [B23] 跨站/隔离预览源阻断、未认证 401 与非本机敏感目录最先 403 LOCAL_ONLY
// ===========================================================================
test('T23 [B23] 跨站与隔离预览源一律 403，未认证远端返 401，已认证远端请求敏感目录最先返 403 LOCAL_ONLY', async () => {
  const validEp = mediaUrl(m.files.chartPng, m.wsRepo);

  // 1) 跨站与隔离预览源阻断（本机同端口）
  const crossChecks = [
    ['非法 Host', { Host: 'evil.example' }],
    ['异源 Origin', { Origin: 'https://evil.example' }],
    ['隔离预览源 Origin: null', { Origin: 'null' }],
    ['无 Origin 但跨站 Sec-Fetch-Site: cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
  ];
  for (const [desc, hdrs] of crossChecks) {
    for (const method of ['GET', 'HEAD']) {
      const r = await httpReq({ method, urlPath: validEp, headers: hdrs });
      assert.equal(r.status, 403, `T23 ${desc} (${method}) 必须返 403，实际 ${r.status}`);
    }
  }

  // 2) 开启静态隧道口令认证验证远端未认证 401 与已认证远端敏感目录最先 403 LOCAL_ONLY
  const netCfgPath = path.join(m.sensitiveDirs.guiDir, 'network.json');
  const prevNetCfg = fs.existsSync(netCfgPath) ? fs.readFileSync(netCfgPath, 'utf8') : null;
  const tunnelHost = 'tunnel.r343.local';
  const tunnelPwd = 'R343!MediaSec#2026';

  const setPw = await httpReq({ method: 'POST', urlPath: '/api/network/password', body: { password: tunnelPwd } });
  assert.equal(setPw.status, 200, `前置设置测试口令失败: ${setPw.text}`);
  const curNet = fs.existsSync(netCfgPath) ? JSON.parse(fs.readFileSync(netCfgPath, 'utf8')) : { host: '127.0.0.1' };
  fs.writeFileSync(netCfgPath, JSON.stringify({ ...curNet, tunnelHostname: tunnelHost }, null, 2) + '\n', 'utf8');

  try {
    const baseTunnelHeaders = {
      Host: tunnelHost,
      'CF-Ray': 'r343-ray-sec-001',
      'CF-Connecting-IP': '203.0.113.43',
      'CF-Visitor': '{"scheme":"https"}',
    };

    // 未认证远端请求 -> 401
    for (const method of ['GET', 'HEAD']) {
      const unauth = await httpReq({ method, urlPath: validEp, headers: baseTunnelHeaders });
      assert.equal(unauth.status, 401, `T23 未认证远端 (${method}) 须返 401，实际 ${unauth.status}`);
    }

    // 登录获取远端会话 Cookie
    const loginRes = await httpReq({
      method: 'POST',
      urlPath: '/api/login',
      headers: { ...baseTunnelHeaders, Origin: `https://${tunnelHost}` },
      body: { password: tunnelPwd },
    });
    assert.equal(loginRes.status, 200, `远端隧道登录应返 200，实际 ${loginRes.status}: ${loginRes.text}`);
    const setCookies = loginRes.headers['set-cookie'] || [];
    const cookieArr = Array.isArray(setCookies) ? setCookies : [setCookies];
    const cookiePair = cookieArr.map((c) => String(c).split(';')[0]).filter(Boolean).join('; ');
    assert.ok(cookiePair.length > 0, '远端登录须下发会话 Cookie');

    const authedHeaders = { ...baseTunnelHeaders, Cookie: cookiePair };

    // 已认证远端访问工作区普通媒体 -> 200（验证仅拦截敏感目录，不误伤正常会话媒体）
    const okRemote = await httpReq({ urlPath: validEp, headers: authedHeaders });
    assert.equal(okRemote.status, 200, `已认证远端访问普通工作区媒体应返 200，实际 ${okRemote.status}: ${okRemote.text}`);

    // 已认证远端访问落入本机敏感配置/密钥目录子树的媒体（存在、不存在及传入敏感 within）-> 最先返 403 LOCAL_ONLY
    const remoteSensitiveTargets = [
      ['~/.claude-gui 存在媒体', mediaUrl(m.files.guiSecretPng)],
      ['~/.ssh 存在媒体', mediaUrl(m.files.sshSecretPng)],
      ['~/.aws 存在媒体', mediaUrl(m.files.awsSecretPng)],
      ['~/.gnupg 存在媒体', mediaUrl(m.files.gnupgSecretPng)],
      ['~/.ssh 不存在媒体（先于 404）', mediaUrl(path.join(m.sensitiveDirs.sshDir, 'missing.png'))],
      ['传入敏感目录 within=~/.claude-gui', mediaUrl(m.files.chartPng, m.sensitiveDirs.guiDir)],
      ['传入敏感目录 within=~/.ssh', mediaUrl(m.files.chartPng, m.sensitiveDirs.sshDir)],
    ];
    for (const [desc, ep] of remoteSensitiveTargets) {
      for (const method of ['GET', 'HEAD']) {
        const r = await httpReq({ method, urlPath: ep, headers: authedHeaders });
        assertMediaError(r, 403, 'LOCAL_ONLY', { isHead: method === 'HEAD', label: `T23 非本机敏感目录:${desc} (${method})` });
      }
    }
  } finally {
    await httpReq({ method: 'POST', urlPath: '/api/network/password', body: { clear: true } }).catch(() => {});
    if (prevNetCfg === null) {
      try { fs.unlinkSync(netCfgPath); } catch { /* ignore */ }
    } else {
      fs.writeFileSync(netCfgPath, prevNetCfg, 'utf8');
    }
  }
});
