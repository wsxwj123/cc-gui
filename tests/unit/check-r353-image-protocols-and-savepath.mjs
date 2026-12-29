#!/usr/bin/env node
// r353 W4 白盒单测：
// 1) 9 项一键生图预设（前后端同源、9 个 presetId、MJ 提示、Grok 默认模型、保留 apiKey/savePath、0 Emoji）
// 2) URL 规范化（剥 :predict/:generateContent）与安全拒收 ?/#/userinfo
// 3) 硅基流动官方域名绑定 image_size（不双发、第三方 FLUX.1 保留 size、IMAGE_DIALECTS 两元不变）+ CogView / Grok 家族白名单
// 4) Google Imagen 协议：bareModel、4 步 parameters 组装与优先级、显式非法不被 extra 掩盖、禁参考图、extractImages
// 5) 全 6 协议 sniffImageMagicMime + validateDecodedImageBuffer 魔数强校验 + openai images[] 兼容 + 优先 b64_json + 16 张截断
// 6) 跨平台（macOS / Linux / Windows）无例外 5 步 checkSavePath（零 TMPDIR 豁免、安全优先于 stat/access）
// Run: node tests/unit/check-r353-image-protocols-and-savepath.mjs

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let passed = 0;
async function runTest(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

const serverPresets = await import('../../server/utils/image-presets.js');
const clientPresets = await import('../../client/src/utils/imagePresets.js');
const {
  normalizeImageBaseURL,
  imageBaseUrlSecurityError,
  imageRequestURL,
} = await import('../../server/utils/image-url.js');
const {
  IMAGE_DIALECTS,
  sizeFieldFor,
  sizeCapFor,
} = await import('../../server/utils/image-caps.js');
const {
  IMAGE_PROTOCOLS,
  IMAGEN_ASPECT_RATIOS,
  normalizeImagenModel,
  validateAndBuildImagenParameters,
  buildImageRequest,
  extractImages,
  extractImage,
  sniffImageMagicMime,
  validateDecodedImageBuffer,
  MAX_TASK_IMAGES,
} = await import('../../server/utils/image-protocols.js');
const { checkSavePath } = await import('../../server/routes/image.js');

// ── 1. 9 项一键生图预设 ──────────────────────────────────────────────────────
await runTest('9 项一键预设前后端同源、presetId 齐全、保留 apiKey/savePath 且 0 Emoji', async () => {
  assert.strictEqual(clientPresets.IMAGE_PRESETS, serverPresets.IMAGE_PRESETS);
  assert.strictEqual(clientPresets.IMAGE_PRESET_GROUPS, serverPresets.IMAGE_PRESET_GROUPS);
  assert.equal(serverPresets.IMAGE_PRESETS.length, 9);

  const expectedIds = [
    'openai-gpt-image',
    'google-gemini-image',
    'google-imagen',
    'mj-apimart',
    'mj-proxy-compat',
    'volc-seedream',
    'zhipu-cogview',
    'siliconflow-image',
    'xai-grok-imagine',
  ];
  const actualIds = serverPresets.IMAGE_PRESETS.map((p) => p.presetId);
  for (const id of expectedIds) {
    assert.ok(actualIds.includes(id), `缺少预设: ${id}`);
  }

  const mj = serverPresets.getImagePresetById('mj-apimart');
  assert.match(mj.note, /无个人公开直连 API/, 'mj-apimart 须明注无个人公开直连 API');
  const grok = serverPresets.getImagePresetById('xai-grok-imagine');
  assert.equal(grok.model, 'grok-imagine-image-2.0');
  const seedream = serverPresets.getImagePresetById('volc-seedream');
  assert.equal(seedream.size, '2K');
  assert.equal(seedream.i2iMode, 'generations-image');

  const applied = serverPresets.applyImagePreset(
    { apiKey: 'sk-keep-me', savePath: '/Users/demo/Pictures', name: 'Old', protocol: 'openai' },
    'google-imagen',
  );
  assert.equal(applied.protocol, 'imagen');
  assert.equal(applied.size, '1:1');
  assert.equal(applied.apiKey, 'sk-keep-me', '应用预设必须保留已填 apiKey');
  assert.equal(applied.savePath, '/Users/demo/Pictures', '应用预设必须保留已填 savePath');

  const serialized = JSON.stringify(serverPresets.IMAGE_PRESETS);
  assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(serialized), '预设数据不得包含 Emoji');
});

