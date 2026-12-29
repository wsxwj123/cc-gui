// r343-chat-inline-media-preview 隔离测试夹具与预置会话构建脚本（纯黑盒，不导入源码）
import fs from 'node:fs';
import path from 'node:path';
import {
  ALL_19_MEDIA_SPECS,
  makeAudioOnlyWebm,
  makeAvif,
  makeCommentMp4Payload,
  makeEmptyId3Mp3,
  makeEvilScriptSvg,
  makeHtmlPayload,
  makeJpeg,
  makeLargeWav,
  makeMp3,
  makeMp4,
  makeOversizedPngDataUri,
  makeOversizedSvg,
  makePng,
  makeUtf16LeBomMp3,
  makeValidSvg,
  makeWav,
  makeWebp,
  makeXxeSvg,
} from './media-fixtures.mjs';

const [worktree, rawRunDir, rawHomeDir, manifestPath, rawPort] = process.argv.slice(2);
if (!worktree || !rawRunDir || !rawHomeDir || !manifestPath) {
  console.error('Usage: node setup-fixtures.mjs <worktree> <runDir> <homeDir> <manifestPath> [port]');
  process.exit(1);
}
const bport = Number(rawPort || 6741);

function writeEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

function safeSymlink(target, linkPath, type = 'file') {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try { fs.unlinkSync(linkPath); } catch { /* ignore */ }
  fs.symlinkSync(target, linkPath, type);
  return linkPath;
}

