// r330-office-media-local-preview 后端 HTTP API 纯黑盒验收套件（18 条：A01–A18）
// 严格依据 .devflow/r330-office-media-local-preview-接口.md（R2 修订版）编写。
// 仅通过公开 HTTP 接口与隔离临时磁盘夹具交互，不导入内部模块，不 mock 内部层。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  buildDocx,
  buildXlsx,
  buildZip,
  makeBmp,
  makeFullDocx,
  makeFullXlsx,
  makeGif,
  makeJpeg,
  makeLargeGridXlsx,
  makeLargeWav,
  makeMp4,
  makeOle2Compound,
  makePdf,
  makePng,
  makeVideoWebm,
  makeWav,
  makeWebp,
  populateWorkspaceSamples,
  seedDemoSession,
  writeFileEnsure,
} from './fixtures.mjs';

const args = process.argv.slice(2);
const LIST_ONLY = args.includes('--list');
const filterIdx = args.findIndex((a) => a === '--filter' || a === '-g');
const FILTER_RE = filterIdx >= 0 && args[filterIdx + 1] ? new RegExp(args[filterIdx + 1], 'i') : null;

const API_BASE = process.env.R330_BASE_URL || '';
const HOME_DIR = process.env.R330_HOME || '';
const WS_DIR = process.env.R330_WS_DIR || '';
const RUN_DIR = process.env.R330_RUN_DIR || '';
const OS_USER = (() => {
  try { return os.userInfo().username || ''; } catch { return ''; }
})();

const parsedBase = API_BASE ? new URL(API_BASE) : null;
const HOST = parsedBase ? parsedBase.hostname : '127.0.0.1';
const PORT = parsedBase ? Number(parsedBase.port) : 6711;

// ---------------------------------------------------------------------------
// 公共 HTTP 与黑盒断言工具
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
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: buf, text, json });
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout (${timeoutMs}ms): ${method} ${urlPath}`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function assertOkJson(res, label) {
  assert.equal(res.status, 200, `${label}: 期望 HTTP 200，实际 ${res.status} (${res.text.slice(0, 180)})`);
  assert.ok(
    res.json && typeof res.json === 'object',
    `${label}: 期望返回 JSON 响应，实际 Content-Type=${res.headers['content-type']} (${res.text.slice(0, 140)})`,
  );
  assert.equal(res.json.ok, true, `${label}: ok 应为 true`);
  return res.json;
}

function qPath(endpoint, p, extra = '') {
  return `${endpoint}?path=${encodeURIComponent(p)}${extra}`;
}

function assertNoPathLeak(text, label) {
  const needles = [HOME_DIR, WS_DIR, RUN_DIR, '/private/var/tmp/cgui-r330-', '/server/routes/', 'node:internal', '    at '].filter(Boolean);
  if (OS_USER.length >= 3) needles.push(`/Users/${OS_USER}`, `\\Users\\${OS_USER}`);
  for (const s of needles) {
    assert.equal(text.includes(s), false, `${label}: 失败响应泄露敏感路径或堆栈 (${s}) => ${text.slice(0, 300)}`);
  }
}

function assertOfficeError(res, expectedStatus, expectedCode, label) {
  assert.equal(res.status, expectedStatus, `${label}: 期望 HTTP ${expectedStatus}，实际 ${res.status} (${res.text.slice(0, 260)})`);
  assert.ok(res.json && typeof res.json === 'object', `${label}: 失败响应必须为 JSON (${res.text.slice(0, 200)})`);
  assert.equal(res.json.ok, false, `${label}: ok 应为 false`);
  assert.equal(res.json.code, expectedCode, `${label}: 期望 code=${expectedCode}，实际 ${res.json.code} (${res.text.slice(0, 200)})`);
  assert.equal(typeof res.json.error, 'string', `${label}: error 须为非空字符串`);
  assert.ok(res.json.error.trim().length > 0, `${label}: error 不得为空`);
  assertNoPathLeak(res.text, label);
}

function assertNoStoreHeaders(headers, label) {
  const cc = String(headers['cache-control'] || '').toLowerCase();
  assert.ok(
    cc.includes('no-store') && cc.includes('no-cache') && cc.includes('must-revalidate'),
    `${label}: Cache-Control 应包含 no-store, no-cache, must-revalidate，实际=${headers['cache-control']}`,
  );
  assert.equal(String(headers['pragma'] || '').toLowerCase(), 'no-cache', `${label}: Pragma 应为 no-cache`);
}

function assertSandboxHeaders(headers, label) {
  assert.equal(String(headers['x-content-type-options'] || '').toLowerCase(), 'nosniff', `${label}: X-Content-Type-Options 应为 nosniff`);
  assert.equal(String(headers['content-security-policy'] || '').toLowerCase(), 'sandbox', `${label}: Content-Security-Policy 应为 sandbox`);
}

/** 建立原始 TCP 连接并发送 GET 请求，在收到首个响应头确认已开始传输后暂停读取，以背压方式占住服务端并发槽位。 */
function holdSlowConnection({ urlPath, headers = {}, expectedStatuses = [200, 206], timeoutMs = 8000 }) {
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
        const m = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
        const status = m ? Number(m[1]) : 0;
        sock.pause();
        clearTimeout(timer);
        settled = true;
        if (!expectedStatuses.includes(status)) {
          sock.destroy();
          reject(new Error(`holdSlowConnection 收到非预期状态 ${status} (${statusLine}) for ${urlPath}`));
          return;
        }
        resolve({
          status,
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

function startLocalProbeServer() {
  const hits = [];
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      hits.push({ method: req.method, url: req.url, headers: req.headers });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('PROBE_HIT');
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({
        port: addr.port,
        baseURL: `http://127.0.0.1:${addr.port}`,
        hits,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

/** 构造带伪随机不可压缩片段的填充字符串，确保 deflate 压缩比远低于 100:1（不误触 ZIP 炸弹）。 */
function makeLowRatioSafeNoise(len) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const randBytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += alphabet[randBytes[i] % alphabet.length];
  }
  return out;
}

// ---------------------------------------------------------------------------
// 注册全部 18 条黑盒 API 用例
// ---------------------------------------------------------------------------
const cases = [];
function defCase(id, category, title, fn) {
  cases.push({ id, category, title, fullName: `${id} [${category}] ${title}`, fn });
}

let sharedSamples = null;
let sharedSession = null;
let apiScratchDir = null;

function ensureFixturesReady() {
  if (sharedSamples) return;
  assert.ok(API_BASE && HOME_DIR && WS_DIR, '缺少 R330_BASE_URL / R330_HOME / R330_WS_DIR，请通过 run.sh 运行');
  sharedSamples = populateWorkspaceSamples(WS_DIR);
  sharedSession = seedDemoSession({ homeDir: HOME_DIR, wsPath: WS_DIR });
  apiScratchDir = path.join(WS_DIR, 'api-cases');
  fs.mkdirSync(apiScratchDir, { recursive: true });
}

// ===========================================================================
// 视角五：既有接口回归守卫（A01–A02，修前必须 100% 绿灯）
// ===========================================================================
defCase('A01', '回归守卫', '既有 /api/files/read 文本 JSON、PNG 与 PDF 原始读取及既有错误契约不变', async () => {
  const mdRes = await httpReq({ urlPath: qPath('/api/files/read', sharedSamples.readme) });
  assert.equal(mdRes.status, 200, mdRes.text);
  assert.ok(String(mdRes.headers['content-type'] || '').includes('application/json'));
  assert.equal(mdRes.json?.binary, false);
  assert.equal(mdRes.json?.truncated, false);
  assert.ok(String(mdRes.json?.content || '').includes('OK_README'));

  const pngBytes = fs.readFileSync(sharedSamples.samplePng);
  const pngRes = await httpReq({ urlPath: qPath('/api/files/read', sharedSamples.samplePng, '&raw=1') });
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers['content-type'], 'image/png');
  assertSandboxHeaders(pngRes.headers, 'A01 PNG');
  assert.ok(pngRes.body.equals(pngBytes), 'PNG 字节必须完全一致');

  const pdfBytes = fs.readFileSync(sharedSamples.samplePdf);
  const pdfRes = await httpReq({ urlPath: qPath('/api/files/read', sharedSamples.samplePdf, '&raw=1') });
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers['content-type'], 'application/pdf');
  assert.equal(String(pdfRes.headers['x-content-type-options'] || '').toLowerCase(), 'nosniff');
  assert.equal(pdfRes.headers['content-security-policy'], undefined, '既有 PDF 原始读取不得带 CSP sandbox');
  assert.ok(pdfRes.body.equals(pdfBytes), 'PDF 字节必须完全一致');

  // 既有错误契约守卫
  const netJson = writeFileEnsure(path.join(HOME_DIR, '.claude-gui', 'network.json'), '{"tunnelHostname":""}\n');
  const forbidRes = await httpReq({ urlPath: qPath('/api/files/read', netJson, '&raw=1') });
  assert.equal(forbidRes.status, 403);
  assert.equal(forbidRes.json?.code, 'FILE_READ_FORBIDDEN');

  const notFoundRes = await httpReq({ urlPath: qPath('/api/files/read', path.join(WS_DIR, 'no-such-file.txt'), '&raw=1') });
  assert.equal(notFoundRes.status, 404);
  assert.equal(notFoundRes.json?.code, 'FILE_READ_NOT_FOUND');

  const dirRes = await httpReq({ urlPath: qPath('/api/files/read', WS_DIR, '&raw=1') });
  assert.equal(dirRes.status, 400);
  assert.equal(dirRes.json?.code, 'FILE_READ_INVALID_PATH');
});