// ── 2. URL 规范化与安全校验 ──────────────────────────────────────────────────
await runTest('normalizeImageBaseURL 剥 :predict/:generateContent 与 imageBaseUrlSecurityError 拒 ?/#/userinfo', async () => {
  assert.equal(
    normalizeImageBaseURL(' https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-generate-001:predict/ '),
    'https://generativelanguage.googleapis.com/v1beta',
  );
  assert.equal(
    normalizeImageBaseURL('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent'),
    'https://generativelanguage.googleapis.com/v1beta',
  );
  assert.equal(
    imageRequestURL('imagen', 'https://generativelanguage.googleapis.com/v1beta', 'models/imagen-4.0-generate-001'),
    'https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-generate-001:predict',
  );

  assert.equal(imageBaseUrlSecurityError('https://api.openai.com/v1'), null);
  assert.ok(imageBaseUrlSecurityError('https://api.openai.com/v1?key=abc'), '含 ?query 须拒');
  assert.ok(imageBaseUrlSecurityError('https://api.openai.com/v1#frag'), '含 #hash 须拒');
  assert.ok(imageBaseUrlSecurityError('https://user:pass@api.openai.com/v1'), '含 userinfo 须拒');
  assert.ok(imageBaseUrlSecurityError('ftp://api.openai.com/v1'), '非 http(s) 须拒');
});

// ── 3. 硅基流动主机绑定、CogView、Grok 与 IMAGE_DIALECTS 守卫 ─────────────────
await runTest('IMAGE_DIALECTS 两元不变、硅基流动绑定 image_size、第三方 FLUX.1 保留 size、CogView/Grok 白名单', async () => {
  assert.deepEqual(IMAGE_DIALECTS, ['openai', 'apimart']);
  assert.equal(sizeFieldFor('https://api.siliconflow.cn/v1'), 'image_size');
  assert.equal(sizeFieldFor('https://api.siliconflow.com/v1'), 'image_size');
  assert.equal(sizeFieldFor('https://relay.example.com/v1'), 'size');

  // 硅基流动官方域名：输出 image_size 且不双发 size
  const sfReq = buildImageRequest({
    protocol: 'openai',
    baseURL: 'https://api.siliconflow.cn/v1',
    apiKey: 'sk-sf',
    model: 'black-forest-labs/FLUX.1-schnell',
    size: '1024x1024',
  }, 'a cat');
  assert.equal(sfReq.body.image_size, '1024x1024');
  assert.equal('size' in sfReq.body, false, '硅基流动官方域名不得双发 size 与 image_size');

  // 第三方站跑 FLUX.1：保持标准 size，不得发 image_size
  const thirdReq = buildImageRequest({
    protocol: 'openai',
    baseURL: 'https://third-party.example.com/v1',
    apiKey: 'sk-3p',
    model: 'black-forest-labs/FLUX.1-schnell',
    size: '1024x1024',
  }, 'a cat');
  assert.equal(thirdReq.body.size, '1024x1024');
  assert.equal('image_size' in thirdReq.body, false, '第三方站 FLUX.1 不得改发 image_size');

  // 智谱 CogView：仅发 size，不发 n / quality
  const cogReq = buildImageRequest({
    protocol: 'openai',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: 'sk-zp',
    model: 'cogview-4',
    size: '1024x1024',
    n: 2,
    quality: 'high',
  }, 'a dragon');
  assert.equal(cogReq.body.size, '1024x1024');
  assert.equal('n' in cogReq.body, false, 'CogView 不应下发 n');
  assert.equal('quality' in cogReq.body, false, 'CogView 不应下发 quality');

  // xAI Grok Imagine：仅发 n，不主动下发像素 size
  assert.equal(sizeCapFor('openai', 'grok-imagine-image-2.0').omitSize, true);
  const grokReq = buildImageRequest({
    protocol: 'openai',
    baseURL: 'https://api.x.ai/v1',
    apiKey: 'sk-xai',
    model: 'grok-imagine-image-2.0',
    size: '1024x1024',
    n: 3,
  }, 'a rocket');
  assert.equal(grokReq.body.n, 3);
  assert.equal('size' in grokReq.body, false, 'Grok Imagine 不应主动下发像素 size');
});