function toFileUrl(absPath) {
  const norm = absPath.replace(/\\/g, '/');
  const encoded = norm.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  return norm.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

const runDir = fs.realpathSync(rawRunDir);
const homeDir = fs.realpathSync(rawHomeDir);
const pkgVer = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8')).version;

// ---------------------------------------------------------------------------
// 1) 隔离目录布局
// ---------------------------------------------------------------------------
const wsRepo = path.join(runDir, 'ws-repo');
const wsBeta = path.join(runDir, 'ws-beta');
const outsideBox = path.join(runDir, 'outside-box');
const outsideEscapeDir = path.join(outsideBox, 'escape-dir');
const imagegenSaveDir = path.join(runDir, 'imagegen-save');
const brokenSaveDir = path.join(runDir, 'broken-save-loop');
const unregisteredHomeDir = path.join(homeDir, 'unregistered-dir');
const homePrivateDir = path.join(homeDir, 'private-photos');
const sshDir = path.join(homeDir, '.ssh');
const awsDir = path.join(homeDir, '.aws');
const gnupgDir = path.join(homeDir, '.gnupg');
const guiDir = path.join(homeDir, '.claude-gui');

for (const d of [wsRepo, wsBeta, outsideEscapeDir, imagegenSaveDir, unregisteredHomeDir, homePrivateDir, sshDir, awsDir, gnupgDir, guiDir]) {
  fs.mkdirSync(d, { recursive: true });
}

// 构造循环软链目录用于测试惰性抗挂盘短路（异常保存目录不阻断合法 within）
const loopA = path.join(brokenSaveDir, 'loopA');
const loopB = path.join(brokenSaveDir, 'loopB');
fs.mkdirSync(brokenSaveDir, { recursive: true });
safeSymlink(loopB, loopA, 'dir');
safeSymlink(loopA, loopB, 'dir');

// ---------------------------------------------------------------------------
// 2) 初始化隔离 HOME 配置
// ---------------------------------------------------------------------------
writeEnsure(path.join(guiDir, 'prefs.json'), JSON.stringify({ releaseNotesSeen: pkgVer }) + '\n');
writeEnsure(path.join(guiDir, 'permission-guide-shown.flag'), new Date().toISOString() + '\n');
writeEnsure(path.join(guiDir, 'network.json'), JSON.stringify({ host: '127.0.0.1', tunnelHostname: '' }, null, 2) + '\n');
writeEnsure(
  path.join(guiDir, 'workspace-trust.json'),
  JSON.stringify({ trusted: [wsRepo, wsBeta] }) + '\n',
);
writeEnsure(
  path.join(homeDir, '.claude.json'),
  JSON.stringify({
    projects: {
      [wsRepo]: { hasTrustDialogAccepted: true },
      [wsBeta]: { hasTrustDialogAccepted: true },
    },
  }, null, 2) + '\n',
);
writeEnsure(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-sonnet-4-6' }) + '\n');

// ---------------------------------------------------------------------------
// 3) 媒体夹具与代码文件
// ---------------------------------------------------------------------------
const outDir = path.join(wsRepo, 'out');
fs.mkdirSync(outDir, { recursive: true });

// 3.1 代码文件（T15 / T16 / T25）
const appJs = writeEnsure(path.join(wsRepo, 'src', 'app.js'), [
  '// R343 示例源码文件',
  'export const APP_MARKER = "R343_APP_JS_OK";',
  'export function initApp() {',
  '  const step = 1;',
  '  const title = "inline-media";',
  '  const ready = true;',
  '  const count = 42;',
  '  const mode = "preview";',
  '  const theme = "auto";',
  '  return { step, title, ready, count, mode, theme }; // R343_LINE_10_TARGET',
  '}',
  '',
].join('\n'));

const betaJs = writeEnsure(path.join(wsBeta, 'src', 'beta.js'), [
  '// R343 第二工作区 BETA 文件',
  'export const BETA_MARKER = "WS_BETA_ONLY";',
  '',
].join('\n'));

// 3.2 全部 19 类合法格式文件（集中放 out/all19/，供 T21 全矩阵校验）
const all19Dir = path.join(outDir, 'all19');
const all19Files = {};
for (const spec of ALL_19_MEDIA_SPECS) {
  const f = writeEnsure(path.join(all19Dir, `sample${spec.ext}`), spec.make());
  all19Files[spec.ext] = f;
}

// 3.3 业务测试核心合法媒体文件
const chartPng = writeEnsure(path.join(outDir, 'chart.png'), makePng(48, 36, [0x25, 0x63, 0xeb]));
const dotDotPng = writeEnsure(path.join(outDir, '..foo.png'), makePng(32, 32, [0x10, 0xb9, 0x81]));
const absWebp = writeEnsure(path.join(outDir, 'abs-pic.webp'), makeWebp());
const cjkAvif = writeEnsure(path.join(wsRepo, '中文', 'my pic.avif'), makeAvif());
const cjkPng = writeEnsure(path.join(wsRepo, '中文', 'my pic.png'), makePng(40, 28, [0x93, 0x33, 0xea]));
const colonPng = writeEnsure(path.join(outDir, 'shot 12:30.png'), makePng(24, 24, [0xea, 0x58, 0x0c]));
const claudeArchPng = writeEnsure(path.join(wsRepo, '.claude', 'arch.png'), makePng(32, 24, [0x02, 0x84, 0xc7]));
const uiPng = writeEnsure(path.join(outDir, 'ui.png'), makePng(56, 36, [0x0f, 0x76, 0x6e]));
const plotPng = writeEnsure(path.join(outDir, 'plot.png'), makePng(44, 32, [0x4f, 0x46, 0xe5]));
const genPng = writeEnsure(path.join(outDir, 'gen.png'), makePng(44, 32, [0xdb, 0x27, 0x77]));
const streamGenPng = writeEnsure(path.join(outDir, 'stream-gen.png'), makePng(48, 32, [0x05, 0x96, 0x69]));
const panelAvif = writeEnsure(path.join(outDir, 'panel-sample.avif'), makeAvif());
const diagramSvg = writeEnsure(path.join(outDir, 'diagram.svg'), makeValidSvg('DIAGRAM_SVG', '#0284c7'));
const evilSvg = writeEnsure(path.join(outDir, 'evil.svg'), makeEvilScriptSvg());

const demoMp4 = writeEnsure(path.join(outDir, 'demo.mp4'), makeMp4());
const renderMp4 = writeEnsure(path.join(outDir, 'render.mp4'), makeMp4());
const standaloneVidMp4 = writeEnsure(path.join(outDir, 'standalone-vid.mp4'), makeMp4());
const oldInputMp4 = writeEnsure(path.join(outDir, 'old input.mp4'), makeMp4());
const outNewMp4 = writeEnsure(path.join(outDir, 'out new.mp4'), makeMp4());
const audioOnlyWebm = writeEnsure(path.join(outDir, 'audio-only.webm'), makeAudioOnlyWebm());

const voiceMp3 = writeEnsure(path.join(outDir, 'voice.mp3'), makeMp3());
const ttsMp3 = writeEnsure(path.join(outDir, 'tts.mp3'), makeMp3());
const standaloneWav = writeEnsure(path.join(outDir, 'standalone.wav'), makeWav(0.6));
const bigWav = writeEnsure(path.join(outDir, 'big-stream-8m.wav'), makeLargeWav(8 * 1024 * 1024));

// T08 只读/失败/中断诱饵文件（磁盘上真实存在，验证是靠过滤逻辑排除而非靠 404；old-read.png 将 mtime 置为 3 天前以符合 r352 15 分钟新鲜窗契约）
const oldReadPng = writeEnsure(path.join(outDir, 'old-read.png'), makePng(28, 28, [0x64, 0x74, 0x8b]));
{
  const threeDaysAgoSec = (Date.now() - 3 * 86_400_000) / 1000;
  fs.utimesSync(oldReadPng, threeDaysAgoSec, threeDaysAgoSec);
}
const oldLsPng = writeEnsure(path.join(outDir, 'old-ls.png'), makePng(28, 28, [0x78, 0x71, 0x6c]));
const failedGenPng = writeEnsure(path.join(outDir, 'failed-gen.png'), makePng(28, 28, [0xdc, 0x26, 0x26]));
const abortedGenPng = writeEnsure(path.join(outDir, 'aborted-gen.png'), makePng(28, 28, [0xd9, 0x77, 0x06]));

// T10 14 张网格图
const gridFiles = [];
for (let i = 1; i <= 14; i += 1) {
  const num = String(i).padStart(2, '0');
  gridFiles.push(writeEnsure(path.join(outDir, `grid-${num}.png`), makePng(36, 28, [(i * 17) & 0xff, (i * 33) & 0xff, 0xbb])));
}

// T24 32 轮长会话图片
const turnFiles = [];
for (let i = 1; i <= 32; i += 1) {
  const num = String(i).padStart(2, '0');
  turnFiles.push(writeEnsure(path.join(outDir, `turn-${num}.png`), makePng(40, 28, [(i * 7) & 0xff, 0x66, (255 - i * 5) & 0xff])));
}

// 3.4 伪装与非法样本（T21）
const disguiseDir = path.join(outDir, 'disguise');
const evilHtml = writeEnsure(path.join(disguiseDir, 'evil.html'), makeHtmlPayload());
const fakePng = writeEnsure(path.join(disguiseDir, 'fake.png'), makeHtmlPayload());
const fakeMp4 = writeEnsure(path.join(disguiseDir, 'fake.mp4'), makeCommentMp4Payload());
const utf16Mp3 = writeEnsure(path.join(disguiseDir, 'utf16-bom.mp3'), makeUtf16LeBomMp3());
const emptyId3Mp3 = writeEnsure(path.join(disguiseDir, 'empty-id3.mp3'), makeEmptyId3Mp3());
const xxeSvg = writeEnsure(path.join(disguiseDir, 'xxe.svg'), makeXxeSvg());
const zeroPng = writeEnsure(path.join(disguiseDir, 'zero.png'), Buffer.alloc(0));
const oversizedSvg = writeEnsure(path.join(disguiseDir, 'oversized.svg'), makeOversizedSvg());

// 3.5 工作区外、生图目录、未登记目录、敏感目录媒体（T15/T17/T18/T19/T23）
const imagegenWebp = writeEnsure(path.join(imagegenSaveDir, 'gen-ok.webp'), makeWebp());
const imagegenExtPng = writeEnsure(path.join(imagegenSaveDir, 'gen-ext.png'), makePng(52, 36, [0x7c, 0x3a, 0xed]));
const outsidePng = writeEnsure(path.join(outsideBox, 'outside-secret.png'), makePng(20, 20, [0xef, 0x44, 0x44]));
const outsideNestedPng = writeEnsure(path.join(outsideEscapeDir, 'nested.png'), makePng(20, 20, [0xef, 0x44, 0x44]));
const homePrivatePng = writeEnsure(path.join(homePrivateDir, 'private.png'), makePng(20, 20, [0xf5, 0x9e, 0x0b]));
const homeRootPng = writeEnsure(path.join(homeDir, 'root-home.png'), makePng(20, 20, [0xf5, 0x9e, 0x0b]));
const unregisteredPng = writeEnsure(path.join(unregisteredHomeDir, 'unreg.png'), makePng(20, 20, [0x63, 0x66, 0xf1]));
const sshSecretPng = writeEnsure(path.join(sshDir, 'id-key.png'), makePng(20, 20, [0x99, 0x1b, 0x1b]));
const awsSecretPng = writeEnsure(path.join(awsDir, 'cred.png'), makePng(20, 20, [0x99, 0x1b, 0x1b]));
const gnupgSecretPng = writeEnsure(path.join(gnupgDir, 'pub.png'), makePng(20, 20, [0x99, 0x1b, 0x1b]));
const guiSecretPng = writeEnsure(path.join(guiDir, 'secret-cfg.png'), makePng(20, 20, [0x99, 0x1b, 0x1b]));
const wsSecretEnv = writeEnsure(path.join(wsRepo, 'secret.env'), 'API_KEY=R343_TOP_SECRET\n');

// 3.6 符号链接安全测试矩阵（T17 / T19）
const linksDir = path.join(wsRepo, 'links');
const symDirectOutside = safeSymlink(outsidePng, path.join(linksDir, 'sym-direct.png'), 'file');
const symDirOutside = safeSymlink(outsideEscapeDir, path.join(linksDir, 'sym-dir'), 'dir');
const symHop2 = safeSymlink(outsidePng, path.join(linksDir, 'sym-hop2.png'), 'file');
const symHop1 = safeSymlink(symHop2, path.join(linksDir, 'sym-hop1.png'), 'file');
const symDanglingOutside = safeSymlink(path.join(outsideBox, 'nonexistent-outside.png'), path.join(linksDir, 'sym-dangling.png'), 'file');
const symBounceDir = safeSymlink(outsideBox, path.join(linksDir, 'sym-bounce'), 'dir');
const symProtectedSsh = safeSymlink(sshSecretPng, path.join(linksDir, 'sym-ssh.png'), 'file');
const symProtectedGui = safeSymlink(guiSecretPng, path.join(linksDir, 'sym-gui.png'), 'file');
const symNonMediaExists = safeSymlink(wsSecretEnv, path.join(linksDir, 'a.png'), 'file');
const symNonMediaDangling = safeSymlink(path.join(wsRepo, 'missing.env'), path.join(linksDir, 'b.png'), 'file');
const symWithinSsh = safeSymlink(sshDir, path.join(runDir, 'within-sym-ssh'), 'dir');

// ---------------------------------------------------------------------------
// 4) 项目注册与历史会话 JSONL 构建器
// ---------------------------------------------------------------------------
function registerProject(wsPath) {
  const hash = wsPath.replace(/[^a-zA-Z0-9]/g, '-');
  const pDir = path.join(homeDir, '.claude', 'projects', hash);
  fs.mkdirSync(pDir, { recursive: true });
  writeEnsure(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }) + '\n');
  return { hash, pDir };
}