defCase('A02', '回归守卫', '既有 Artifacts 列表接口仅收录会话核心文本制品，不自动混入工作区临时二进制文件', async () => {
  const res = await httpReq({
    urlPath: `/api/sessions/${sharedSession.sid}/artifacts?projectHash=${encodeURIComponent(sharedSession.hash)}`,
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json?.ok, true);
  const titles = (res.json?.artifacts || []).map((a) => a.title);
  assert.ok(titles.includes('guide.md'), `应包含会话写入的 guide.md，实际=${JSON.stringify(titles)}`);
  for (const binName of ['report.docx', 'workbook.xlsx', 'clip.mp4', 'tone.wav', 'audio-only.webm']) {
    assert.equal(titles.includes(binName), false, `不得将工作区临时二进制文件 ${binName} 自动混入会话制品列表`);
  }
});

// ===========================================================================
// 视角一：正常主路径（A03–A07）
// ===========================================================================
defCase('A03', '正常主路径', '.docx 离线解析完整结构：元数据/标题/列表/行内样式/合并表/分页符/图片与安全头', async () => {
  const res = await httpReq({ urlPath: qPath('/api/files/office/docx', sharedSamples.reportDocx) });
  const d = assertOkJson(res, 'A03 docx');
  assertNoStoreHeaders(res.headers, 'A03 docx');
  assert.equal(d.format, 'docx');
  assert.deepEqual(d.docProps, {
    title: 'R330 离线演示文档',
    author: 'QA 验收作者',
    modified: '2026-12-28T09:00:00Z',
  });

  assert.ok(Array.isArray(d.blocks) && d.blocks.length >= 10, '应解析出完整块序列');
  assert.ok(Array.isArray(d.warnings), 'warnings 必须为数组');

  const h1 = d.blocks.find((b) => b.type === 'heading' && b.level === 1);
  assert.ok(h1, '应解析出 H1 标题');
  assert.equal(h1.align, 'center');
  assert.ok(h1.runs.some((r) => r.text.includes('R330 主标题演示') && r.bold === true));

  const h2 = d.blocks.find((b) => b.type === 'heading' && b.level === 2);
  assert.ok(h2 && h2.runs.some((r) => r.text.includes('第二级章节')));

  // 行内复合样式 + 换行符 + 6位无#色值 + 代码样式
  const styledPara = d.blocks.find((b) => b.type === 'paragraph' && b.runs?.some((r) => r.text.includes('复合样式文字')));
  assert.ok(styledPara, '应包含行内复合样式段落');
  assert.equal(styledPara.align, 'right');
  const styledRun = styledPara.runs.find((r) => r.text.includes('复合样式文字'));
  assert.equal(styledRun.bold, true);
  assert.equal(styledRun.italic, true);
  assert.equal(styledRun.underline, true);
  assert.equal(styledRun.strike, true);
  assert.equal(styledRun.color, '1A2B3C');
  assert.ok(styledPara.runs.some((r) => r.isLineBreak === true), '应保留换行 run');

  // 列表项
  const bullet = d.blocks.find((b) => b.type === 'paragraph' && b.list?.kind === 'bullet');
  const number = d.blocks.find((b) => b.type === 'paragraph' && b.list?.kind === 'number');
  assert.ok(bullet && bullet.align === 'justify', '无序列表与 justify 对齐应正确识别');
  assert.ok(number && number.list.level === 0, '有序列表应正确识别');

  // 安全与危险超链接
  const linkPara = d.blocks.find((b) => b.type === 'paragraph' && b.runs?.some((r) => r.text.includes('安全外部链接')));
  assert.ok(linkPara, '应包含超链接段落');
  const safeRun = linkPara.runs.find((r) => r.text.includes('安全外部链接'));
  assert.equal(safeRun.href, 'https://example.com/r330-safe');
  for (const label of ['危险JS链接', '危险File链接', '危险Data链接', '禁用Mailto链接']) {
    const badRun = linkPara.runs.find((r) => r.text.includes(label));
    assert.ok(badRun, `应保留被拦链接文本: ${label}`);
    assert.equal(badRun.href, undefined, `${label} 不得输出 href`);
    assert.equal(badRun.linkBlocked, true, `${label} 必须标记 linkBlocked: true`);
  }

  // 合并表格
  const tbl = d.blocks.find((b) => b.type === 'table');
  assert.ok(tbl && tbl.truncated === false, '应解析出非截断表格');
  assert.equal(tbl.rows.length, 3);
  const firstCell = tbl.rows[0].cells[0];
  assert.equal(firstCell.colSpan, 2);
  assert.equal(firstCell.header, true);
  assert.equal(firstCell.align, 'center');
  assert.equal(tbl.rows[1].cells[0].rowSpan, 2);

  // 安全内嵌图、外部拦截占位、SVG 不支持占位与分页符
  const imgBlock = d.blocks.find((b) => b.type === 'image');
  assert.ok(imgBlock, '应解析出安全内嵌位图块');
  assert.equal(imgBlock.entry, 'word/media/image1.png');
  assert.equal(imgBlock.contentType, 'image/png');
  assert.equal(imgBlock.alt, '演示内嵌PNG');
  assert.ok(String(imgBlock.assetUrl || '').startsWith('/api/files/office/asset?'));

  const extPh = d.blocks.find((b) => b.type === 'imagePlaceholder' && b.reason === 'external-blocked');
  const svgPh = d.blocks.find((b) => b.type === 'imagePlaceholder' && b.reason === 'unsupported-format');
  assert.ok(extPh && typeof extPh.label === 'string' && extPh.label.length > 0, '外链图片应转为 external-blocked 占位');
  assert.ok(svgPh && typeof svgPh.label === 'string' && svgPh.label.length > 0, 'SVG 内嵌图应转为 unsupported-format 占位');
  assert.equal(res.text.includes('r330-ext-never-fetch.png'), false, '响应 JSON 不得泄露外部图片 URL');
  assert.ok(d.blocks.some((b) => b.type === 'pageBreak'), '应包含 pageBreak 块');

  // stats 精确口径校验
  assert.equal(d.stats.imageCount, 1);
  assert.equal(d.stats.placeholderCount, 2);
  assert.equal(d.stats.tableCount, 1);
  assert.equal(d.stats.blockedExternalCount, 5, '1 外部图片 + 4 危险超链接 = 5');
  assert.equal(d.stats.truncated, false);
  assert.ok(d.stats.paragraphCount >= 8);
});

defCase('A04', '正常主路径', '/api/files/office/asset 读取 5 种安全位图及大写扩展名并返回精确字节与安全头', async () => {
  for (const [entry, expected] of Object.entries(sharedSamples.reportDocxAssets)) {
    const urlPath = `/api/files/office/asset?path=${encodeURIComponent(sharedSamples.reportDocx)}&entry=${encodeURIComponent(entry)}`;
    const res = await httpReq({ urlPath });
    assert.equal(res.status, 200, `${entry} 读取失败: ${res.status} ${res.text.slice(0, 120)}`);
    assert.equal(res.headers['content-type'], expected.contentType, `${entry} Content-Type`);
    assert.equal(Number(res.headers['content-length']), expected.bytes.length, `${entry} Content-Length`);
    assertNoStoreHeaders(res.headers, `A04 ${entry}`);
    assertSandboxHeaders(res.headers, `A04 ${entry}`);
    assert.ok(res.body.equals(expected.bytes), `${entry} 返回字节须与包内原图完全一致`);
  }
});

defCase('A05', '正常主路径', '.xlsx 多 Sheet 状态、7 类单元格、日期基准（1900/1904/闰年60）、注音过滤、公式只读与超链接', async () => {
  const res = await httpReq({ urlPath: qPath('/api/files/office/xlsx', sharedSamples.workbookXlsx) });
  const d = assertOkJson(res, 'A05 xlsx');
  assertNoStoreHeaders(res.headers, 'A05 xlsx');
  assert.equal(d.format, 'xlsx');
  assert.deepEqual(d.sheets, [
    { index: 0, name: '汇总', state: 'visible' },
    { index: 1, name: '隐藏表', state: 'hidden' },
    { index: 2, name: '极隐表', state: 'veryHidden' },
    { index: 3, name: '趋势图表', state: 'visible' },
  ]);

  const sh = d.activeSheet;
  assert.equal(sh.index, 0);
  assert.equal(sh.name, '汇总');
  assert.equal(sh.totalRows, 4);
  assert.equal(sh.totalCols, 8);
  assert.equal(sh.rows.length, 4);
  for (const row of sh.rows) {
    assert.equal(row.length, 8, '每行数组长度须与列索引严格对齐');
  }

  // Row 0: A1 居中文本、D1 东亚注音不混入
  assert.equal(sh.rows[0][0].v, '研发部门');
  assert.equal(sh.rows[0][0].t, 's');
  assert.equal(sh.rows[0][0].align, 'center');
  assert.equal(sh.rows[0][3].v, '东京', '东亚注音 <rPh> 不得混入单元格显示值');
  assert.equal(sh.rows[0][3].v.includes('トウキョウ'), false);

  // Row 1: 安全超链、千分位、百分比、UTC日期、1900闰年序列号60、ISO日期、布尔TRUE、错误#DIV/0!
  assert.equal(sh.rows[1][0].v, '安全超链格');
  assert.equal(sh.rows[1][0].href, 'https://example.com/xlsx-safe');
  assert.equal(sh.rows[1][1].t, 'n');
  assert.equal(sh.rows[1][1].v, '1,234.50');
  assert.equal(sh.rows[1][1].raw, 1234.5);
  assert.equal(sh.rows[1][1].align, 'right');
  assert.equal(sh.rows[1][2].t, 'n');
  assert.equal(sh.rows[1][2].v, '12.5%');
  assert.equal(sh.rows[1][2].raw, 0.125);
  assert.equal(sh.rows[1][3].t, 'd');
  assert.equal(sh.rows[1][3].v, '2026-12-28');
  assert.equal(sh.rows[1][4].t, 'd');
  assert.equal(sh.rows[1][4].v, '1900-02-29', '须兼容 1900 闰年序列号 60');
  assert.equal(sh.rows[1][5].t, 'd');
  assert.equal(sh.rows[1][5].v, '2026-12-28');
  assert.equal(sh.rows[1][6].t, 'b');
  assert.equal(sh.rows[1][6].v, 'TRUE');
  assert.equal(sh.rows[1][6].raw, true);
  assert.equal(sh.rows[1][7].t, 'e');
  assert.equal(sh.rows[1][7].v, '#DIV/0!');

  // Row 2: 空行保留 empty
  assert.ok(sh.rows[2].every((c) => c.t === 'empty' && c.v === ''), '空行须全部保留为 empty 单元');

  // Row 3: 危险超链丢弃、带缓存公式、无缓存公式、布尔FALSE、内联文本
  assert.equal(sh.rows[3][0].v, '危险超链格');
  assert.equal(sh.rows[3][0].href, undefined, 'javascript: 单元格超链接必须丢弃');
  assert.equal(sh.rows[3][1].t, 'n', '带缓存结果数值公式应按结果类型输出');
  assert.equal(sh.rows[3][1].raw, 1234.5);
  assert.equal(sh.rows[3][1].formula, 'SUM(B2:B3)');
  assert.equal(sh.rows[3][2].t, 'f', '无缓存公式必须返回 t=f 且不执行');
  assert.equal(sh.rows[3][2].formula, 'SUM(A2:A5)');
  assert.equal(sh.rows[3][3].t, 'b');
  assert.equal(sh.rows[3][3].v, 'FALSE');
  assert.equal(sh.rows[3][3].raw, false);
  assert.equal(sh.rows[3][6].t, 's');
  assert.equal(sh.rows[3][6].v, '内联文本值');

  // 切换到隐藏表 sheet=1
  const sh2Res = await httpReq({ urlPath: qPath('/api/files/office/xlsx', sharedSamples.workbookXlsx, '&sheet=1') });
  assert.equal(sh2Res.status, 200, sh2Res.text);
  assert.equal(sh2Res.json.activeSheet.name, '隐藏表');
  assert.equal(sh2Res.json.activeSheet.rows[0][0].v, '隐藏表首行数据');

  // 1904 日期基准工作簿：44922 -> 2026-12-28
  const xlsx1904Path = writeFileEnsure(
    path.join(apiScratchDir, 'date1904.xlsx'),
    buildXlsx({
      date1904: true,
      sheets: [{
        name: '1904基准',
        sheetXml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="3"><v>44922</v></c></row></sheetData></worksheet>`,
      }],
    }),
  );
  const res1904 = await httpReq({ urlPath: qPath('/api/files/office/xlsx', xlsx1904Path) });
  assert.equal(res1904.status, 200, res1904.text);
  assert.equal(res1904.json.activeSheet.rows[0][0].t, 'd');
  assert.equal(res1904.json.activeSheet.rows[0][0].v, '2026-12-28', 'date1904=1 序列号 44922 应为 2026-12-28');
});

defCase('A06', '正常主路径', '.xlsx 行列分页、跨页合并单元格相对坐标裁剪与图表工作表降级', async () => {
  // 跨行合并 A199:B203（0-based 行 198..202，列 0..1），请求 rowOffset=200&rowLimit=50
  const pageRowRes = await httpReq({
    urlPath: qPath('/api/files/office/xlsx', sharedSamples.largeGridXlsx, '&rowOffset=200&rowLimit=50&colOffset=0&colLimit=20'),
  });
  const s1 = assertOkJson(pageRowRes, 'A06 rowPage').activeSheet;
  assert.equal(s1.rowOffset, 200);
  assert.equal(s1.pageSize, 50);
  assert.equal(s1.hasMoreRows, true);
  assert.equal(s1.hasMoreCols, true);
  assert.equal(s1.rows.length, 50);
  assert.equal(s1.rows[0][0].v, 'R201C1');
  const rowMerge = s1.merges.find((m) => m.r === 0 && m.c === 0);
  assert.ok(rowMerge, `跨页行合并应在当前窗口 (0,0) 锚定，实际=${JSON.stringify(s1.merges)}`);
  assert.equal(rowMerge.rowSpan, 3, '行 200..202 在本页剩余 3 行');
  assert.equal(rowMerge.colSpan, 2);
  assert.equal(rowMerge.clippedFromPrevRow, true);
  assert.equal(rowMerge.clippedFromPrevCol, false);

  // 跨列合并 AW1:AZ2（0-based 行 0..1，列 48..51），请求 colOffset=50&colLimit=20
  const pageColRes = await httpReq({
    urlPath: qPath('/api/files/office/xlsx', sharedSamples.largeGridXlsx, '&rowOffset=0&rowLimit=10&colOffset=50&colLimit=20'),
  });
  assert.equal(pageColRes.status, 200, pageColRes.text);
  const s2 = pageColRes.json.activeSheet;
  assert.equal(s2.colOffset, 50);
  assert.equal(s2.colPageSize, 20);
  assert.equal(s2.rows[0][0].v, 'R1C51');
  const colMerge = s2.merges.find((m) => m.r === 0 && m.c === 0);
  assert.ok(colMerge, `跨页列合并应在当前窗口 (0,0) 锚定，实际=${JSON.stringify(s2.merges)}`);
  assert.equal(colMerge.rowSpan, 2);
  assert.equal(colMerge.colSpan, 2, '列 50..51 在本页剩余 2 列');
  assert.equal(colMerge.clippedFromPrevRow, false);
  assert.equal(colMerge.clippedFromPrevCol, true);

  // 图表工作表（sheet=3）返回 200 + 空表 + UNSUPPORTED_SHEET_TYPE warning
  const chartRes = await httpReq({ urlPath: qPath('/api/files/office/xlsx', sharedSamples.workbookXlsx, '&sheet=3') });
  assert.equal(chartRes.status, 200, chartRes.text);
  assert.equal(chartRes.json.activeSheet.rows.length, 0);
  assert.ok(
    (chartRes.json.warnings || []).some((w) => w.code === 'UNSUPPORTED_SHEET_TYPE'),
    `图表工作表应返回 UNSUPPORTED_SHEET_TYPE 告警，实际=${JSON.stringify(chartRes.json.warnings)}`,
  );
});

defCase('A07', '正常主路径', '音视频与办公格式 MIME 映射、强 ETag/Last-Modified、Range 206/HEAD/If-Range 完整矩阵', async () => {
  const mimePairs = [
    ['t.mp3', 'audio/mpeg'],
    ['t.wav', 'audio/wav'],
    ['t.m4a', 'audio/mp4'],
    ['t.ogg', 'audio/ogg'],
    ['t.flac', 'audio/flac'],
    ['t.aac', 'audio/aac'],
    ['t.mp4', 'video/mp4'],
    ['t.webm', 'video/webm'],
    ['t.mov', 'video/quicktime'],
    ['t.m4v', 'video/x-m4v'],
    ['t.ogv', 'video/ogg'],
    ['t.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['t.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ];
  const sampleBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!@', 'ascii');
  for (const [name, expectedMime] of mimePairs) {
    const f = writeFileEnsure(path.join(apiScratchDir, 'mime', name), sampleBytes);
    const r = await httpReq({ urlPath: qPath('/api/files/read', f, '&raw=1') });
    assert.equal(r.status, 200, `${name} 应返回 200`);
    assert.equal(r.headers['content-type'], expectedMime, `${name} MIME 应为 ${expectedMime}`);
    assert.equal(r.headers['accept-ranges'], 'bytes', `${name} 应带 Accept-Ranges: bytes`);
    assert.equal(r.headers['cache-control'], 'no-cache', `${name} Cache-Control`);
    assertSandboxHeaders(r.headers, `A07 ${name}`);
    assert.ok(r.headers['etag'] && !String(r.headers['etag']).startsWith('W/'), `${name} 必须返回强 ETag`);
    assert.ok(r.headers['last-modified'], `${name} 必须返回 Last-Modified`);
  }

  // Range 206 / HEAD / If-Range 精确字节验证（用 clip.mp4）
  const mp4Bytes = fs.readFileSync(sharedSamples.clipMp4);
  const total = mp4Bytes.length;
  const full = await httpReq({ urlPath: qPath('/api/files/read', sharedSamples.clipMp4, '&raw=1') });
  assert.equal(full.status, 200);
  const etag = full.headers['etag'];
  const lastMod = full.headers['last-modified'];

  // bytes=10-59
  const r1 = await httpReq({ urlPath: qPath('/api/files/read', sharedSamples.clipMp4, '&raw=1'), headers: { Range: 'bytes=10-59' } });
  assert.equal(r1.status, 206, r1.text);
  assert.equal(r1.headers['content-range'], `bytes 10-59/${total}`);
  assert.equal(Number(r1.headers['content-length']), 50);
  assertSandboxHeaders(r1.headers, 'A07 206');
  assert.ok(r1.body.equals(mp4Bytes.subarray(10, 60)), 'bytes=10-59 字节须精确匹配');

  // 大写 BYTES=start- 与 end 超尾夹紧
  const r2 = await httpReq({ urlPath: qPath('/api/files/read', sharedSamples.clipMp4, '&raw=1'), headers: { Range: `BYTES=${total - 20}-` } });
  assert.equal(r2.status, 206);
  assert.equal(r2.headers['content-range'], `bytes ${total - 20}-${total - 1}/${total}`);
  assert.ok(r2.body.equals(mp4Bytes.subarray(total - 20)));

  const rClamp = await httpReq({ urlPath: qPath('/api/files/read', sharedSamples.clipMp4, '&raw=1'), headers: { Range: `bytes=100-${total + 9999}` } });
  assert.equal(rClamp.status, 206);
  assert.equal(rClamp.headers['content-range'], `bytes 100-${total - 1}/${total}`);
  assert.ok(rClamp.body.equals(mp4Bytes.subarray(100)));

  // bytes=-suffix
  const rSuf = await httpReq({ urlPath: qPath('/api/files/read', sharedSamples.clipMp4, '&raw=1'), headers: { Range: 'bytes=-32' } });
  assert.equal(rSuf.status, 206);
  assert.equal(rSuf.headers['content-range'], `bytes ${total - 32}-${total - 1}/${total}`);
  assert.ok(rSuf.body.equals(mp4Bytes.subarray(total - 32)));

  // HEAD 与 GET 一致且空响应体
  const head206 = await httpReq({ method: 'HEAD', urlPath: qPath('/api/files/read', sharedSamples.clipMp4, '&raw=1'), headers: { Range: 'bytes=10-59' } });
  assert.equal(head206.status, 206);
  assert.equal(head206.headers['content-range'], `bytes 10-59/${total}`);
  assert.equal(Number(head206.headers['content-length']), 50);
  assert.equal(head206.body.length, 0);

  // If-Range 强 ETag 匹配 -> 206；弱 ETag -> 回退 200；精确 Last-Modified -> 206；过期日期 -> 回退 200
  const irStrong = await httpReq({
    urlPath: qPath('/api/files/read', sharedSamples.clipMp4, '&raw=1'),
    headers: { Range: 'bytes=0-15', 'If-Range': etag },
  });
  assert.equal(irStrong.status, 206);

  const irWeak = await httpReq({
    urlPath: qPath('/api/files/read', sharedSamples.clipMp4, '&raw=1'),
    headers: { Range: 'bytes=0-15', 'If-Range': `W/${etag}` },
  });
  assert.equal(irWeak.status, 200, '弱 ETag 的 If-Range 必须回退 200 全量');
  assert.equal(irWeak.body.length, total);

  const irDateOk = await httpReq({
    urlPath: qPath('/api/files/read', sharedSamples.clipMp4, '&raw=1'),
    headers: { Range: 'bytes=0-15', 'If-Range': lastMod },
  });
  assert.equal(irDateOk.status, 206);

  const irDateOld = await httpReq({
    urlPath: qPath('/api/files/read', sharedSamples.clipMp4, '&raw=1'),
    headers: { Range: 'bytes=0-15', 'If-Range': 'Mon, 01 Jan 2020 00:00:00 GMT' },
  });
  assert.equal(irDateOld.status, 200, '不匹配日期的 If-Range 必须回退 200 全量');
  assert.equal(irDateOld.body.length, total);
});

// ===========================================================================
// 视角二：边界条件（A08–A11）
// ===========================================================================
defCase('A08', '边界条件', '.docx 无元数据/大写后缀/块与表截断/4层嵌套表拍平/4类图片占位与嵌入对象跳过', async () => {
  // 1) 无元数据 + 大写扩展名 + 4类图片占位（external-blocked / unsupported-format / too-large / missing）+ 嵌入对象
  const bigDimPng = makePng(4097, 1);
  const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PIC_NS = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
  const imgTag = (attr, id, n) => `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1000" cy="1000"/><wp:docPr id="${n}" name="P${n}"/><a:graphic><a:graphicData uri="${PIC_NS}"><pic:pic xmlns:pic="${PIC_NS}"><pic:nvPicPr><pic:cNvPr id="${n}" name="P${n}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip ${attr}="${id}"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

  const mixedDocx = writeFileEnsure(
    path.join(apiScratchDir, 'MIXED-NO-PROPS.DOCX'),
    buildDocx({
      docProps: null,
      bodyXml: `
        <w:p><w:r><w:t>无元数据文档</w:t></w:r></w:p>
        ${imgTag('r:link', 'rExt', 1)}
        ${imgTag('r:embed', 'rSvg', 2)}
        ${imgTag('r:embed', 'rHuge', 3)}
        ${imgTag('r:embed', 'rMiss', 4)}
        <w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> INCLUDEPICTURE "https://evil.example/a.png" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>
        <w:p><w:r><w:object/></w:r></w:p>
      `,
      docRels: [
        { id: 'rExt', type: `${R_NS}/image`, target: '//cdn.evil.example/proto-rel.png', external: true },
        { id: 'rSvg', type: `${R_NS}/image`, target: 'media/a.svg' },
        { id: 'rHuge', type: `${R_NS}/image`, target: 'media/wide.png' },
        { id: 'rMiss', type: `${R_NS}/image`, target: 'media/not-in-zip.png' },
      ],
      media: {
        'word/media/a.svg': Buffer.from('<svg/>'),
        'word/media/wide.png': bigDimPng,
      },
    }),
  );
  const rMix = await httpReq({ urlPath: qPath('/api/files/office/docx', mixedDocx) });
  assertOkJson(rMix, 'A08 MIXED-NO-PROPS.DOCX');
  assert.deepEqual(rMix.json.docProps, { title: null, author: null, modified: null });
  const reasons = new Set(rMix.json.blocks.filter((b) => b.type === 'imagePlaceholder').map((b) => b.reason));
  for (const r of ['external-blocked', 'unsupported-format', 'too-large', 'missing']) {
    assert.ok(reasons.has(r), `应覆盖 imagePlaceholder reason=${r}，实际=${JSON.stringify([...reasons])}`);
  }
  assert.ok(rMix.json.stats.blockedExternalCount >= 2, '协议相对外链图片 + INCLUDEPICTURE 域指令应计入 blockedExternalCount');
  assert.ok((rMix.json.warnings || []).some((w) => w.code === 'EMBEDDED_OBJECT_SKIPPED'));

  // 2) >5000 顶层段落早停截断
  const manyParas = Array.from({ length: 5050 }, (_, i) => `<w:p><w:r><w:t>P${i}</w:t></w:r></w:p>`).join('');
  const truncDocx = writeFileEnsure(path.join(apiScratchDir, 'trunc-blocks.docx'), buildDocx({ bodyXml: manyParas }));
  const rTrunc = await httpReq({ urlPath: qPath('/api/files/office/docx', truncDocx) });
  assert.equal(rTrunc.status, 200, rTrunc.text);
  assert.equal(rTrunc.json.stats.truncated, true);
  assert.ok(rTrunc.json.blocks.length <= 5000, '顶层块不得超过 5000');
  assert.ok(rTrunc.json.warnings.some((w) => w.code === 'BLOCKS_TRUNCATED'));

  // 3) 超大表（505 行 & 55 列）截断 + 4 层嵌套表拍平
  const wideCells = Array.from({ length: 55 }, (_, c) => `<w:tc><w:p><w:r><w:t>C${c}</w:t></w:r></w:p></w:tc>`).join('');
  const manyRows = `<w:tr>${wideCells}</w:tr>` + Array.from({ length: 504 }, (_, r) => `<w:tr><w:tc><w:p><w:r><w:t>R${r}</w:t></w:r></w:p></w:tc></w:tr>`).join('');
  const nested4 = `<w:tbl><w:tr><w:tc><w:tbl><w:tr><w:tc><w:tbl><w:tr><w:tc><w:tbl><w:tr><w:tc><w:p><w:r><w:t>DEEP_LVL4</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl>`;
  const tableEdgeDocx = writeFileEnsure(
    path.join(apiScratchDir, 'table-edge.docx'),
    buildDocx({ bodyXml: `<w:tbl>${manyRows}</w:tbl>${nested4}` }),
  );
  const rTbl = await httpReq({ urlPath: qPath('/api/files/office/docx', tableEdgeDocx) });
  assert.equal(rTbl.status, 200, rTbl.text);
  const bigTbl = rTbl.json.blocks.find((b) => b.type === 'table');
  assert.equal(bigTbl.truncated, true);
  assert.ok(bigTbl.rows.length <= 500);
  assert.ok(bigTbl.rows[0].cells.length <= 50);
  assert.ok(rTbl.json.warnings.some((w) => w.code === 'TABLE_TRUNCATED'));
  assert.ok(rTbl.json.warnings.some((w) => w.code === 'NESTED_TABLE_FLATTENED'));
  assert.ok(rTbl.text.includes('DEEP_LVL4'), '第 4 层嵌套表应拍平保留文本');
});

defCase('A09', '边界条件', '.xlsx 分页夹紧、越界偏移空窗、稀疏 50000x500 截断与 64 工作表上限', async () => {
  // 夹紧 rowLimit=9999 -> 500, colLimit=999 -> 100
  const clamped = await httpReq({
    urlPath: qPath('/api/files/office/xlsx', sharedSamples.largeGridXlsx, '&rowLimit=9999&colLimit=999'),
  });
  assertOkJson(clamped, 'A09 clamped');
  assert.equal(clamped.json.activeSheet.pageSize, 500);
  assert.equal(clamped.json.activeSheet.colPageSize, 100);

  // 偏移越界返回 200 空窗
  const emptyWin = await httpReq({
    urlPath: qPath('/api/files/office/xlsx', sharedSamples.workbookXlsx, '&rowOffset=999&colOffset=0'),
  });
  assert.equal(emptyWin.status, 200, emptyWin.text);
  assert.deepEqual(emptyWin.json.activeSheet.rows, []);
  assert.deepEqual(emptyWin.json.activeSheet.merges, []);
  assert.equal(emptyWin.json.activeSheet.hasMoreRows, false);
  assert.equal(emptyWin.json.activeSheet.hasMoreCols, false);

  // 稀疏超限：第 50005 行、第 505 列（SL1 = 19*26+12 = 506 列）
  const sparsePath = writeFileEnsure(
    path.join(apiScratchDir, 'sparse-overflow.xlsx'),
    buildXlsx({
      sheets: [{
        name: '稀疏超限',
        sheetXml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>TOP</t></is></c><c r="SL1" t="inlineStr"><is><t>FAR_COL</t></is></c></row><row r="50005"><c r="A50005" t="inlineStr"><is><t>FAR_ROW</t></is></c></row></sheetData></worksheet>`,
      }],
    }),
  );
  const rSparse = await httpReq({ urlPath: qPath('/api/files/office/xlsx', sparsePath) });
  assert.equal(rSparse.status, 200, rSparse.text);
  assert.equal(rSparse.json.activeSheet.totalRows, 50000);
  assert.equal(rSparse.json.activeSheet.totalCols, 500);
  assert.equal(rSparse.json.activeSheet.truncatedRows, true);
  assert.equal(rSparse.json.activeSheet.truncatedCols, true);
  assert.ok(rSparse.json.warnings.some((w) => w.code === 'ROWS_TRUNCATED'));
  assert.ok(rSparse.json.warnings.some((w) => w.code === 'COLS_TRUNCATED'));

  // 66 Sheet 上限夹紧至 64，sheet=64 越界返回 400 OFFICE_SHEET_OUT_OF_RANGE
  const sheets66 = Array.from({ length: 66 }, (_, i) => ({
    name: `S${i + 1}`,
    sheetXml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>${i}</v></c></row></sheetData></worksheet>`,
  }));
  const manySheetsPath = writeFileEnsure(path.join(apiScratchDir, 'sheets-66.xlsx'), buildXlsx({ sheets: sheets66 }));
  const r64 = await httpReq({ urlPath: qPath('/api/files/office/xlsx', manySheetsPath) });
  assert.equal(r64.status, 200, r64.text);
  assert.equal(r64.json.sheets.length, 64, 'sheets 最多返回 64 个');
  const rOob = await httpReq({ urlPath: qPath('/api/files/office/xlsx', manySheetsPath, '&sheet=64') });
  assertOfficeError(rOob, 400, 'OFFICE_SHEET_OUT_OF_RANGE', 'A09 sheet=64');
});

defCase('A10', '边界条件', 'Range 416/0字节/多区间畸形回退200，以及并发限流（4全量/8分片/HEAD免占/断开释放）', async () => {
  // 0 字节文件 Range -> 416
  const emptyFile = writeFileEnsure(path.join(apiScratchDir, 'zero.mp4'), Buffer.alloc(0));
  const rZero = await httpReq({ urlPath: qPath('/api/files/read', emptyFile, '&raw=1'), headers: { Range: 'bytes=0-0' } });
  assertOfficeError(rZero, 416, 'FILE_RANGE_NOT_SATISFIABLE', 'A10 0字节 Range');
  assert.equal(rZero.headers['content-range'], 'bytes */0');

  const wavBytes = fs.readFileSync(sharedSamples.toneWav);
  const total = wavBytes.length;
  for (const [label, rangeVal] of [
    ['start>=total', `bytes=${total}-${total + 10}`],
    ['start>end', 'bytes=50-10'],
    ['suffix=0', 'bytes=-0'],
  ]) {
    const r = await httpReq({ urlPath: qPath('/api/files/read', sharedSamples.toneWav, '&raw=1'), headers: { Range: rangeVal } });
    assertOfficeError(r, 416, 'FILE_RANGE_NOT_SATISFIABLE', `A10 ${label}`);
    assert.equal(r.headers['content-range'], `bytes */${total}`);
  }

  // 多区间、非 bytes=、畸形语法回退 200 全量
  for (const [label, rangeVal] of [
    ['多区间', 'bytes=0-9,20-29'],
    ['非bytes单位', 'items=0-9'],
    ['畸形语法', 'bytes=abc-def'],
  ]) {
    const r = await httpReq({ urlPath: qPath('/api/files/read', sharedSamples.toneWav, '&raw=1'), headers: { Range: rangeVal } });
    assert.equal(r.status, 200, `A10 ${label} 应回退 200`);
    assert.ok(r.body.equals(wavBytes));
  }

  // 并发流限流（8 MiB 大文件确保背压挂起服务端流）
  const bigWav = writeFileEnsure(path.join(apiScratchDir, 'big-stream-8m.wav'), makeLargeWav(8 * 1024 * 1024));
  const bigUrl = qPath('/api/files/read', bigWav, '&raw=1');

  // 1) 占满 8 个分片并发 -> 第 9 个分片 429，同时 HEAD 仍正常返回 206
  const rangeHolders = [];
  try {
    for (let i = 0; i < 8; i += 1) {
      rangeHolders.push(await holdSlowConnection({
        urlPath: bigUrl,
        headers: { Range: 'bytes=0-8388607' },
        expectedStatuses: [206],
      }));
    }
    const ninth = await httpReq({ urlPath: bigUrl, headers: { Range: 'bytes=0-1023' } });
    assertOfficeError(ninth, 429, 'FILE_READ_BUSY', 'A10 第 9 个分片');

    const headWhileFull = await httpReq({ method: 'HEAD', urlPath: bigUrl, headers: { Range: 'bytes=0-1023' } });
    assert.equal(headWhileFull.status, 206, '8 分片占满时 HEAD 仍须返回 206');
    assert.equal(headWhileFull.body.length, 0);
  } finally {
    await Promise.all(rangeHolders.map((h) => h.close()));
  }
  await new Promise((r) => setTimeout(r, 150));
  const afterRangeRelease = await httpReq({ urlPath: bigUrl, headers: { Range: 'bytes=0-15' } });
  assert.equal(afterRangeRelease.status, 206, '断开分片连接后应立刻释放名额');

  // 2) 占满 4 个普通全量并发（含 1 个畸形 Range 回退 200 须归入普通并发上限 4）-> 第 5 个 429
  const fullHolders = [];
  try {
    for (let i = 0; i < 3; i += 1) {
      fullHolders.push(await holdSlowConnection({ urlPath: bigUrl, expectedStatuses: [200] }));
    }
    fullHolders.push(await holdSlowConnection({
      urlPath: bigUrl,
      headers: { Range: 'bytes=0-10,20-30' }, // 多区间回退 200，必须计入普通并发 4
      expectedStatuses: [200],
    }));
    const fifth = await httpReq({ urlPath: bigUrl });
    assertOfficeError(fifth, 429, 'FILE_READ_BUSY', 'A10 第 5 个全量流');
  } finally {
    await Promise.all(fullHolders.map((h) => h.close()));
  }
  await new Promise((r) => setTimeout(r, 150));
  const afterFullRelease = await httpReq({ urlPath: qPath('/api/files/read', sharedSamples.toneWav, '&raw=1') });
  assert.equal(afterFullRelease.status, 200, '断开全量连接后应立刻释放名额');
});

defCase('A11', '边界条件', '/api/files/office/asset 单边/总像素/5MiB 超限 413 与标准 ZIP64 合法文档兼容', async () => {
  const widePng = makePng(4097, 1);
  const megaPng = makePng(4001, 4001);
  // 5.2 MiB BMP（1400x1300x3 ≈ 5.46 MiB，但单边 <= 4096 且像素 1.82M <= 16M，精准命中字节 > 5 MiB）
  const heavyBmp = makeBmp(1400, 1300);
  assert.ok(heavyBmp.length > 5 * 1024 * 1024);

  const assetLimitDocx = writeFileEnsure(
    path.join(apiScratchDir, 'asset-limits.docx'),
    buildDocx({
      bodyXml: '<w:p><w:r><w:t>超限位图容器</w:t></w:r></w:p>',
      media: {
        'word/media/wide.png': widePng,
        'word/media/mega.png': megaPng,
        'word/media/heavy.bmp': heavyBmp,
      },
    }),
  );

  for (const entry of ['word/media/wide.png', 'word/media/mega.png', 'word/media/heavy.bmp']) {
    const r = await httpReq({
      urlPath: `/api/files/office/asset?path=${encodeURIComponent(assetLimitDocx)}&entry=${encodeURIComponent(entry)}`,
    });
    assertOfficeError(r, 413, 'OFFICE_ASSET_TOO_LARGE', `A11 ${entry}`);
  }

  // 标准 ZIP64 扩展字段合法 .docx 正常解析
  const zip64Docx = writeFileEnsure(
    path.join(apiScratchDir, 'valid-zip64.docx'),
    buildDocx({
      zip64: true,
      bodyXml: '<w:p><w:r><w:t>ZIP64_OK_TEXT</w:t></w:r></w:p>',
    }),
  );
  const rZ64 = await httpReq({ urlPath: qPath('/api/files/office/docx', zip64Docx) });
  assert.equal(rZ64.status, 200, `合法 ZIP64 .docx 应正常解析: ${rZ64.text}`);
  assert.ok(rZ64.text.includes('ZIP64_OK_TEXT'));
});

// ===========================================================================
// 视角三：错误路径（A12–A14）
// ===========================================================================
defCase('A12', '错误路径', '固定校验顺序、参数/文件形态/asset 错误码（400/404）与零路径回显', async () => {
  // 1) 参数校验优先于路径与格式校验
  assertOfficeError(await httpReq({ urlPath: '/api/files/office/docx' }), 400, 'OFFICE_INVALID_PARAM', '缺 path');
  assertOfficeError(
    await httpReq({ urlPath: `/api/files/office/docx?path=${encodeURIComponent(sharedSamples.reportDocx)}&path=${encodeURIComponent(sharedSamples.reportDocx)}` }),
    400,
    'OFFICE_INVALID_PARAM',
    '重复 path 数组',
  );
  assertOfficeError(
    await httpReq({ urlPath: `/api/files/office/docx?path=${encodeURIComponent(sharedSamples.reportDocx + '\x00')}` }),
    400,
    'OFFICE_INVALID_PARAM',
    'path 含控制字符',
  );
  assertOfficeError(await httpReq({ urlPath: '/api/files/office/docx?path=relative/a.docx' }), 400, 'OFFICE_INVALID_PARAM', '相对路径');
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/docx', `${WS_DIR}/../report.docx`) }),
    400,
    'OFFICE_INVALID_PARAM',
    '含 .. 相对段',
  );

  // 非法分页参数
  for (const qs of ['&rowLimit=0', '&rowLimit=-5', '&rowLimit=1.5', '&rowLimit=abc', '&colLimit=0', '&sheet=-1', '&rowOffset=1.2']) {
    assertOfficeError(
      await httpReq({ urlPath: qPath('/api/files/office/xlsx', sharedSamples.workbookXlsx, qs) }),
      400,
      'OFFICE_INVALID_PARAM',
      `非法分页 ${qs}`,
    );
  }

  // 2) 路径存在性与文件类型校验优先于扩展名校验
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/docx', path.join(WS_DIR, 'missing-not-docx.txt')) }),
    404,
    'OFFICE_NOT_FOUND',
    '不存在文件先报 404 而非格式错误',
  );
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/docx', WS_DIR) }),
    400,
    'OFFICE_INVALID_PARAM',
    '目录路径',
  );

  // 3) 扩展名白名单校验
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/docx', sharedSamples.readme) }),
    400,
    'OFFICE_UNSUPPORTED_FORMAT',
    '/docx 传 .md',
  );
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/xlsx', sharedSamples.reportDocx) }),
    400,
    'OFFICE_UNSUPPORTED_FORMAT',
    '/xlsx 传 .docx',
  );

  // 4) /asset 专属参数、不存在、扩展名与魔数伪装
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/asset', sharedSamples.reportDocx) }),
    400,
    'OFFICE_INVALID_PARAM',
    'asset 缺 entry',
  );
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/asset', sharedSamples.reportDocx, '&entry=word/media/image1.png&entry=word/media/photo.jpg') }),
    400,
    'OFFICE_INVALID_PARAM',
    'asset 重复 entry',
  );
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/asset', sharedSamples.reportDocx, '&entry=word/media/a%00.png') }),
    400,
    'OFFICE_INVALID_PARAM',
    'asset entry 含控制字符',
  );
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/asset', sharedSamples.reportDocx, '&entry=word/media/missing.png') }),
    404,
    'OFFICE_ASSET_NOT_FOUND',
    'asset 条目不存在',
  );
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/asset', sharedSamples.reportDocx, '&entry=word/media/vector.svg') }),
    400,
    'OFFICE_UNSUPPORTED_FORMAT',
    'asset 非位图白名单 svg',
  );
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/asset', sharedSamples.reportDocx, '&entry=word/media/fake.png') }),
    400,
    'OFFICE_UNSUPPORTED_FORMAT',
    'asset 魔数与 png 扩展名不符',
  );
});