// ── 4. Google Imagen 协议与 4 步参数组装 ─────────────────────────────────────
await runTest('Google Imagen 模型校验、4 步参数优先级、显式非法不被 extra 掩盖与禁参考图', async () => {
  assert.ok(IMAGE_PROTOCOLS.includes('imagen'));
  assert.deepEqual(IMAGEN_ASPECT_RATIOS, ['1:1', '3:4', '4:3', '9:16', '16:9']);

  assert.equal(normalizeImagenModel('models/imagen-4.0-generate-001'), 'imagen-4.0-generate-001');
  assert.equal(normalizeImagenModel('imagen-3.0-generate-002'), 'imagen-3.0-generate-002');
  assert.equal(normalizeImagenModel('..'), null);
  assert.equal(normalizeImagenModel('.'), null);
  assert.equal(normalizeImagenModel('imagen/../../etc'), null);
  assert.equal(normalizeImagenModel('imagen 4'), null);

  // 缺省值
  const defRes = validateAndBuildImagenParameters({});
  assert.equal(defRes.ok, true);
  assert.deepEqual(defRes.parameters, { sampleCount: 1, aspectRatio: '1:1' });

  // 显式非法基础值不可被 extra 掩盖
  for (const bad of [
    { n: 0, extra: { parameters: { sampleCount: 2 } } },
    { n: null, extra: { parameters: { sampleCount: 2 } } },
    { n: 1.5, extra: { parameters: { sampleCount: 2 } } },
    { n: 5, extra: { parameters: { sampleCount: 2 } } },
    { size: '1024x1024', extra: { parameters: { aspectRatio: '16:9' } } },
    { size: null, extra: { parameters: { aspectRatio: '16:9' } } },
    { extra: { parameters: null } },
    { extra: { parameters: ['bad'] } },
    { extra: { parameters: 'bad' } },
    { extra: { aspectRatio: '21:9' } },
    { extra: { parameters: { sampleCount: '2' } } },
  ]) {
    assert.equal(validateAndBuildImagenParameters(bad).ok, false, `非法输入须报错: ${JSON.stringify(bad)}`);
  }

  // 严格优先级：基础 < extra 顶层其余键 < extra.parameters；剔除 instances/parameters 保留键
  const built = buildImageRequest({
    protocol: 'imagen',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIza-test',
    model: 'models/imagen-4.0-generate-001',
    size: '4:3',
    n: 1,
    extra: {
      instances: [{ prompt: 'hijack' }],
      aspectRatio: '16:9',
      personGeneration: 'dont_allow',
      parameters: {
        aspectRatio: '9:16',
        sampleCount: 2,
      },
    },
  }, 'a serene lake');
  assert.equal(built.url, 'https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-generate-001:predict');
  assert.equal(built.headers['x-goog-api-key'], 'AIza-test');
  assert.deepEqual(Object.keys(built.body).sort(), ['instances', 'parameters']);
  assert.deepEqual(built.body.instances, [{ prompt: 'a serene lake' }]);
  assert.deepEqual(built.body.parameters, {
    sampleCount: 2,
    aspectRatio: '9:16',
    personGeneration: 'dont_allow',
  });

  // 含参考图直接抛错
  assert.throws(() => buildImageRequest({
    protocol: 'imagen',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIza-test',
    model: 'imagen-4.0-generate-001',
  }, 'edit', [{ mime: 'image/png', base64: 'AAAA' }]));
});