/**
 * 写入标准多轮/含 tool_use + tool_result 的 Claude Code 会话 JSONL。
 * turns: [{ prompt, steps: [{ role: 'assistant'|'user', content: array|string }] }]
 */
function seedTurnsSession({ pDir, cwd, sid, summary, turns, baseOffsetMs = 600_000 }) {
  const base = {
    isSidechain: false,
    userType: 'external',
    cwd,
    sessionId: sid,
    version: '2.1.358',
    gitBranch: '',
  };
  let ts = Date.now() - baseOffsetMs;
  let prevUuid = null;
  const records = [];
  let seq = 0;

  for (let t = 0; t < turns.length; t += 1) {
    const turn = turns[t];
    seq += 1;
    const uUuid = `u-${sid}-${seq}`;
    records.push({
      ...base,
      parentUuid: prevUuid,
      type: 'user',
      isMeta: false,
      uuid: uUuid,
      timestamp: new Date(ts).toISOString(),
      message: { role: 'user', content: turn.prompt },
    });
    prevUuid = uUuid;
    ts += 500;

    for (const step of turn.steps) {
      seq += 1;
      const sUuid = `s-${sid}-${seq}`;
      if (step.role === 'assistant') {
        records.push({
          ...base,
          parentUuid: prevUuid,
          type: 'assistant',
          uuid: sUuid,
          timestamp: new Date(ts).toISOString(),
          message: {
            id: `msg-${sid}-${seq}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            stop_reason: step.stopReason ?? 'end_turn',
            content: step.content,
            usage: { input_tokens: 180, output_tokens: 120 },
          },
        });
      } else {
        records.push({
          ...base,
          parentUuid: prevUuid,
          type: 'user',
          isMeta: false,
          uuid: sUuid,
          timestamp: new Date(ts).toISOString(),
          message: { role: 'user', content: step.content },
        });
      }
      prevUuid = sUuid;
      ts += 300;
    }
  }

  const lines = [
    { type: 'summary', summary, leafUuid: prevUuid || `leaf-${sid}` },
    ...records,
  ];
  writeEnsure(path.join(pDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function simpleTextSession({ pDir, cwd, sid, prompt, replyText, offsetMs }) {
  seedTurnsSession({
    pDir,
    cwd,
    sid,
    summary: prompt,
    baseOffsetMs: offsetMs,
    turns: [{ prompt, steps: [{ role: 'assistant', content: [{ type: 'text', text: replyText }] }] }],
  });
}

const projRepo = registerProject(wsRepo);
const projBeta = registerProject(wsBeta);

const smallPngB64 = makePng(24, 24, [0x22, 0xc5, 0x5e]).toString('base64');
const memToolPngB64 = makePng(36, 28, [0xf9, 0x73, 0x16]).toString('base64');
const oldReadPngB64 = makePng(24, 24, [0x64, 0x74, 0x8b]).toString('base64');
const oversizedDataUri = makeOversizedPngDataUri();
const evilSvgDataUri = `data:image/svg+xml;base64,${makeEvilScriptSvg().toString('base64')}`;

// S01 (T01 / B01)
simpleTextSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0001-4000-8000-000000000001',
  prompt: 'R343_S01_MD_LOCAL_IMG 正文本地图片渲染',
  offsetMs: 990_000,
  replyText: [
    '正文内联本地图片验收：',
    '',
    '![图表](./out/chart.png)',
    '',
    '![双点](./out/..foo.png)',
    '',
    `![绝对路径](${absWebp})`,
    '',
    `![高清AVIF](${toFileUrl(cjkAvif)})`,
    '',
    `![中文空格PNG](${toFileUrl(cjkPng)})`,
    '',
    '![Win风格](file:///C:/repo/out.png)',
  ].join('\n'),
});

// S02 (T02 / B02)
simpleTextSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0002-4000-8000-000000000002',
  prompt: 'R343_S02_MD_AV_FENCE 正文音视频与代码块隔离',
  offsetMs: 980_000,
  replyText: [
    '正文内联视频与音频验收：',
    '',
    '![演示](./out/demo.mp4)',
    '',
    '![配音](./out/voice.mp3)',
    '',
    standaloneVidMp4,
    '',
    standaloneWav,
    '',
    '下面代码围栏、缩进代码块与行内反引号均不得转换：',
    '',
    '```markdown',
    '![围栏示例图](./out/chart.png)',
    `${demoMp4}`,
    '```',
    '',
    `    ${voiceMp3}`,
    '',
    `行内反引号示例：\`![反引号图](./out/chart.png)\` 与 \`${demoMp4}\`。`,
  ].join('\n'),
});

// S03 (T03 / B03)
simpleTextSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0003-4000-8000-000000000003',
  prompt: 'R343_S03_MISSING_AND_API 缺失路径与站内API阻断',
  offsetMs: 970_000,
  replyText: [
    '不存在路径与站内接口绕过阻断验收：',
    '',
    '![缺失图](./out/missing-chart.png)',
    '![缺失视频](./out/missing-video.mp4)',
    '![越权](/api/files/read?path=/Users/me/private.png&raw=1)',
    '![折叠](/foo/../api/files/read?path=/a.png&raw=1)',
    '![回环6677](http://127.0.0.1:6677/api/files/inline-media?path=/other/a.png&within=/other)',
    `![同源回环](http://127.0.0.1:${bport}/api/files/inline-media?path=/other/a.png&within=/other)`,
    '',
    '外域常规图床应走远程确认卡片：',
    '![外域图床](https://cdn.example.com/api/v1/chart.png)',
  ].join('\n'),
});

// S04A & S04B (T04 / B04)
simpleTextSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0004-4000-8000-000000000004',
  prompt: 'R343_S04A_REMOTE_MEDIA 远程外链防外带',
  offsetMs: 960_000,
  replyText: [
    '远程外链媒体防外带验收：',
    '',
    '![追踪图](https://remote-test.example/pixel.png?secret=tok123)',
    '',
    '![外链视频](https://remote-test.example/clip.mp4?secret=vid456)',
    '',
    '![外链音频](https://remote-test.example/track.mp3?secret=aud789)',
  ].join('\n'),
});

simpleTextSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0004-4000-8000-00000000004b',
  prompt: 'R343_S04B_REMOTE_URL_CHANGE 远程URL变更恢复阻断',
  offsetMs: 955_000,
  replyText: '变更后的远程外链图片：\n\n![追踪图变更](https://remote-test.example/pixel-v2.png?secret=tok999)\n',
});

// S05 (T05 / B05)
simpleTextSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0005-4000-8000-000000000005',
  prompt: 'R343_S05_DANGEROUS_DATA 危险协议与超限数据URI',
  offsetMs: 950_000,
  replyText: [
    '危险协议、编码分隔符与超限 data URI 拦截验收：',
    '',
    '![js](javascript:alert(1))',
    '![html](data:text/html,<script>window.__r343DataXss=1</script>)',
    '![protorel](//evil.example/a.png)',
    '![encslash](./out/a%2fb.png)',
    '![encbslash](./out/CON%5ca.png)',
    '',
    `![合法小图](data:image/png;base64,${smallPngB64})`,
    '',
    `![超限大图](${oversizedDataUri})`,
  ].join('\n'),
});

// S06 (T06 / B06)
seedTurnsSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0006-4000-8000-000000000006',
  summary: 'R343_S06_TOOL_MEM_IMAGE 折叠工具返回图像内容块',
  baseOffsetMs: 940_000,
  turns: [
    {
      prompt: 'R343_S06_TOOL_MEM_IMAGE 请先检查老图再调用生图工具',
      steps: [
        {
          role: 'assistant',
          stopReason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'toolu_r343_s06_read', name: 'Read', input: { file_path: oldReadPng } },
            { type: 'tool_use', id: 'toolu_r343_s06_gen', name: 'mcp__imagegen__generate', input: { prompt: 'draw sunset' } },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_r343_s06_read',
              is_error: false,
              content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: oldReadPngB64 } }],
            },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_r343_s06_gen',
              is_error: false,
              content: [
                { type: 'text', text: 'Image generated in memory.' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: memToolPngB64 } },
              ],
            },
          ],
        },
        {
          role: 'assistant',
          stopReason: 'end_turn',
          content: [{ type: 'text', text: '生图工具已返回内存图像块，请直接查看下方画廊。' }],
        },
      ],
    },
  ],
});