defCase('A13', '错误路径', '旧格式/非OOXML/加密/带宏/关系不符/损坏压缩包/畸形编码/不支持算法全矩阵错误码', async () => {
  // 旧版 OLE2 -> OFFICE_LEGACY_FORMAT
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', sharedSamples.legacyDocx) }), 400, 'OFFICE_LEGACY_FORMAT', '旧版 OLE2 docx');
  const legacyXlsx = writeFileEnsure(path.join(apiScratchDir, 'legacy.xlsx'), makeOle2Compound(['Workbook']));
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/xlsx', legacyXlsx) }), 400, 'OFFICE_LEGACY_FORMAT', '旧版 OLE2 xlsx');

  // 加密 OLE2 & 传统加密 ZIP -> OFFICE_ENCRYPTED
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', sharedSamples.encryptedDocx) }), 400, 'OFFICE_ENCRYPTED', 'OLE2 加密 docx');
  const encZipDocx = writeFileEnsure(
    path.join(apiScratchDir, 'enc-zip.docx'),
    buildZip([{ name: 'word/document.xml', data: '<w:document/>', flags: 0x0801 }]),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', encZipDocx) }), 400, 'OFFICE_ENCRYPTED', '传统加密 ZIP');

  // 非 OOXML 纯文本伪装 -> OFFICE_NOT_OOXML
  const fakeNotZip = writeFileEnsure(path.join(apiScratchDir, 'plain.docx'), Buffer.from('just plain text, not zip or ole2'));
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', fakeNotZip) }), 400, 'OFFICE_NOT_OOXML', '非 OOXML 文本');

  // 带宏 .docm / .xlsm / 伪装宏 .docx / 宏表 .xlsx / 主部件关系不一致 -> OFFICE_UNSUPPORTED_FORMAT
  const docmPath = writeFileEnsure(path.join(apiScratchDir, 'macro.docm'), buildDocx({ bodyXml: '<w:p/>' }));
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', docmPath) }), 400, 'OFFICE_UNSUPPORTED_FORMAT', '.docm 扩展名');
  const xlsmPath = writeFileEnsure(path.join(apiScratchDir, 'macro.xlsm'), makeFullXlsx());
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/xlsx', xlsmPath) }), 400, 'OFFICE_UNSUPPORTED_FORMAT', '.xlsm 扩展名');

  const disguisedMacroDocx = writeFileEnsure(
    path.join(apiScratchDir, 'disguised-macro.docx'),
    buildDocx({
      bodyXml: '<w:p/>',
      mainContentType: 'application/vnd.ms-word.document.macroEnabled.main+xml',
      extraEntries: [{ name: 'word/vbaProject.bin', data: Buffer.from('VBA') }],
    }),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', disguisedMacroDocx) }), 400, 'OFFICE_UNSUPPORTED_FORMAT', '宏伪装 .docx');

  const disguisedMacroXlsx = writeFileEnsure(
    path.join(apiScratchDir, 'disguised-macro.xlsx'),
    buildXlsx({
      sheets: [{ name: 'S1', sheetXml: '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>' }],
      extraEntries: [{ name: 'xl/macrosheets/sheet1.xml', data: '<macrosheet/>' }],
    }),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/xlsx', disguisedMacroXlsx) }), 400, 'OFFICE_UNSUPPORTED_FORMAT', '含宏表目录 .xlsx');

  const mismatchMainDocx = writeFileEnsure(
    path.join(apiScratchDir, 'mismatch-main.docx'),
    buildDocx({ bodyXml: '<w:p/>', rootTarget: 'xl/workbook.xml' }),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', mismatchMainDocx) }), 400, 'OFFICE_UNSUPPORTED_FORMAT', '主部件关系不一致');

  // 压缩包结构损坏、CRC 不符、stored 尺寸不符、畸形 UTF-8、奇数 UTF-16、BOM 与声明冲突 -> OFFICE_CORRUPT_ARCHIVE
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/xlsx', sharedSamples.corruptXlsx) }), 400, 'OFFICE_CORRUPT_ARCHIVE', '损坏 EOCD');
  const cleanBadCrc = writeFileEnsure(
    path.join(apiScratchDir, 'clean-bad-crc.docx'),
    buildZip([
      { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
      { name: '_rels/.rels', data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
      { name: 'word/document.xml', data: '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>', crcOverride: 0x12345678 },
    ]),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', cleanBadCrc) }), 400, 'OFFICE_CORRUPT_ARCHIVE', 'CRC 不符');

  const storedMismatch = writeFileEnsure(
    path.join(apiScratchDir, 'stored-mismatch.docx'),
    buildZip([
      { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>', method: 0, storedSizeOverride: 10 },
      { name: '_rels/.rels', data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
      { name: 'word/document.xml', data: '<w:document/>' },
    ]),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', storedMismatch) }), 400, 'OFFICE_CORRUPT_ARCHIVE', 'stored 尺寸不符');

  const badUtf8Docx = writeFileEnsure(
    path.join(apiScratchDir, 'bad-utf8.docx'),
    buildDocx({
      documentXmlOverride: Buffer.concat([
        Buffer.from('<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>', 'utf8'),
        Buffer.from([0xff, 0xfe, 0x80, 0xc0]),
        Buffer.from('</w:t></w:r></w:p></w:body></w:document>', 'utf8'),
      ]),
    }),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', badUtf8Docx) }), 400, 'OFFICE_CORRUPT_ARCHIVE', '畸形 UTF-8');

  const oddUtf16Docx = writeFileEnsure(
    path.join(apiScratchDir, 'odd-utf16.docx'),
    buildDocx({
      documentXmlOverride: Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('<?xml version="1.0" encoding="UTF-16"?><w:document/>', 'utf16le'),
        Buffer.from([0x20]), // 奇数长度
      ]),
    }),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', oddUtf16Docx) }), 400, 'OFFICE_CORRUPT_ARCHIVE', '奇数长度 UTF-16');

  const bomConflictDocx = writeFileEnsure(
    path.join(apiScratchDir, 'bom-conflict.docx'),
    buildDocx({
      documentXmlOverride: Buffer.concat([
        Buffer.from([0xff, 0xfe]), // UTF-16LE BOM
        Buffer.from('<?xml version="1.0" encoding="UTF-16BE"?><w:document/>', 'utf16le'),
      ]),
    }),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', bomConflictDocx) }), 400, 'OFFICE_CORRUPT_ARCHIVE', 'UTF-16 BOM 与声明冲突');

  // 不支持的压缩算法（method=12 BZip2） -> OFFICE_UNSUPPORTED_METHOD
  const badMethod = writeFileEnsure(
    path.join(apiScratchDir, 'bad-method.docx'),
    buildZip([
      { name: '[Content_Types].xml', data: '<Types/>', method: 12 },
      { name: '_rels/.rels', data: '<Relationships/>', method: 12 },
      { name: 'word/document.xml', data: '<w:document/>', method: 12 },
    ]),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', badMethod) }), 400, 'OFFICE_UNSUPPORTED_METHOD', '不支持压缩算法');

  // 非 UTF-8/UTF-16 字符编码 -> OFFICE_UNSUPPORTED_ENCODING
  const gbkDocx = writeFileEnsure(
    path.join(apiScratchDir, 'gbk-encoding.docx'),
    buildDocx({
      documentXmlOverride: Buffer.from('<?xml version="1.0" encoding="GBK"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>', 'ascii'),
    }),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', gbkDocx) }), 400, 'OFFICE_UNSUPPORTED_ENCODING', 'GBK 编码');
});

defCase('A14', '错误路径', '资源超限 413 OFFICE_TOO_LARGE（>25MiB源包 / >16MiB单条目 / >64MiB总解压 / >200000共享字符串）', async () => {
  // 1) 源包 > 25 MiB（稀疏文件极速构造，毫秒级完成）
  const hugePkg = path.join(apiScratchDir, 'pkg-over-25m.docx');
  fs.writeFileSync(hugePkg, buildDocx({ bodyXml: '<w:p/>' }));
  fs.truncateSync(hugePkg, 26 * 1024 * 1024);
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', hugePkg) }), 413, 'OFFICE_TOO_LARGE', '源包 > 25 MiB');

  // 2) 单条目解压 > 16 MiB（6 段各 100 KiB 独立随机文本节点，保持单节点 <= 128 KiB 且压缩比 ~35:1 << 100:1，确保命中 TOO_LARGE 而非 UNSAFE_XML/ZIP_BOMB）
  const noise16Parts = Array.from(
    { length: 6 },
    () => `<w:p><w:r><w:t>${makeLowRatioSafeNoise(100 * 1024)}</w:t></w:r></w:p>`,
  ).join('');
  const seg = `<w:p><w:r><w:t>${'A'.repeat(2000)}</w:t></w:r></w:p>`;
  const body16 = noise16Parts + seg.repeat(8200); // > 16.5 MiB
  const over16Docx = writeFileEnsure(path.join(apiScratchDir, 'entry-over-16m.docx'), buildDocx({ bodyXml: body16 }));
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', over16Docx) }), 413, 'OFFICE_TOO_LARGE', '单条目 > 16 MiB');

  // 3) 单次请求总解压 > 64 MiB（5 个必读 XML 部件各 ~14 MiB，单条 < 16 MiB、单文本 <= 120 KiB、单属性 <= 3.1 KiB、压缩比 << 100:1、总包 ~2.5 MiB << 25 MiB）
  const padChunk = (prefix, targetBytes) => {
    const noiseChunks = Array.from({ length: 4 }, () => makeLowRatioSafeNoise(120 * 1024));
    const items = [];
    let len = 200;
    let idx = 0;
    while (len < targetBytes) {
      const s = prefix(idx, idx < noiseChunks.length ? noiseChunks[idx] : 'X'.repeat(1800));
      items.push(s);
      len += s.length;
      idx += 1;
    }
    return items.join('');
  };
  const XLSX_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const bigStyles = `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="${XLSX_NS}"><numFmts count="1">${padChunk((i, v) => `<numFmt numFmtId="${200 + i}" formatCode="${v.slice(0, 120)}"/>`, 14 * 1024 * 1024)}</numFmts><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf/></cellXfs></styleSheet>`;
  const bigSst = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="${XLSX_NS}">${padChunk((i, v) => `<si><t>${v}</t></si>`, 14 * 1024 * 1024)}</sst>`;
  const bigSheet = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${XLSX_NS}"><sheetData>${padChunk((i, v) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>${v}</t></is></c></row>`, 14 * 1024 * 1024)}</sheetData></worksheet>`;
  const bigRels = Array.from({ length: 7600 }, (_, i) => ({
    id: `rIdPad${i}`,
    type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
    target: `https://example.com/${i < 150 ? makeLowRatioSafeNoise(3 * 1024) : 'p'.repeat(1750)}/${i}`,
    external: true,
  }));
  const bigCt = Array.from({ length: 7600 }, (_, i) => `<Override PartName="/xl/pad${i < 150 ? makeLowRatioSafeNoise(3 * 1024) : 'k'.repeat(1750)}${i}.xml" ContentType="application/xml"/>`);
  const over64Xlsx = writeFileEnsure(
    path.join(apiScratchDir, 'total-over-64m.xlsx'),
    buildXlsx({
      sharedStringsXml: bigSst,
      stylesXml: bigStyles,
      contentTypeOverrides: bigCt,
      sheets: [{ name: '大解压', sheetXml: bigSheet, rels: bigRels }],
    }),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/xlsx', over64Xlsx) }), 413, 'OFFICE_TOO_LARGE', '单次请求总解压 > 64 MiB');

  // 4) 共享字符串 > 200,000 条（总 XML ~4.2 MiB，含随机片段避免高压缩比误触 ZIP_BOMB）
  const sstNoise = makeLowRatioSafeNoise(120 * 1024);
  const sstParts = [`<?xml version="1.0" encoding="UTF-8"?><sst xmlns="${XLSX_NS}"><si><t>${sstNoise}</t></si>`];
  const block100 = '<si><t>a</t></si>'.repeat(100);
  for (let i = 0; i < 2000; i += 1) sstParts.push(block100); // 1 + 200,000 = 200,001 条
  sstParts.push('</sst>');
  const overSstXlsx = writeFileEnsure(
    path.join(apiScratchDir, 'sst-over-200k.xlsx'),
    buildXlsx({
      sharedStringsXml: sstParts.join(''),
      sheets: [{ name: 'S1', sheetXml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${XLSX_NS}"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>` }],
    }),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/xlsx', overSstXlsx) }), 413, 'OFFICE_TOO_LARGE', '共享字符串 > 200000 条');
});

// ===========================================================================
// 视角四：反向与安全（A15–A18）
// ===========================================================================
defCase('A15', '反向与安全', '鉴权 401、非法来源/Host 403，以及范围外/符号链/敏感密钥/保留设备名 403 OFFICE_FORBIDDEN', async () => {
  const endpoints = [
    qPath('/api/files/office/docx', sharedSamples.reportDocx),
    qPath('/api/files/office/xlsx', sharedSamples.workbookXlsx),
    qPath('/api/files/office/asset', sharedSamples.reportDocx, '&entry=word/media/image1.png'),
  ];
  const netCfgPath = path.join(HOME_DIR, '.claude-gui', 'network.json');
  const prevNetCfg = fs.existsSync(netCfgPath) ? fs.readFileSync(netCfgPath, 'utf8') : null;
  // 通过公开口令接口开启远程鉴权并写入占位隧道域名，确保远程匿名态精准命中 401
  const setPw = await httpReq({ method: 'POST', urlPath: '/api/network/password', body: { password: 'r330-auth-check-password' } });
  assert.equal(setPw.status, 200, `前置设置测试口令失败: ${setPw.text}`);
  const curNet = fs.existsSync(netCfgPath) ? JSON.parse(fs.readFileSync(netCfgPath, 'utf8')) : { host: '127.0.0.1' };
  writeFileEnsure(netCfgPath, JSON.stringify({ ...curNet, tunnelHostname: 'tunnel.r330.local' }, null, 2) + '\n');
  try {
    for (const ep of endpoints) {
      // 非法 Host -> 403
      const evilHost = await httpReq({ urlPath: ep, headers: { Host: 'evil.example' } });
      assert.equal(evilHost.status, 403, `非法 Host 应返回 403: ${ep}`);
      // 跨站 Sec-Fetch-Site -> 403
      const crossSite = await httpReq({ urlPath: ep, headers: { 'Sec-Fetch-Site': 'cross-site' } });
      assert.equal(crossSite.status, 403, `cross-site 应返回 403: ${ep}`);
      // 异源 Origin -> 403
      const evilOrigin = await httpReq({ urlPath: ep, headers: { Origin: 'https://evil.example' } });
      assert.equal(evilOrigin.status, 403, `异源 Origin 应返回 403: ${ep}`);
      // 隧道匿名态（tunnelHostname 已配 + 已设口令 + Host=tunnel + CF-Ray 无会话 Cookie -> 401）
      const unauth = await httpReq({
        urlPath: ep,
        headers: { Host: 'tunnel.r330.local', 'CF-Ray': 'r330-test-ray-0001', 'CF-Connecting-IP': '203.0.113.9' },
      });
      assert.equal(unauth.status, 401, `隧道匿名未授权请求应返回 401: ${ep}`);
      // 冒充本机 Host + CF-Ray -> 401
      const spoofLocal = await httpReq({
        urlPath: ep,
        headers: { Host: 'localhost', 'CF-Ray': 'r330-test-ray-0002', 'CF-Connecting-IP': '203.0.113.9' },
      });
      assert.equal(spoofLocal.status, 401, `冒充 localhost + CF-Ray 未授权请求应返回 401: ${ep}`);
    }
  } finally {
    await httpReq({ method: 'POST', urlPath: '/api/network/password', body: { clear: true } }).catch(() => {});
    if (prevNetCfg === null) {
      try { fs.unlinkSync(netCfgPath); } catch {}
    } else {
      writeFileEnsure(netCfgPath, prevNetCfg);
    }
  }

  // 允许范围外
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', '/etc/hosts') }), 403, 'OFFICE_FORBIDDEN', '越界 /etc/hosts');

  // 目标自身为指向工作区合法 .docx 的符号链接 -> 仍须 403 OFFICE_FORBIDDEN
  const inBoundLink = path.join(apiScratchDir, 'link-to-valid.docx');
  try { fs.unlinkSync(inBoundLink); } catch {}
  fs.symlinkSync(sharedSamples.reportDocx, inBoundLink);
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', inBoundLink) }), 403, 'OFFICE_FORBIDDEN', '目标自身为符号链接');

  // 符号链逃逸至范围外
  const escapeLink = path.join(apiScratchDir, 'link-escape.docx');
  try { fs.unlinkSync(escapeLink); } catch {}
  fs.symlinkSync('/etc/hosts', escapeLink);
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', escapeLink) }), 403, 'OFFICE_FORBIDDEN', '符号链逃逸');

  // 敏感凭据与密钥文件（必须优先于扩展名白名单返回 403 OFFICE_FORBIDDEN）
  const secretFiles = ['.env', '.env.production', '.npmrc', 'credentials.json', 'secrets.yaml', 'id_rsa', 'cert.pem', 'server.key'];
  for (const name of secretFiles) {
    const f = writeFileEnsure(path.join(apiScratchDir, 'secrets', name), 'SECRET_VALUE=123456\n');
    assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', f) }), 403, 'OFFICE_FORBIDDEN', `敏感文件 ${name}`);
  }
  const coreCfg = writeFileEnsure(path.join(HOME_DIR, '.claude-gui', 'network.json'), '{"tunnelHostname":""}\n');
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', coreCfg) }), 403, 'OFFICE_FORBIDDEN', '核心配置目录 network.json');

  // 网络共享、扩展前缀、数据流与 Windows 保留设备名
  for (const badPath of [
    '//server/share/a.docx',
    '\\\\server\\share\\a.docx',
    '\\\\?\\C:\\temp\\a.docx',
    'C:\\temp\\a.docx:ads',
    path.join(apiScratchDir, 'CON.docx'),
    path.join(apiScratchDir, 'NUL.xlsx'),
    path.join(apiScratchDir, 'PRN .docx'),
  ]) {
    const ep = badPath.endsWith('.xlsx') ? '/api/files/office/xlsx' : '/api/files/office/docx';
    assertOfficeError(await httpReq({ urlPath: qPath(ep, badPath) }), 403, 'OFFICE_FORBIDDEN', `危险路径形态 ${badPath}`);
  }
});

defCase('A16', '反向与安全', '压缩包安全攻击防护（400 OFFICE_UNSAFE_ARCHIVE 与 400 OFFICE_ZIP_BOMB）', async () => {
  const baseMin = [
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: 'word/document.xml', data: '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>' },
  ];

  // 1) 条目数 > 512
  const entries513 = [...baseMin, ...Array.from({ length: 511 }, (_, i) => ({ name: `extra/f${i}.txt`, data: 'x' }))];
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/docx', writeFileEnsure(path.join(apiScratchDir, 'over-512.docx'), buildZip(entries513))) }),
    400, 'OFFICE_UNSAFE_ARCHIVE', '条目数 > 512',
  );

  // 2) 多分卷
  assertOfficeError(
    await httpReq({ urlPath: qPath('/api/files/office/docx', writeFileEnsure(path.join(apiScratchDir, 'multidisk.docx'), buildZip(baseMin, { diskNumber: 1 }))) }),
    400, 'OFFICE_UNSAFE_ARCHIVE', '多分卷',
  );

  // 3) 路径穿越、反斜杠、绝对路径、符号链属性、重复条目名（含大小写碰撞）、屏蔽本地头 bit13、本地头与中央目录不一致
  const unsafeCases = [
    ['路径穿越', [...baseMin, { name: '../evil.xml', data: 'x' }]],
    ['反斜杠路径', [...baseMin, { name: 'word\\evil.xml', data: 'x' }]],
    ['绝对路径', [...baseMin, { name: '/etc/passwd', data: 'x' }]],
    ['Unix符号链条目', [...baseMin, { name: 'word/link.xml', data: '/etc/hosts', externalAttr: (0o120777 << 16) }]],
    ['大小写重复碰撞', [...baseMin, { name: 'word/Document.xml', data: '<w:document/>' }]],
    ['bit13屏蔽本地头', [{ ...baseMin[0], flags: 0x2800 }, baseMin[1], baseMin[2]]],
    ['本地头与中央目录不一致', [{ ...baseMin[0], localNameOverride: 'word/other.xml' }, baseMin[1], baseMin[2]]],
  ];
  for (const [label, entries] of unsafeCases) {
    const f = writeFileEnsure(path.join(apiScratchDir, `unsafe-${crypto.randomBytes(3).toString('hex')}.docx`), buildZip(entries));
    assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', f) }), 400, 'OFFICE_UNSAFE_ARCHIVE', label);
  }

  // /asset 条目越出 word/media/ 或含穿越/反斜杠
  for (const badEntry of ['../word/media/image1.png', 'word/media/../document.xml', 'word\\media\\image1.png', '/word/media/image1.png', 'WORD/media/image1.png', 'docProps/image1.png']) {
    assertOfficeError(
      await httpReq({ urlPath: qPath('/api/files/office/asset', sharedSamples.reportDocx, `&entry=${encodeURIComponent(badEntry)}`) }),
      400, 'OFFICE_UNSAFE_ARCHIVE', `asset 非法 entry=${badEntry}`,
    );
  }

  // ZIP 炸弹：2 MiB 空白 XML 压缩后 ~2 KiB，比值 ~1000:1 > 100:1 -> 400 OFFICE_ZIP_BOMB
  const bombXml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${' '.repeat(2 * 1024 * 1024)}</w:t></w:r></w:p></w:body></w:document>`;
  const compBomb = zlib.deflateRawSync(Buffer.from(bombXml, 'utf8'), { level: 9 });
  assert.ok(bombXml.length / Math.max(compBomb.length, 1024) > 100, '夹具自身必须满足实测压缩比 > 100:1');
  const bombDocx = writeFileEnsure(
    path.join(apiScratchDir, 'zip-bomb.docx'),
    buildDocx({ documentXmlOverride: Buffer.from(bombXml, 'utf8') }),
  );
  assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', bombDocx) }), 400, 'OFFICE_ZIP_BOMB', '单条目 ZIP 炸弹');
});

defCase('A17', '反向与安全', 'XML 安全（XXE/非法字符/重复属性/深度超限）与零外网请求/XSS 消毒实测', async () => {
  const probe = await startLocalProbeServer();
  try {
    // 1) XXE DOCTYPE/ENTITY（docx 与 xlsx 均拒绝，且本机探针 0 命中）
    const xxeDocx = writeFileEnsure(
      path.join(apiScratchDir, 'xxe.docx'),
      buildDocx({
        documentXmlOverride: `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "${probe.baseURL}/xxe-docx">]><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>`,
      }),
    );
    assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', xxeDocx) }), 400, 'OFFICE_UNSAFE_XML', 'docx XXE');

    const xxeXlsx = writeFileEnsure(
      path.join(apiScratchDir, 'xxe.xlsx'),
      buildXlsx({
        sheets: [{
          name: 'XXE',
          sheetXml: `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "${probe.baseURL}/xxe-xlsx">]><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&xxe;</t></is></c></row></sheetData></worksheet>`,
        }],
      }),
    );
    assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/xlsx', xxeXlsx) }), 400, 'OFFICE_UNSAFE_XML', 'xlsx XXE');

    // 2) 非法控制字符、U+FFFF、重复属性、非允许处理指令、嵌套过深
    const unsafeXmls = [
      ['控制字符 0x07', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>a\x07b</w:t></w:r></w:p></w:body></w:document>'],
      ['U+FFFF 非法字符', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>a\uFFFFb</w:t></w:r></w:p></w:body></w:document>'],
      ['重复属性名', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p w:rsidR="1" w:rsidR="2"/></w:body></w:document>'],
      ['非允许处理指令', '<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="evil.xsl"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>'],
      ['超深嵌套元素', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${'<a>'.repeat(200)}x${'</a>'.repeat(200)}</w:document>`],
    ];
    for (const [label, xml] of unsafeXmls) {
      const f = writeFileEnsure(path.join(apiScratchDir, `xml-${crypto.randomBytes(3).toString('hex')}.docx`), buildDocx({ documentXmlOverride: xml }));
      assertOfficeError(await httpReq({ urlPath: qPath('/api/files/office/docx', f) }), 400, 'OFFICE_UNSAFE_XML', label);
    }

    // 3) 含外链图片指向本机探针的合法 .docx -> 200 OK 且探针 0 命中、响应不回显探针 URL
    const probeDocxObj = makeFullDocx({ externalProbeUrl: `${probe.baseURL}/should-never-fetch.png` });
    const probeDocxPath = writeFileEnsure(path.join(apiScratchDir, 'ext-probe.docx'), probeDocxObj.buf);
    const rOk = await httpReq({ urlPath: qPath('/api/files/office/docx', probeDocxPath) });
    assert.equal(rOk.status, 200, rOk.text);
    assert.equal(rOk.text.includes('should-never-fetch.png'), false, '外链图片 URL 不得出现在响应体中');
    assert.equal(probe.hits.length, 0, `服务端严禁向外部探针发起任何请求，实际命中=${JSON.stringify(probe.hits)}`);
  } finally {
    await probe.close();
  }
});

defCase('A18', '反向与安全', '内嵌位图 6 并发限流（429 OFFICE_ASSET_BUSY）与文档高并发解析背压/稳定性', async () => {
  // 构造内嵌 4.5 MiB 合法 stored BMP（< 5 MiB、1300x1200 < 4096px 且 1.56M < 16M 像素）
  const bmp45 = makeBmp(1300, 1200);
  assert.ok(bmp45.length > 4 * 1024 * 1024 && bmp45.length < 5 * 1024 * 1024);
  const busyDocx = writeFileEnsure(
    path.join(apiScratchDir, 'asset-busy.docx'),
    buildDocx({
      bodyXml: '<w:p><w:r><w:t>Asset Concurrency</w:t></w:r></w:p>',
      media: { 'word/media/stream.bmp': bmp45 },
    }),
  );
  const assetUrl = `/api/files/office/asset?path=${encodeURIComponent(busyDocx)}&entry=${encodeURIComponent('word/media/stream.bmp')}`;

  // 占满 6 个内嵌图并发连接 -> 第 7 个必须返回 429 OFFICE_ASSET_BUSY
  const holders = [];
  try {
    for (let i = 0; i < 6; i += 1) {
      holders.push(await holdSlowConnection({ urlPath: assetUrl, expectedStatuses: [200] }));
    }
    const seventh = await httpReq({ urlPath: assetUrl });
    assertOfficeError(seventh, 429, 'OFFICE_ASSET_BUSY', 'A18 第 7 个并发 asset 请求');
  } finally {
    await Promise.all(holders.map((h) => h.close()));
  }
  await new Promise((r) => setTimeout(r, 150));
  const recovered = await httpReq({ urlPath: assetUrl });
  assert.equal(recovered.status, 200, '断开内嵌图连接后应释放并发名额');
  assert.equal(recovered.body.length, bmp45.length);

  // 文档解析并发（>2 同时在途）：并发请求大型合法工作簿，只允许 200 或 429 OFFICE_PARSE_BUSY，结束后恢复 200
  const heavyDocx = writeFileEnsure(
    path.join(apiScratchDir, 'heavy-parse.docx'),
    buildDocx({
      bodyXml: Array.from({ length: 4800 }, (_, i) => `<w:p><w:r><w:t>行${i} ${'示例内容'.repeat(12)}</w:t></w:r></w:p>`).join(''),
    }),
  );
  const results = await Promise.all(
    Array.from({ length: 10 }, () => httpReq({ urlPath: qPath('/api/files/office/docx', heavyDocx), timeoutMs: 20_000 })),
  );
  for (const r of results) {
    assert.ok(r.status === 200 || r.status === 429, `并发解析仅允许 200 或 429，实际 ${r.status}: ${r.text.slice(0, 180)}`);
    if (r.status === 429) {
      assertOfficeError(r, 429, 'OFFICE_PARSE_BUSY', 'A18 并发解析 429');
    } else {
      assert.equal(r.json?.ok, true);
    }
  }
  assert.ok(results.some((r) => r.status === 200), '并发请求中至少须有正常 200 完成');
  const afterParse = await httpReq({ urlPath: qPath('/api/files/office/docx', sharedSamples.reportDocx) });
  assert.equal(afterParse.status, 200, '高并发解析结束后须立即可恢复正常 200');
});

// ---------------------------------------------------------------------------
// 执行器与 --list / --filter 支持
// ---------------------------------------------------------------------------
const selected = FILTER_RE ? cases.filter((c) => FILTER_RE.test(c.fullName)) : cases;

if (LIST_ONLY) {
  for (const c of selected) {
    console.log(`  [API] ${c.fullName}`);
  }
  process.exit(0);
}

ensureFixturesReady();

let passed = 0;
let failed = 0;
for (const c of selected) {
  const t0 = Date.now();
  try {
    await c.fn();
    passed += 1;
    console.log(`PASS ${c.fullName} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${c.fullName} (${Date.now() - t0}ms)\n  ${err?.message || err}`);
  }
}

console.log(`\n[R330-API] 总计 ${selected.length} 条：PASS ${passed} / FAIL ${failed}`);
process.exit(failed > 0 ? 1 : 0);
