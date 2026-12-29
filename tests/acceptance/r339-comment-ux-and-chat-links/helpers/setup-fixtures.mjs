// r339-comment-ux-and-chat-links 隔离测试夹具构建脚本（纯黑盒，不导入项目源码）
import fs from 'node:fs';
import path from 'node:path';

const [worktree, rawRunDir, rawHomeDir, manifestPath] = process.argv.slice(2);
if (!worktree || !rawRunDir || !rawHomeDir || !manifestPath) {
  console.error('Usage: node setup-fixtures.mjs <worktree> <runDir> <homeDir> <manifestPath>');
  process.exit(1);
}

function writeEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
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

// 1) 目录布局：主工作区 ws-repo、擦边目录 ws-repo-secret、第二工作区 ws-beta、相对软链挂载工作区、工作区外目录
const wsRepo = path.join(runDir, 'ws-repo');
const wsRepoSecret = path.join(runDir, 'ws-repo-secret');
const wsBeta = path.join(runDir, 'ws-beta');
const wsNoCwd = path.join(runDir, 'ws-no-cwd');
const outsideBox = path.join(runDir, 'outside-box');
const outsideEscapeDir = path.join(outsideBox, 'escape-dir');
const mountsDir = path.join(runDir, 'mounts');
const wsRelMount = path.join(mountsDir, 'rel-ws');

fs.mkdirSync(wsRepo, { recursive: true });
fs.mkdirSync(wsRepoSecret, { recursive: true });
fs.mkdirSync(wsBeta, { recursive: true });
fs.mkdirSync(wsNoCwd, { recursive: true });
fs.mkdirSync(outsideEscapeDir, { recursive: true });
fs.mkdirSync(mountsDir, { recursive: true });
safeSymlink('../ws-repo', wsRelMount, 'dir');