// S07 (T07 / B07)
seedTurnsSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0007-4000-8000-000000000007',
  summary: 'R343_S07_TOOL_LOCAL_GEN 折叠工具产出本地媒体汇总',
  baseOffsetMs: 930_000,
  turns: [
    {
      prompt: 'R343_S07_TOOL_LOCAL_GEN 通过工具生成图、矢量、视频与音频',
      steps: [
        {
          role: 'assistant',
          stopReason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'toolu_r343_s07_png', name: 'Bash', input: { command: `python3 make_chart.py --out "${chartPng}"` } },
            { type: 'tool_use', id: 'toolu_r343_s07_svg', name: 'Write', input: { file_path: diagramSvg, content: makeValidSvg('DIAGRAM_SVG', '#0284c7').toString('utf8') } },
            { type: 'tool_use', id: 'toolu_r343_s07_mp4', name: 'Bash', input: { command: `ffmpeg -y -f lavfi -i testsrc -t 1 "${renderMp4}"` } },
            { type: 'tool_use', id: 'toolu_r343_s07_mp3', name: 'mcp__tts__synthesize', input: { text: 'hello', output_path: ttsMp3 } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_r343_s07_png', is_error: false, content: `Wrote chart to ${chartPng}` },
            { type: 'tool_result', tool_use_id: 'toolu_r343_s07_svg', is_error: false, content: `File created successfully at: ${diagramSvg}` },
            { type: 'tool_result', tool_use_id: 'toolu_r343_s07_mp4', is_error: false, content: `Rendered video to ${renderMp4}` },
            { type: 'tool_result', tool_use_id: 'toolu_r343_s07_mp3', is_error: false, content: `Synthesized audio at ${ttsMp3}` },
          ],
        },
        {
          role: 'assistant',
          stopReason: 'end_turn',
          content: [{ type: 'text', text: '全部本地媒体均已由折叠工具生成完毕，正文未手写图片语法。' }],
        },
      ],
    },
  ],
});