// ── 5. 魔数强校验、openai images[] 兼容、优先 b64_json 与 16 张截断 ──────────
await runTest('sniffImageMagicMime / validateDecodedImageBuffer 与 openai images[] / 16 张截断', async () => {
  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const jpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  const webpBuf = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
  const gifBuf = Buffer.from('GIF89a\x01\x00', 'ascii');
  const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
  const shortPng = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

  assert.equal(sniffImageMagicMime(pngBuf), 'image/png');
  assert.equal(sniffImageMagicMime(jpgBuf), 'image/jpeg');
  assert.equal(sniffImageMagicMime(webpBuf), 'image/webp');
  assert.equal(sniffImageMagicMime(gifBuf), 'image/gif');
  assert.equal(sniffImageMagicMime(svgBuf), null);
  assert.equal(sniffImageMagicMime(shortPng), null);

  // imagen：省略 mimeType 按魔数识别 PNG/JPEG/WebP，拒 GIF 与伪报 SVG
  assert.deepEqual(validateDecodedImageBuffer('imagen', undefined, pngBuf), { ok: true, mime: 'image/png' });
  assert.deepEqual(validateDecodedImageBuffer('imagen', undefined, webpBuf), { ok: true, mime: 'image/webp' });
  assert.equal(validateDecodedImageBuffer('imagen', undefined, gifBuf).ok, false, 'imagen 拒 GIF');
  assert.equal(validateDecodedImageBuffer('imagen', 'image/png', svgBuf).ok, false, 'imagen 拒伪报 PNG 的 SVG');
  assert.equal(validateDecodedImageBuffer('imagen', 'image/svg+xml', pngBuf).ok, false, 'imagen 显式非法 mimeType 须拒');
  assert.deepEqual(validateDecodedImageBuffer('imagen', 'image/png; charset=binary', jpgBuf), { ok: true, mime: 'image/jpeg' }, '落盘以实测魔数为准');

  // 非 imagen 协议：兼容 GIF，仍拒伪报 SVG
  assert.deepEqual(validateDecodedImageBuffer('openai', 'image/png', gifBuf), { ok: true, mime: 'image/gif' });
  assert.equal(validateDecodedImageBuffer('openai', 'image/png', svgBuf).ok, false);
  assert.equal(validateDecodedImageBuffer('gemini', 'image/png', svgBuf).ok, false);

  // openai images[] 兼容 + 同项优先 b64_json + 16 张上限截断
  const mixed = extractImages('openai', {
    images: [
      { b64_json: 'B64_FIRST', url: 'https://example.com/should-not-win.png' },
      { url: 'https://example.com/second.png' },
    ],
  });
  assert.equal(mixed.length, 2);
  assert.equal(mixed[0].base64, 'B64_FIRST');
  assert.equal(mixed[1].url, 'https://example.com/second.png');
  assert.equal(extractImage('openai', { images: [{ url: 'https://example.com/only.png' }] }).url, 'https://example.com/only.png');

  const many = Array.from({ length: 24 }, (_, i) => ({ bytesBase64Encoded: `B64_${i}` }));
  assert.equal(extractImages('imagen', { predictions: many }).length, MAX_TASK_IMAGES);
});

