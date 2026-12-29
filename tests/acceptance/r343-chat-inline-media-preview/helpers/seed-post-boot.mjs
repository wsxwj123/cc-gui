// 后端就绪后通过公开 HTTP 接口登记生图保存目录、上传本机附件，并补写 T15 外部目录会话 JSONL
import fs from 'node:fs';
import path from 'node:path';
import { makeJpeg } from './media-fixtures.mjs';

const [baseUrl, manifestPath] = process.argv.slice(2);
if (!baseUrl || !manifestPath) {
  console.error('Usage: node seed-post-boot.mjs <baseUrl> <manifestPath>');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

function findPaths(obj, acc = []) {
  if (Array.isArray(obj)) {
    for (const x of obj) findPaths(x, acc);
  } else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if ((k === 'path' || k === 'filePath' || k === 'savedPath') && typeof v === 'string' && v.trim()) {
        acc.push(v);
      } else {
        findPaths(v, acc);
      }
    }
  }
  return acc;
}

async function registerImageProvider(name, savePath) {
  const res = await fetch(`${baseUrl}/api/image-providers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name,
      protocol: 'openai',
      apiKey: 'sk-r343-offline-dummy-key',
      baseURL: 'http://127.0.0.1:9/v1',
      model: 'gpt-image-1',
      size: '1024x1024',
      savePath,
    }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, text, json };
}

async function uploadJpeg(filename, buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const uploadName = /[^\x20-\x7e]/.test(filename) ? encodeURIComponent(filename) : filename;
  // 按既有公开 POST /api/upload 契约：优先原始字节流，失败回退 JSON dataUrl
  const attempts = [
    {
      label: 'raw-jpeg',
      headers: {
        'Content-Type': 'image/jpeg',
        'X-Upload-Name': uploadName,
      },
      body: bytes,
    },
    {
      label: 'json-dataUrl',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}`,
        name: filename,
      }),
    },
  ];
  const failures = [];
  for (const attempt of attempts) {
    const res = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: attempt.headers,
      body: attempt.body,
    });
    const text = await res.text();
    if (res.status === 200 || res.status === 201) {
      let json = null;
      try { json = JSON.parse(text); } catch { /* ignore */ }
      const paths = findPaths(json);
      if (paths.length > 0) return paths[0];
      failures.push(`${attempt.label}: HTTP ${res.status} missing path (${text.slice(0, 200)})`);
    } else {
      failures.push(`${attempt.label}: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
  }
  throw new Error(`通过公开 POST /api/upload 上传测试附件失败: ${failures.join(' | ')}`);
}

// 1) 经公开 API 登记正常生图保存目录（供 T15 / T17）
const provOk = await registerImageProvider('r343-valid-save-dir', manifest.imagegenSaveDir);
if (provOk.status !== 200 || !provOk.json?.id) {
  throw new Error(`登记测试生图保存目录失败: HTTP ${provOk.status} ${provOk.text.slice(0, 240)}`);
}

// 2) 经公开 API 上传合法 JPEG 至本机上传附件目录（供 T15 / T17）
const uploadedJpgPath = await uploadJpeg('r343-upload-ext.jpg', makeJpeg());

// 3) 补写 T15 外部目录联动会话（R343_S15_EXTERNAL_PANEL）
const sid = '34300000-0015-4000-8000-000000000015';
const base = {
  isSidechain: false,
  userType: 'external',
  cwd: manifest.wsRepo,
  sessionId: sid,
  version: '2.1.358',
  gitBranch: '',
};
const ts = Date.now() - 855_000;
const lines = [
  { type: 'summary', summary: 'R343_S15_EXTERNAL_PANEL 外部生图与上传目录媒体右侧预览', leafUuid: `a2-${sid}` },
  {
    ...base,
    parentUuid: null,
    type: 'user',
    isMeta: false,
    uuid: `u1-${sid}`,
    timestamp: new Date(ts).toISOString(),
    message: { role: 'user', content: 'R343_S15_EXTERNAL_PANEL 展示生图保存目录与上传附件目录媒体' },
  },
  {
    ...base,
    parentUuid: `u1-${sid}`,
    type: 'assistant',
    uuid: `a1-${sid}`,
    timestamp: new Date(ts + 300).toISOString(),
    message: {
      id: `msg-a1-${sid}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      stop_reason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'toolu_s15_imggen', name: 'mcp__imagegen__generate', input: { prompt: 'banner', output: manifest.files.imagegenExtPng } },
        { type: 'tool_use', id: 'toolu_s15_upload', name: 'Bash', input: { command: `cp "${manifest.files.chartPng}" "${uploadedJpgPath}"` } },
      ],
      usage: { input_tokens: 100, output_tokens: 80 },
    },
  },
  {
    ...base,
    parentUuid: `a1-${sid}`,
    type: 'user',
    isMeta: false,
    uuid: `u2-${sid}`,
    timestamp: new Date(ts + 600).toISOString(),
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_s15_imggen', is_error: false, content: `Saved image to ${manifest.files.imagegenExtPng}` },
        { type: 'tool_result', tool_use_id: 'toolu_s15_upload', is_error: false, content: `Saved upload copy to ${uploadedJpgPath}` },
      ],
    },
  },
  {
    ...base,
    parentUuid: `u2-${sid}`,
    type: 'assistant',
    uuid: `a2-${sid}`,
    timestamp: new Date(ts + 900).toISOString(),
    message: {
      id: `msg-a2-${sid}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: '生图保存目录与本机上传附件目录的两张媒体已准备就绪，请分别在右侧文件面板打开验证。' }],
      usage: { input_tokens: 100, output_tokens: 80 },
    },
  },
];
fs.writeFileSync(
  path.join(manifest.wsRepoProjDir, `${sid}.jsonl`),
  lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
  'utf8',
);

manifest.imageProviderId = provOk.json.id;
manifest.files.uploadedJpg = uploadedJpgPath;
manifest.uploadDir = path.dirname(uploadedJpgPath);
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