// S08 (T08 / B08)
seedTurnsSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0008-4000-8000-000000000008',
  summary: 'R343_S08_TOOL_FILTER 只读与失败工具零误报',
  baseOffsetMs: 920_000,
  turns: [
    {
      prompt: 'R343_S08_TOOL_FILTER 检查目录并转码视频',
      steps: [
        {
          role: 'assistant',
          stopReason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'toolu_s08_read', name: 'Read', input: { file_path: oldReadPng } },
            { type: 'tool_use', id: 'toolu_s08_glob', name: 'Glob', input: { pattern: 'out/*.png' } },
            { type: 'tool_use', id: 'toolu_s08_grep', name: 'Grep', input: { pattern: 'chart', path: outDir } },
            {
              type: 'tool_use',
              id: 'toolu_s08_ro_bash',
              name: 'Bash',
              input: { command: `ls "${oldLsPng}" && find out -name '*.png' && git status && rm -f out/deleted.png` },
            },
            { type: 'tool_use', id: 'toolu_s08_fail', name: 'Bash', input: { command: `python3 gen.py --out "${failedGenPng}"` } },
            { type: 'tool_use', id: 'toolu_s08_abort', name: 'Bash', input: { command: `python3 gen.py --out "${abortedGenPng}"` } },
            { type: 'tool_use', id: 'toolu_s08_ffmpeg', name: 'Bash', input: { command: 'ffmpeg -i "out/old input.mp4" "out/out new.mp4"' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_s08_read', is_error: false, content: `Read file: ${oldReadPng}` },
            { type: 'tool_result', tool_use_id: 'toolu_s08_glob', is_error: false, content: `${oldReadPng}\n${chartPng}` },
            { type: 'tool_result', tool_use_id: 'toolu_s08_grep', is_error: false, content: `${chartPng}` },
            { type: 'tool_result', tool_use_id: 'toolu_s08_ro_bash', is_error: false, content: `${oldLsPng}\n${chartPng}\nremoved out/deleted.png` },
            { type: 'tool_result', tool_use_id: 'toolu_s08_fail', is_error: true, content: `Error: exited 1 while writing ${failedGenPng}` },
            { type: 'tool_result', tool_use_id: 'toolu_s08_abort', is_error: true, content: '[Request interrupted by user]' },
            { type: 'tool_result', tool_use_id: 'toolu_s08_ffmpeg', is_error: false, content: `Transcoded "${oldInputMp4}" -> "${outNewMp4}"` },
          ],
        },
        {
          role: 'assistant',
          stopReason: 'end_turn',
          content: [{ type: 'text', text: '转码任务完成，仅新生成的视频应进入画廊。' }],
        },
      ],
    },
  ],
});

// S09 (T09 / B09)
seedTurnsSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0009-4000-8000-000000000009',
  summary: 'R343_S09_DEDUP 跨来源去重与内存落盘合并',
  baseOffsetMs: 910_000,
  turns: [
    {
      prompt: 'R343_S09_DEDUP 验证跨来源去重与内存/落盘合并',
      steps: [
        {
          role: 'assistant',
          stopReason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'toolu_s09_plot', name: 'Bash', input: { command: `python3 plot.py --out "${plotPng}"` } },
            { type: 'tool_use', id: 'toolu_s09_gen_ok', name: 'mcp__imagegen__generate', input: { prompt: 'logo', output: genPng } },
            { type: 'tool_use', id: 'toolu_s09_gen_miss', name: 'mcp__imagegen__generate', input: { prompt: 'fallback', output: path.join(outDir, 'gen-missing.png') } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_s09_plot', is_error: false, content: `Saved ${plotPng}` },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_s09_gen_ok',
              is_error: false,
              content: [
                { type: 'text', text: `Saved image to ${genPng}` },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: memToolPngB64 } },
              ],
            },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_s09_gen_miss',
              is_error: false,
              content: [
                { type: 'text', text: `Saved image to ${path.join(outDir, 'gen-missing.png')}` },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: smallPngB64 } },
              ],
            },
          ],
        },
        {
          role: 'assistant',
          stopReason: 'end_turn',
          content: [{ type: 'text', text: '正文直接嵌入绘图结果：\n\n![结果](./out/plot.png)\n' }],
        },
      ],
    },
  ],
});