// ── 6. 跨平台无例外 5 步 checkSavePath ──────────────────────────────────────
await runTest('无例外 5 步 checkSavePath：Unix / macOS / Linux / Windows 全矩阵与零提前 stat', async () => {
  let ioCalls = 0;
  const countingStat = async () => { ioCalls += 1; return { isDirectory: () => true }; };
  const countingAccess = async () => { ioCalls += 1; };

  // 步骤 1：空值、相对路径、UNC、设备路径（绝不提前调 stat/access）
  for (const bad of ['', '   ', 'relative/dir', '\\\\server\\share', '//server/share', '\\\\?\\C:\\tmp', '\\\\.\\pipe\\x', '//?/tmp', '//./null']) {
    const err = await checkSavePath(bad, {
      platform: 'darwin',
      home: '/Users/alice',
      realpathNative: (p) => p,
      statFn: countingStat,
      accessFn: countingAccess,
    });
    assert.ok(err, `步骤 1 须拒收: ${bad}`);
  }
  assert.equal(ioCalls, 0, '前置安全拦截不得提前触发 stat/access');

  // 步骤 4（macOS）：大小写敏感家目录 + 系统目录 + /var 本体与敏感子树拒绝；/private/var/folders 与 /private/tmp 放行
  for (const bad of [
    '/Users/alice/.claude-gui',
    '/Users/alice/.CLAUDE-GUI/sub',
    '/Users/alice/.SSH',
    '/Users/alice/.gnupg',
    '/Users/alice/.aws/keys',
    '/',
    '/etc',
    '/private/etc',
    '/System/Library',
    '/Library/Preferences',
    '/var',
    '/private/var',
    '/var/log',
    '/private/var/run/sub',
    '/run',
    '/lib',
    '/lib64',
  ]) {
    const err = await checkSavePath(bad, {
      platform: 'darwin',
      home: '/Users/alice',
      realpathNative: (p) => p,
      statFn: countingStat,
      accessFn: countingAccess,
    });
    assert.ok(err, `macOS 须拒收: ${bad}`);
  }
  assert.equal(ioCalls, 0, '系统/敏感目录拦截必须在步骤 5 之前完成，不得提前触盘 stat/access');

  // 合法路径放行并进入步骤 5
  for (const okPath of ['/Users/alice/Pictures/gen', '/private/var/folders/ab/cd/T/out', '/private/tmp/out', '/var/tmp/out']) {
    const err = await checkSavePath(okPath, {
      platform: 'darwin',
      home: '/Users/alice',
      realpathNative: (p) => p,
      statFn: countingStat,
      accessFn: countingAccess,
    });
    assert.equal(err, null, `合法路径应放行: ${okPath} -> ${err}`);
  }
  assert.ok(ioCalls > 0);

  // Linux /var/run -> /run 软链逃逸拦截
  const linuxRunErr = await checkSavePath('/tmp/link-to-var-run', {
    platform: 'linux',
    home: '/home/bob',
    realpathNative: () => '/run',
    statFn: countingStat,
    accessFn: countingAccess,
  });
  assert.ok(linuxRunErr, 'Linux /var/run -> /run 软链逃逸须拦截');

  // Windows：解析后二次拦 \\?\UNC\ 与设备路径，允许剥离常规盘符长路径 \\?\D:\pics，拦盘符根与剥尾斜杠系统环境变量
  const winEnv = {
    SystemRoot: 'C:\\Windows\\',
    ProgramFiles: 'C:\\Program Files\\',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    ProgramData: 'C:\\ProgramData\\',
  };
  for (const bad of [
    'C:\\',
    'D:\\',
    'C:\\Windows\\System32',
    'c:\\program files\\app',
    'C:\\ProgramData\\cache',
    'C:\\Users\\bob\\.ssh',
  ]) {
    const err = await checkSavePath(bad, {
      platform: 'win32',
      home: 'C:\\Users\\bob',
      env: winEnv,
      realpathNative: (p) => p,
      statFn: async () => ({ isDirectory: () => true }),
      accessFn: async () => {},
    });
    assert.ok(err, `Windows 须拒收: ${bad}`);
  }
  // Junction 指向 \\?\UNC\evil\share
  const winUncEscape = await checkSavePath('D:\\junction', {
    platform: 'win32',
    home: 'C:\\Users\\bob',
    env: winEnv,
    realpathNative: () => '\\\\?\\UNC\\evil\\share',
    statFn: async () => ({ isDirectory: () => true }),
    accessFn: async () => {},
  });
  assert.ok(winUncEscape, 'Windows Junction 逃逸至 \\\\?\\UNC\\ 须拒');

  // 合法 Windows 常规长路径 \\?\D:\pics
  const winLongOk = await checkSavePath('D:\\pics', {
    platform: 'win32',
    home: 'C:\\Users\\bob',
    env: winEnv,
    realpathNative: () => '\\\\?\\D:\\pics',
    statFn: async () => ({ isDirectory: () => true }),
    accessFn: async () => {},
  });
  assert.equal(winLongOk, null, `Windows 常规盘符长路径应放行: ${winLongOk}`);

  // Windows env 大小写无关查找（如小写 systemroot / programfiles / programdata）
  const winLowerEnvErr = await checkSavePath('D:\\CustomWin\\System32', {
    platform: 'win32',
    home: 'C:\\Users\\bob',
    env: { systemroot: 'D:\\CustomWin\\', programfiles: 'D:\\CustomApps\\' },
    realpathNative: (p) => p,
    statFn: async () => ({ isDirectory: () => true }),
    accessFn: async () => {},
  });
  assert.ok(winLowerEnvErr, 'Windows 小写环境变量 systemroot 须被大小写无关匹配并拒收');

  // 真实文件系统测试：普通文件与指向敏感目录的软链均拒收，合法空目录放行
  const scratch = await mkdtemp(join(tmpdir(), 'cgui-r353-w4-path-'));
  try {
    const fakeHome = join(scratch, 'home');
    const sensitive = join(fakeHome, '.claude-gui');
    const goodDir = join(scratch, 'good-out');
    const regularFile = join(scratch, 'not-a-dir.txt');
    const symEscape = join(scratch, 'sym-to-sensitive');
    await mkdir(sensitive, { recursive: true });
    await mkdir(goodDir, { recursive: true });
    await writeFile(regularFile, 'hi');
    await symlink(sensitive, symEscape);

    assert.equal(await checkSavePath(goodDir, { home: fakeHome }), null);
    assert.ok(await checkSavePath(regularFile, { home: fakeHome }), '普通文件须拒收');
    assert.ok(await checkSavePath(symEscape, { home: fakeHome }), '指向 ~/.claude-gui 的软链须拒收');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

console.log(`ALL PASS check-r353-image-protocols-and-savepath (${passed} tests)`);