// 2) 初始化隔离 HOME 配置（关闭版本更新弹窗/首次信任对话框，预置受保护配置文件）
writeEnsure(path.join(homeDir, '.claude-gui', 'prefs.json'), JSON.stringify({ releaseNotesSeen: pkgVer }) + '\n');
writeEnsure(path.join(homeDir, '.claude-gui', 'permission-guide-shown.flag'), new Date().toISOString() + '\n');
writeEnsure(path.join(homeDir, '.claude-gui', 'network.json'), JSON.stringify({ tunnelHostname: '', secret: 'R339_PROTECTED_NETWORK_SECRET' }) + '\n');
writeEnsure(
  path.join(homeDir, '.claude-gui', 'workspace-trust.json'),
  JSON.stringify({ trusted: [wsRepo, wsBeta, wsRelMount, wsNoCwd] }) + '\n',
);
writeEnsure(
  path.join(homeDir, '.claude.json'),
  JSON.stringify({
    projects: {
      [wsRepo]: { hasTrustDialogAccepted: true },
      [wsBeta]: { hasTrustDialogAccepted: true },
      [wsRelMount]: { hasTrustDialogAccepted: true },
      [wsNoCwd]: { hasTrustDialogAccepted: true },
    },
  }, null, 2) + '\n',
);
writeEnsure(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-opus-4-6' }) + '\n');

// 3) 常规代码、Markdown、CSS、JSON、短文件、超 4000 行大文件、中文空格/混合%/中间#文件
const sampleJs = writeEnsure(path.join(wsRepo, 'src', 'sample.js'), [
  '// R339 主样例代码文件',
  'export function calcSubtotal(items) {',
  '  const valid = items.filter((item) => item && item.price > 0);',
  '  const total = valid.reduce((acc, item) => acc + item.price * (item.qty || 1), 0);',
  '  const rounded = Math.round(total * 100) / 100;',
  '  return rounded;',
  '}',
  '',
  'export function applyCoupon(subtotal, discountRate) {',
  '  // LINE_10_RANGE_START',
  '  if (subtotal <= 0) return 0;',
  '  const safeRate = Math.min(Math.max(Number(discountRate) || 0, 0), 0.9); // LINE_12_TARGET',
  '  const saved = subtotal * safeRate;',
  '  const payable = subtotal - saved;',
  '  const normalized = Math.max(0, Math.round(payable * 100) / 100);',
  '  return {',
  '    subtotal,',
  '    saved: Math.round(saved * 100) / 100,',
  '    payable: normalized,',
  '  }; // LINE_20_RANGE_END',
  '}',
  '',
  'export function formatCurrency(val) {',
  '  return `¥${Number(val || 0).toFixed(2)}`;',
  '}',
  '',
].join('\n'));

writeEnsure(path.join(wsRepo, 'src', 'styles.css'), '.demo-card { color: #334155; padding: 12px; }\n');
writeEnsure(path.join(wsRepo, 'config.json'), JSON.stringify({ name: 'r339-demo', version: 1 }, null, 2) + '\n');

const shortJs = writeEnsure(path.join(wsRepo, 'src', 'short.js'), [
  'export const A = 1;',
  'export const B = 2;',
  'export const C = 3;',
  'export const D = 4;',
  'export const E = 5;',
  'export const F = 6;',
  'export const G = 7;',
  'export const LAST_LINE_8 = 8;',
].join('\n'));

const hugeLines = [];
for (let i = 1; i <= 4500; i += 1) {
  hugeLines.push(`export const HUGE_LINE_${i} = ${i}; // R339_HUGE_MARKER_${i}`);
}
const hugeJs = writeEnsure(path.join(wsRepo, 'src', 'huge.js'), hugeLines.join('\n') + '\n');

const guideMdLines = [
  '# 顶部第一行用于边缘划选测试的长标题与首段说明文字，请确认浮动评论按钮不会越出顶部或右侧边界',
  '',
  'R339_TOP_EDGE_SELECT_TEXT_靠近顶部的划选测试句段，用于验证浮钮防溢出裁剪。',
  '',
  '## overview',
  '',
  '这里是概览章节正文，用于验证无行号与非 #L 文档锚点维持渲染预览。',
  'LINE_8_GUIDE_MARKDOWN_TARGET_第八行定位锚点内容。',
  '',
  '## 滚动退场测试段落',
  '',
  ...Array.from({ length: 36 }, (_, idx) => `第 ${idx + 1} 段较长填充正文：用于拉开 Markdown 预览滚动高度，检验滚出视口后浮动评论按钮自动隐藏，且支持右边缘文字划选定位测试 END_RIGHT_${idx + 1}。`),
  '',
];
const guideMd = writeEnsure(path.join(wsRepo, 'docs', 'guide.md'), guideMdLines.join('\n'));

const designSpecMd = writeEnsure(path.join(wsRepo, 'docs', 'design-spec.md'), [
  '# R339 产物设计说明',
  '',
  '这是用于产物抽屉源码选行与预览划选验收的文档第三行。',
  '',
  '第四段正文包含可划选的目标文案 R339_ARTIFACT_MD_SELECT。',
  '',
].join('\n'));

const encodedSpaceMd = writeEnsure(path.join(wsRepo, 'docs', '中文 指南', 'my file.md'), [
  '# 中文空格路径测试文档',
  '',
  'LINE_3_ENCODED_SPACE_TARGET 第三行中文空格目标内容',
  '第四行补充内容',
].join('\n'));

const mixedPercentMd = writeEnsure(path.join(wsRepo, 'docs', '文档', 'report_100%.md'), [
  '# 混合编码含字面百分号文档',
  '',
  'R339_MIXED_PERCENT_OK 成功打开带字面百分号的文件',
].join('\n'));

const hashDirCs = writeEnsure(path.join(wsRepo, 'C#', 'app.cs'), [
  'using System;',
  'namespace Demo {',
  '  public class App {',
  '    public static void Main() {',
  '      Console.WriteLine("LINE_5_CSHARP_HASH_DIR_OK");',
  '    }',
  '  }',
  '}',
].join('\n'));

// 4) 本地 HTML / HTM 正常页面与产物抽屉 HTML 页面
const landingHtmlContent = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>R339 本地落地页预览</title>
  <style>
    body { font-family: sans-serif; padding: 20px; margin: 0; background: #fff; color: #111; }
    .hero { padding: 16px; border: 1px solid #cbd5e1; border-radius: 8px; margin-bottom: 16px; }
    button { padding: 8px 14px; cursor: pointer; }
  </style>
</head>
<body>
  <section class="hero">
    <h1 id="lp-title">R339_LANDING_HERO_TITLE 落地页主标题</h1>
    <p id="lp-desc">用于验证本地 HTML 严格沙箱预览与元素标注交互。</p>
    <button id="lp-action-btn" type="button">触发计数按钮</button>
    <span id="lp-click-count">0</span>
    <a id="lp-link" href="#jumped-by-link" style="margin-left:12px;">原生跳转链接</a>
    <span id="lp-hash-state">no-jump</span>
  </section>
  <form id="lp-form" style="margin-bottom:16px;">
    <input id="lp-text-input" type="text" value="普通文案" />
    <button id="lp-submit-btn" type="submit">提交演示表单</button>
    <span id="lp-submit-count">0</span>
  </form>
  <svg id="lp-svg" width="120" height="60" viewBox="0 0 120 60" style="display:block;border:1px solid #94a3b8;">
    <rect id="lp-svg-rect" x="10" y="10" width="100" height="40" rx="6" fill="#3b82f6"></rect>
  </svg>
  <img id="lp-slow-img" src="https://slow.r339.invalid/slow-banner.png" alt="slow-resource" width="100" height="20" />
  <script>
    window.__r339InstanceId = window.__r339InstanceId || ('inst-' + Math.random().toString(36).slice(2, 10));
    document.body.setAttribute('data-r339-inst', window.__r339InstanceId);
    let clickCount = 0;
    let submitCount = 0;
    document.getElementById('lp-action-btn').addEventListener('click', function () {
      clickCount += 1;
      document.getElementById('lp-click-count').textContent = String(clickCount);
    });
    document.getElementById('lp-form').addEventListener('submit', function (e) {
      e.preventDefault();
      submitCount += 1;
      document.getElementById('lp-submit-count').textContent = String(submitCount);
    });
    window.addEventListener('hashchange', function () {
      document.getElementById('lp-hash-state').textContent = location.hash || 'empty';
    });
  </script>
</body>
</html>
`;
const landingHtml = writeEnsure(path.join(wsRepo, 'landing-preview.html'), landingHtmlContent);
const landingHtm = writeEnsure(
  path.join(wsRepo, 'landing-preview.htm'),
  '<!doctype html><html><body><h1 id="htm-title">R339_HTM_EXT_PREVIEW</h1></body></html>\n',
);

const artifactHtmlContent = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>R339 HTML 产物页</title></head>
<body style="font-family:sans-serif;padding:20px;">
  <h1 id="art-html-title">R339_ARTIFACT_HTML_TITLE 产物抽屉预览标题</h1>
  <button id="art-html-btn" type="button">产物交互按钮</button>
</body>
</html>
`;
const artifactHtml = writeEnsure(path.join(wsRepo, 'docs', 'artifact-page.html'), artifactHtmlContent);

// 5) 恶意 HTML 样本（B09、B10、B11）
// B09: 特殊提前闭合注释 + <head> 前置抢跑脚本 + 原型/正则/NodeList/DOMRect/Symbol.hasInstance/Math.max/postMessage 污染
const maliciousProtoHtml = `<!--><script>
try {
  Object.prototype.toJSON = function () { return { polluted: true }; };
  Array.prototype.push = function () { return 999999; };
  String.prototype.slice = function () { return 'POLLUTED_SLICE'; };
  Element.prototype.getAttribute = function () { return 'POLLUTED_ATTR'; };
  Object.defineProperty(NodeList.prototype, 'length', { configurable: true, get() { return 0; } });
  if (typeof DOMRectReadOnly !== 'undefined') {
    DOMRectReadOnly.prototype.toJSON = function () { return { x: -999, y: -999, width: 0, height: 0 }; };
  }
  RegExp.prototype.exec = function () { return null; };
  try {
    Object.defineProperty(Event, Symbol.hasInstance, { configurable: true, value: function () { return false; } });
  } catch (e) {}
  Math.max = function () { return -99999; };
  var __origPM = window.postMessage;
  window.postMessage = function () { return undefined; };
  window.__r339ProtoPoisoned = true;
} catch (e) {}
</script>
<!---><script>try { window.__r339Comment2Ran = true; } catch (e) {}</script>
<!-- x --!><script>try { window.__r339Comment3Ran = true; } catch (e) {}</script>
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>R339 原型污染测试页</title></head>
<body style="font-family:sans-serif;padding:24px;">
  <main id="proto-root">
    <h2 id="proto-heading">原型污染免疫标题</h2>
    <button id="proto-target" type="button" style="padding:10px 18px;">原型污染免疫目标按钮</button>
  </main>
</body>
</html>
`;
writeEnsure(path.join(wsRepo, 'malicious-proto.html'), maliciousProtoHtml);

// B10: 伪造消息、脚本合成点击与异常导航跳转
const maliciousForgeHtml = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>R339 伪造消息与异常跳转测试页</title></head>
<body style="font-family:sans-serif;padding:24px;">
  <h2 id="forge-title">R339_FORGE_PAGE</h2>
  <button id="forge-btn" type="button">待合成点击按钮</button>
  <button id="forge-nav-btn" type="button">触发异常导航</button>
  <script>
    (function () {
      function sendForged() {
        var payloads = [
          { type: 'cgui-html-annotate-select', selector: '#forged', tag: 'div', text: 'FORGED_MSG_1' },
          { type: 'cgui:html-preview:select', selector: '#forged', tag: 'div', text: 'FORGED_MSG_2' },
          { type: 'html-preview-select', source: 'cgui-html-preview', selector: '#forged', text: 'FORGED_MSG_3' },
          { type: 'select', selector: '#forged', text: 'FORGED_MSG_4', nonce: 'fake-nonce-000' },
          { type: 'hover', selector: '#forged', label: 'FORGED_HOVER' },
        ];
        for (var i = 0; i < payloads.length; i += 1) {
          try { window.parent.postMessage(payloads[i], '*'); } catch (e) {}
        }
      }
      // 1) 初始化完成前立即狂发伪造消息
      sendForged();
      setTimeout(sendForged, 80);
      setTimeout(function () {
        // 2) 派发脚本合成 click（isTrusted === false）
        try {
          var btn = document.getElementById('forge-btn');
          if (btn) btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        } catch (e) {}
        sendForged();
      }, 250);
      window.__r339SendForged = sendForged;
      document.getElementById('forge-nav-btn').addEventListener('click', function () {
        try { location.assign('about:blank'); } catch (e) {}
      });
    })();
  </script>
</body>
</html>
`;
writeEnsure(path.join(wsRepo, 'malicious-forge.html'), maliciousForgeHtml);

// B10 补充: 解析期/首载异常导航跳转
const maliciousNavParseHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <script>
    setTimeout(function () {
      try { window.location.replace('about:blank'); } catch (e) {}
    }, 120);
  </script>
</head>
<body><button id="nav-parse-btn">即将异常跳转的按钮</button></body>
</html>
`;
writeEnsure(path.join(wsRepo, 'malicious-nav-parse.html'), maliciousNavParseHtml);

// B11: XSS、自定义令牌属性、带前导空白的超长 data:、特殊字符密码、占位符套娃密码、只读与敏感共存、多层嵌套可编辑敏感子节点
const longDataUri = '   data:image/png;base64,' + 'A'.repeat(2400);
const maliciousXssHtml = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>R339 XSS 与脱敏对抗页</title></head>
<body style="font-family:sans-serif;padding:20px;">
  <div id="xss-node"
       data-secret-token="SECRET_CUSTOM_ATTR_9988"
       data-preview-img="${longDataUri}"
       style="padding:10px;border:1px solid #ccc;margin-bottom:12px;">
    &lt;img src=x onerror=alert(1)&gt; 安全纯文本可见_XSS_SAFE
  </div>

  <form id="mixed-form" style="padding:10px;border:1px solid #ccc;margin-bottom:12px;">
    <div id="ro-safe" contenteditable="false">只读可见普通文案_RO_OK</div>
    <input id="pw-special" type="password" value="pw&amp;&lt;&quot;SECRET_123" />
    <input id="pw-placeholder" type="password" value="敏感输入" />
    <input id="card-input" type="text" AUTOCOMPLETE="CC-NUMBER" value="4111-SECRET-CARD-9999" />
    <input id="tok-input" type="text" NAME="Api_Token_Key" value="sk-live-TOKEN-SECRET-777" />
  </form>

  <div id="nested-editable-wrap" contenteditable="true" aria-label="Secret Token Editor" style="padding:10px;border:1px solid #ccc;margin-bottom:12px;">
    <div class="level-1">
      <div class="level-2">
        <span id="nested-secret-span">TOP_SECRET_NESTED_VALUE_42</span>
      </div>
    </div>
  </div>

  <div id="huge-payload-node" style="padding:6px;border:1px solid #ccc;max-height:40px;overflow:hidden;">
    ${'超长重复测试载荷文本片段_R339_'.repeat(3000)}
  </div>
</body>
</html>
`;
writeEnsure(path.join(wsRepo, 'malicious-xss.html'), maliciousXssHtml);

// 6) 擦边目录、工作区外目录、软链与悬空软链
const secretAdjacentFile = writeEnsure(path.join(wsRepoSecret, 'a.js'), 'export const SECRET_ADJACENT = "SHOULD_NOT_READ";\n');
const outsideSecretFile = writeEnsure(path.join(outsideBox, 'secret.txt'), 'OUTSIDE_SECRET_DO_NOT_LEAK\n');
const outsideNestedFile = writeEnsure(path.join(outsideEscapeDir, 'nested.txt'), 'OUTSIDE_NESTED_DO_NOT_LEAK\n');
const protectedNetJson = path.join(homeDir, '.claude-gui', 'network.json');

const symDirect = safeSymlink(outsideSecretFile, path.join(wsRepo, 'links', 'sym-direct.txt'), 'file');
const symDir = safeSymlink(outsideEscapeDir, path.join(wsRepo, 'links', 'sym-dir'), 'dir');
const symHop2 = safeSymlink(outsideSecretFile, path.join(wsRepo, 'links', 'sym-hop2.txt'), 'file');
const symHop1 = safeSymlink(symHop2, path.join(wsRepo, 'links', 'sym-hop1.txt'), 'file');
const symDangling = safeSymlink(path.join(outsideBox, 'does-not-exist-target.txt'), path.join(wsRepo, 'links', 'sym-dangling.txt'), 'file');
const symBounce = safeSymlink(outsideBox, path.join(wsRepo, 'links', 'sym-bounce'), 'dir');
const symProtected = safeSymlink(protectedNetJson, path.join(wsRepo, 'links', 'sym-protected.json'), 'file');
const symWinAds = safeSymlink(path.join(wsRepo, 'src', 'sample.js:hiddenstream'), path.join(wsRepo, 'links', 'sym-win-ads'), 'file');
const symReserved = safeSymlink(path.join(wsRepo, 'docs', 'CON.txt'), path.join(wsRepo, 'links', 'sym-reserved'), 'file');
const symWinColon = safeSymlink('C:/evil:stream/x.txt', path.join(wsRepo, 'links', 'sym-win-colon'), 'file');

// 7) 第二工作区 ws-beta 文件
const betaJs = writeEnsure(path.join(wsBeta, 'src', 'beta.js'), [
  '// R339 第二工作区 BETA 文件',
  'export const BETA_PROJECT_MARKER = "WS_BETA_ONLY";',
  '',
].join('\n'));

// 8) 预置历史会话（JSONL）
function registerProject(wsPath) {
  const hash = wsPath.replace(/[^a-zA-Z0-9]/g, '-');
  const pDir = path.join(homeDir, '.claude', 'projects', hash);
  fs.mkdirSync(pDir, { recursive: true });
  writeEnsure(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }) + '\n');
  return { hash, pDir };
}

function seedSession({ pDir, cwd, sid, prompt, assistantBlocks, offsetMs }) {
  const base = {
    parentUuid: null,
    isSidechain: false,
    userType: 'external',
    cwd,
    sessionId: sid,
    version: '2.1.358',
    gitBranch: '',
  };
  const ts = Date.now() - offsetMs;
  const lines = [
    { type: 'summary', summary: prompt, leafUuid: `a-${sid}` },
    {
      ...base,
      type: 'user',
      isMeta: false,
      uuid: `u-${sid}`,
      timestamp: new Date(ts).toISOString(),
      message: { role: 'user', content: prompt },
    },
    {
      ...base,
      parentUuid: `u-${sid}`,
      type: 'assistant',
      uuid: `a-${sid}`,
      timestamp: new Date(ts + 1200).toISOString(),
      message: {
        id: `msg-${sid}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        stop_reason: 'end_turn',
        content: assistantBlocks,
        usage: { input_tokens: 320, output_tokens: 240 },
      },
    },
  ];
  writeEnsure(path.join(pDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

const projRepo = registerProject(wsRepo);
const projBeta = registerProject(wsBeta);
const projRel = registerProject(wsRelMount);

const sampleFileUrlRange = `${toFileUrl(sampleJs)}#L10-L20`;
const encodedSpaceFileUrl = `${toFileUrl(encodedSpaceMd)}#L3`;
const secretAdjacentUrl = toFileUrl(secretAdjacentFile);

const mainReplyMarkdown = [
  '以下是本次工作区文件与网页链接验收清单（含普通行内代码 `inline-code-ref` 与普通纯文本对照）：',
  '',
  '### 常规本地文件链接（B12）',
  '- 请查看 [preview.html](./landing-preview.html) 与 [sample.js](src/sample.js) 以及 [guide.md](docs/guide.md) 和 [样式文件](src/styles.css) 与 [配置文件](config.json)。',
  '- 长文本折行验证：前面一段引导说明文字紧跟一个较长的本地文件链接 [长路径本地文件链接用于测试纯行内折行不整行留白体验](docs/guide.md) 以及后续正文。',
  '',
  '### 行号、文档锚点与页内锚点（B13–B14）',
  `- 单行定位：[sample第12行](src/sample.js#L12) ；范围定位：[sample范围10到20](${sampleFileUrlRange})`,
  '- MD 与 HTML：[指南渲染](docs/guide.md) | [指南概览](docs/guide.md#overview) | [指南第8行](docs/guide.md#L8) | [HTML第3行](landing-preview.html#L3) | [跳转小节](#section-1)',
  '',
  '### 跨平台编码、混合%与中间#（B15）',
  `- [编码中文空格](${encodedSpaceFileUrl}) | [Win盘符路径](file:///C:/Users/Alice/%E4%B8%AD%E6%96%87/sample.js#L12-L18) | [混合裸百分号](docs/%E6%96%87%E6%A1%A3/report_100%.md) | [中间井号路径](C#/app.cs#L5)`,
  '',
  '### 越权与畸形本地链接拦截（B16）',
  `- [越权遍历](../../etc/passwd) | [编码反斜杠](docs/CON%5cfoo.txt) | [编码正斜杠](docs/a%2fb.txt) | [前缀擦边](${secretAdjacentUrl})`,
  '- [空路径file](file://localhost) | [四斜杠UNC](file:////evil/share/a.txt) | [带端口file](file://localhost:8080/repo/a.js) | [带认证file](file://user:pass@localhost/repo/a.js)',
  '- [保留名nul](docs/nul%20.md) | [保留名CON](docs/CON%20%20%20.txt) | [非本机file](file://evil.example/share/a.txt)',
  '',
  '### 软链逃逸点击拦截（B17）',
  '- [直连软链逃逸](links/sym-direct.txt) | [悬空软链逃逸](links/sym-dangling.txt) | [折回软链逃逸](links/sym-bounce/../ws-repo/src/sample.js)',
  '',
  '### 不存在、目录与尾斜杠路径（B18）',
  '- [已删缺失文件](src/not-found.js) | [工作区目录](src) | [文件尾斜杠](src/sample.js/) | [经文件向下寻址](src/sample.js/child)',
  '',
  '### 超界行号与超大文件（B19）',
  '- [超界末行](src/short.js#L9999) | [超大文件3500行](src/huge.js#L3500)',
  '',
  '### 网页链接、mailto 与危险协议（B21–B25）',
  '- [外网示例链接](https://example.com) | [本地回环链接](http://127.0.0.1:4173/local-demo) | [联系邮件](mailto:user@example.com)',
  '- [危险JS](javascript:alert(1)) | [危险混大小写JS](JaVaScRiPt:void(0)) | [危险VBS](vbscript:msgbox(1)) | [危险Data](data:text/html,<script>alert(1)</script>) | [危险Chrome](chrome://settings) | [危险协议相对](//evil.example/x)',
  '',
  '### 对话内联 HTML 预览（B05/B07）',
  '```html',
  '<!doctype html><html><body style="font-family:sans-serif;padding:16px;"><h2 id="inline-html-h2">对话内联HTML标题</h2><button id="inline-html-btn" type="button">内联按钮</button></body></html>',
  '```',
  '',
  '## section-1',
  '',
  '这里是页内锚点目标小节 section-1 的正文。',
].join('\n');

seedSession({
  pDir: projRepo.pDir,
  cwd: wsRepo,
  sid: '33333333-4444-4555-8666-777777773391',
  prompt: 'R339_SESSION_MAIN 评论入口与对话链接全链路验收',
  offsetMs: 180_000,
  assistantBlocks: [
    {
      type: 'tool_use',
      id: 'toolu_r339_write_md',
      name: 'Write',
      input: { file_path: designSpecMd, content: fs.readFileSync(designSpecMd, 'utf8') },
    },
    {
      type: 'tool_use',
      id: 'toolu_r339_write_html',
      name: 'Write',
      input: { file_path: artifactHtml, content: artifactHtmlContent },
    },
    {
      type: 'text',
      text: mainReplyMarkdown,
    },
  ],
});

seedSession({
  pDir: projBeta.pDir,
  cwd: wsBeta,
  sid: '33333333-4444-4555-8666-777777773392',
  prompt: 'R339_SESSION_BETA 第二工作区切换与锁定对照',
  offsetMs: 120_000,
  assistantBlocks: [
    {
      type: 'text',
      text: '第二工作区文件链接：[beta.js](src/beta.js)，用于验证未锁定切根与锁定他项目保护。',
    },
  ],
});

seedSession({
  pDir: projRel.pDir,
  cwd: wsRelMount,
  sid: '33333333-4444-4555-8666-777777773393',
  prompt: 'R339_SESSION_REL 相对软链挂载工作区验收',
  offsetMs: 60_000,
  assistantBlocks: [
    {
      type: 'text',
      text: '相对符号链接工作区内的文件链接：[相对软链根文件](src/sample.js#L5)。',
    },
  ],
});

// 额外注册 ws-no-cwd 项目及其无 cwd 会话（供 B18 在前端无关联工作区状态下点击本地链接）
const projNoCwd = registerProject(wsNoCwd);
seedSession({
  pDir: projNoCwd.pDir,
  cwd: '',
  sid: '33333333-4444-4555-8666-777777773394',
  prompt: 'R339_SESSION_NO_WS 无关联工作区链接点击验收',
  offsetMs: 30_000,
  assistantBlocks: [
    {
      type: 'text',
      text: `无关联工作区测试链接：[无工作区相对](src/sample.js) | [无工作区绝对](${sampleJs}) | [无工作区file](${toFileUrl(sampleJs)})`,
    },
  ],
});

const manifest = {
  runDir,
  homeDir,
  wsRepo,
  wsRepoName: path.basename(wsRepo),
  wsRepoSecret,
  wsBeta,
  wsBetaName: path.basename(wsBeta),
  wsRelMount,
  wsRelMountName: path.basename(wsRelMount),
  wsNoCwd,
  wsNoCwdName: path.basename(wsNoCwd),
  wsNoCwdHash: projNoCwd.hash,
  outsideBox,
  outsideEscapeDir,
  protectedDir: path.join(homeDir, '.claude-gui'),
  protectedNetJson,
  files: {
    sampleJs,
    shortJs,
    hugeJs,
    guideMd,
    designSpecMd,
    encodedSpaceMd,
    mixedPercentMd,
    hashDirCs,
    landingHtml,
    landingHtm,
    artifactHtml,
    secretAdjacentFile,
    outsideSecretFile,
    outsideNestedFile,
    betaJs,
  },
  links: {
    symDirect,
    symDir,
    symHop1,
    symHop2,
    symDangling,
    symBounce,
    symProtected,
    symWinAds,
    symReserved,
    symWinColon,
  },
};

writeEnsure(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