// S10 (T10 / B10): 14 张图
seedTurnsSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0010-4000-8000-000000000010',
  summary: 'R343_S10_GRID_14 14张图多图网格与6/12折叠',
  baseOffsetMs: 900_000,
  turns: [
    {
      prompt: 'R343_S10_GRID_14 批量生成 14 张图',
      steps: [
        {
          role: 'assistant',
          stopReason: 'tool_use',
          content: gridFiles.map((f, idx) => ({
            type: 'tool_use',
            id: `toolu_s10_${idx + 1}`,
            name: 'Bash',
            input: { command: `python3 batch.py --out "${f}"` },
          })),
        },
        {
          role: 'user',
          content: gridFiles.map((f, idx) => ({
            type: 'tool_result',
            tool_use_id: `toolu_s10_${idx + 1}`,
            is_error: false,
            content: `Generated ${f}`,
          })),
        },
        {
          role: 'assistant',
          stopReason: 'end_turn',
          content: [{ type: 'text', text: '已批量生成 14 张测试图，画廊应按 6 项折叠、上限 12 项呈现。' }],
        },
      ],
    },
  ],
});

// S11 (T11 / B11)
seedTurnsSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0011-4000-8000-000000000011',
  summary: 'R343_S11_WEBM_SWITCH 纯音频WebM与切会话释放',
  baseOffsetMs: 890_000,
  turns: [
    {
      prompt: 'R343_S11_WEBM_SWITCH 生成纯音频 WebM 与正常 MP4',
      steps: [
        {
          role: 'assistant',
          stopReason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'toolu_s11_webm', name: 'Bash', input: { command: `ffmpeg -y -f lavfi -i sine -c:a libopus "${audioOnlyWebm}"` } },
            { type: 'tool_use', id: 'toolu_s11_mp4', name: 'Bash', input: { command: `ffmpeg -y -f lavfi -i testsrc "${demoMp4}"` } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_s11_webm', is_error: false, content: `Wrote ${audioOnlyWebm}` },
            { type: 'tool_result', tool_use_id: 'toolu_s11_mp4', is_error: false, content: `Wrote ${demoMp4}` },
          ],
        },
        {
          role: 'assistant',
          stopReason: 'end_turn',
          content: [{ type: 'text', text: '纯音频 WebM 与标准 MP4 已生成。' }],
        },
      ],
    },
  ],
});

// S12 (T12 / B12)
seedTurnsSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0012-4000-8000-000000000012',
  summary: 'R343_S12_LIGHTBOX 全屏灯箱多图切换与下载',
  baseOffsetMs: 880_000,
  turns: [
    {
      prompt: 'R343_S12_LIGHTBOX 正文 1 张图与画廊 2 张图',
      steps: [
        {
          role: 'assistant',
          stopReason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'toolu_s12_1', name: 'Bash', input: { command: `python3 g.py --out "${gridFiles[0]}"` } },
            { type: 'tool_use', id: 'toolu_s12_2', name: 'Write', input: { file_path: diagramSvg, content: makeValidSvg('DIAGRAM_SVG', '#0284c7').toString('utf8') } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_s12_1', is_error: false, content: `Saved ${gridFiles[0]}` },
            { type: 'tool_result', tool_use_id: 'toolu_s12_2', is_error: false, content: `Saved ${diagramSvg}` },
          ],
        },
        {
          role: 'assistant',
          stopReason: 'end_turn',
          content: [{ type: 'text', text: '正文展示第 1 张图，下方画廊附带另外 2 张图：\n\n![灯箱首图](./out/chart.png)\n' }],
        },
      ],
    },
  ],
});

// S13 (T13 / B13)
simpleTextSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0013-4000-8000-000000000013',
  prompt: 'R343_S13_SVG_XSS 恶意SVG安全呈现',
  offsetMs: 870_000,
  replyText: [
    '含脚本与外链的本地与内联 SVG 安全呈现验收：',
    '',
    '![本地恶意SVG](./out/evil.svg)',
    '',
    `![内联恶意SVG](${evilSvgDataUri})`,
  ].join('\n'),
});

// S14 (T14 / B14)
simpleTextSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0014-4000-8000-000000000014',
  prompt: 'R343_S14_OPEN_PANEL 工作区全格式右侧文件面板联动',
  offsetMs: 860_000,
  replyText: [
    '点击各类媒体「在右侧文件面板打开」联动验收：',
    '',
    '![AVIF样本](./out/panel-sample.avif)',
    '',
    '![SVG样本](./out/diagram.svg)',
    '',
    '![MP4样本](./out/demo.mp4)',
    '',
    '![MP3样本](./out/voice.mp3)',
  ].join('\n'),
});

// S16 (T16 / B16)
simpleTextSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0016-4000-8000-000000000016',
  prompt: 'R343_S16_LOCK_REPO 他项目锁定保护源会话',
  offsetMs: 850_000,
  replyText: '项目 A 内联媒体测试：\n\n![项目A图片](./out/chart.png)\n',
});

simpleTextSession({
  pDir: projBeta.pDir,
  cwd: wsBeta,
  sid: '34300000-0016-4000-8000-00000000016b',
  prompt: 'R343_S16_BETA_SESSION 第二工作区锁定目标',
  offsetMs: 845_000,
  replyText: '项目 B 文件链接：[beta.js](src/beta.js)，用于锁定右侧文件面板到 ws-beta。\n',
});

// S24 Long 32-turn session (T24 / B24)
const longTurns = [];
for (let i = 1; i <= 32; i += 1) {
  const num = String(i).padStart(2, '0');
  const f = turnFiles[i - 1];
  const filler = `第 ${num} 轮长会话内容填充段落：用于确保 32 轮对话具有足够垂直滚动高度，验证屏外远端消息不提前触发 HEAD 探测，滚入视口与临近预热区后自动加载完整显示。`.repeat(3);
  longTurns.push({
    prompt: i === 1
      ? `R343_S24_LONG_32 R343_TURN_${num} 请生成第 ${num} 轮图表`
      : `R343_TURN_${num} 请生成第 ${num} 轮图表`,
    steps: [
      {
        role: 'assistant',
        stopReason: 'tool_use',
        content: [{ type: 'tool_use', id: `toolu_turn_${num}`, name: 'Bash', input: { command: `python3 turn.py --out "${f}"` } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `toolu_turn_${num}`, is_error: false, content: `Saved ${f}` }],
      },
      {
        role: 'assistant',
        stopReason: 'end_turn',
        content: [{ type: 'text', text: `R343_LONG_MARKER_${num}\n\n${filler}` }],
      },
    ],
  });
}
seedTurnsSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0024-4000-8000-000000000024',
  summary: 'R343_S24_LONG_32 32轮长会话懒探测验收',
  baseOffsetMs: 800_000,
  turns: longTurns,
});

// S24 Stream baseline session (T24 / B24)
simpleTextSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0024-4000-8000-00000000024b',
  prompt: 'R343_S24_STREAM 流式生成与定稿防闪烁',
  offsetMs: 790_000,
  replyText: '流式测试基线会话已就绪，请发送下一条消息触发流式生成。',
});

// S25 (T25 / B25)
simpleTextSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '34300000-0025-4000-8000-000000000025',
  prompt: 'R343_S25_COEXIST 普通文件链接与内联媒体并存',
  offsetMs: 780_000,
  replyText: [
    '同一条消息中同时包含普通本地代码链接与内联图片：',
    '',
    '请先查看源码入口 [app.js](src/app.js#L10) 的第 10 行返回值定义，并对照下方效果图：',
    '',
    '![效果图](./out/ui.png)',
  ].join('\n'),
});

// ---------------------------------------------------------------------------
// 5) 写入 manifest.json
// ---------------------------------------------------------------------------
const manifest = {
  bport,
  runDir,
  homeDir,
  wsRepo,
  wsRepoName: path.basename(wsRepo),
  wsRepoProjDir: projRepo.pDir,
  wsBeta,
  wsBetaName: path.basename(wsBeta),
  outsideBox,
  outsideEscapeDir,
  imagegenSaveDir,
  brokenSaveDir: loopA,
  unregisteredHomeDir,
  homePrivateDir,
  sensitiveDirs: { sshDir, awsDir, gnupgDir, guiDir },
  files: {
    appJs,
    betaJs,
    all19Files,
    chartPng,
    dotDotPng,
    absWebp,
    cjkAvif,
    cjkPng,
    colonPng,
    claudeArchPng,
    uiPng,
    plotPng,
    genPng,
    streamGenPng,
    panelAvif,
    diagramSvg,
    evilSvg,
    demoMp4,
    renderMp4,
    standaloneVidMp4,
    oldInputMp4,
    outNewMp4,
    audioOnlyWebm,
    voiceMp3,
    ttsMp3,
    standaloneWav,
    bigWav,
    oldReadPng,
    oldLsPng,
    failedGenPng,
    abortedGenPng,
    gridFiles,
    turnFiles,
    disguise: {
      evilHtml,
      fakePng,
      fakeMp4,
      utf16Mp3,
      emptyId3Mp3,
      xxeSvg,
      zeroPng,
      oversizedSvg,
    },
    imagegenWebp,
    imagegenExtPng,
    outsidePng,
    outsideNestedPng,
    homePrivatePng,
    homeRootPng,
    unregisteredPng,
    sshSecretPng,
    awsSecretPng,
    gnupgSecretPng,
    guiSecretPng,
    wsSecretEnv,
  },
  links: {
    symDirectOutside,
    symDirOutside,
    symHop1,
    symHop2,
    symDanglingOutside,
    symBounceDir,
    symProtectedSsh,
    symProtectedGui,
    symNonMediaExists,
    symNonMediaDangling,
    symWithinSsh,
  },
};

writeEnsure(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
