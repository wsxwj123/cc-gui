#!/usr/bin/env node
// 单测:r147 K2 + K5 —— 输入法上屏 / 取消候选那一下按键,不得被当成"提交"或"关浮层"。
//
// 现象:macOS 应用跑在 WebKit 内核,输入法按 Enter 上屏时 keydown 是 key='Enter'、isComposing=false、
// keyCode=229(Chromium / WebView2 此时 key='Process')。只判 isComposing 或什么都不判的 Enter 处理器会把
// "确认候选词 / 上屏原文"当成提交:旁问半句话被发出、提问卡半截回答交给模型、半截权限规则落盘……(K2)。
// 三处带输入框的浮层,Esc 捕获监听不判输入法:组字时按 Esc 取消候选,浮层直接关闭(K5)。
// 项目标准判定:client/src/components/ChatInput.jsx 的 `e.nativeEvent?.isComposing || e.key === 'Process' || e.keyCode === 229`。
//
// 双层:
//   ① 逻辑层:共用判定 client/src/utils/imeGuard.js 真跑(React 合成事件 / 原生事件各一种写法);
//   ② 源码锚:K2 清单里每个 Enter 提交分支、K5 三处 Esc 捕获监听,都在动作之前先过共用判定。
//      清单 = 下面的 K2_CALL_SITES(审计 A2 报告 ② 表"无 / 只判 isComposing"的全部行;
//      password / number 输入框输入法不介入,按任务书不改,不在清单里)。
// Run: node tests/unit/check-r147-ime-guard.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (p) => readFileSync(root + p, 'utf8');
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${String(e && e.message || e).split('\n').join('\n      ')}`); }
};

console.log('r147 K2 / K5 输入法守卫');

// ── ① 逻辑层 ──────────────────────────────────────────────
let mod = null;
await check('共用判定模块存在(client/src/utils/imeGuard.js 导出 isImeKeydown / isImeReactKeydown)', async () => {
  mod = await import(root + 'client/src/utils/imeGuard.js');
  assert.equal(typeof mod.isImeKeydown, 'function', '缺原生事件写法 isImeKeydown');
  assert.equal(typeof mod.isImeReactKeydown, 'function', '缺 React 合成事件写法 isImeReactKeydown');
});

// 原生 KeyboardEvent(addEventListener 拿到的)
const native = (o) => ({ key: 'Enter', isComposing: false, keyCode: 13, ...o });
// React 合成事件(onKeyDown 拿到的):isComposing 只在 nativeEvent 上;key / keyCode 两边都有
const react = (o, n) => ({ key: 'Enter', keyCode: 13, ...o, nativeEvent: native({ key: o.key || 'Enter', keyCode: o.keyCode ?? 13, ...n }) });

await check('原生事件:组字中 / WebKit 上屏(keyCode 229)/ Chromium 的 Process 都算输入法按键', async () => {
  assert.ok(mod, '模块不存在');
  assert.equal(mod.isImeKeydown(native({ isComposing: true })), true, '组字中的 Enter');
  assert.equal(mod.isImeKeydown(native({ isComposing: false, keyCode: 229 })), true, 'WebKit 上屏那一下:isComposing=false、keyCode=229');
  assert.equal(mod.isImeKeydown(native({ key: 'Process', keyCode: 229 })), true, 'Chromium / WebView2:key=Process');
  assert.equal(mod.isImeKeydown(native({ key: 'Escape', isComposing: false, keyCode: 229 })), true, '取消候选的 Esc(K5)');
});

await check('原生事件:普通 Enter / Esc 不算;空事件不抛错', async () => {
  assert.ok(mod, '模块不存在');
  assert.equal(mod.isImeKeydown(native({})), false, '普通 Enter');
  assert.equal(mod.isImeKeydown(native({ key: 'Escape', keyCode: 27 })), false, '普通 Esc');
  assert.equal(mod.isImeKeydown(null), false);
  assert.equal(mod.isImeKeydown(undefined), false);
});

await check('React 合成事件:isComposing 从 nativeEvent 读;keyCode 229 / Process 也认', async () => {
  assert.ok(mod, '模块不存在');
  assert.equal(mod.isImeReactKeydown(react({}, { isComposing: true })), true, 'nativeEvent.isComposing');
  assert.equal(mod.isImeReactKeydown(react({ keyCode: 229 }, { isComposing: false })), true, 'WebKit 上屏:keyCode 229');
  assert.equal(mod.isImeReactKeydown(react({ key: 'Process', keyCode: 229 }, {})), true, 'Process');
  assert.equal(mod.isImeReactKeydown(react({}, {})), false, '普通 Enter');
  assert.equal(mod.isImeReactKeydown(null), false);
  // 合成事件上没挂 nativeEvent(防御:被手搓的事件对象)时,只看自身字段,不抛错
  assert.equal(mod.isImeReactKeydown({ key: 'Enter', keyCode: 229 }), true);
  assert.equal(mod.isImeReactKeydown({ key: 'Enter', keyCode: 13 }), false);
});

// ── ② 源码锚 ──────────────────────────────────────────────
// 从 src[openIdx] === '{' 起取到配对的 '}'(跳过字符串 / 注释里的括号)
function balancedFrom(src, openIdx) {
  assert.equal(src[openIdx], '{', 'balancedFrom 起点必须是 {');
  let depth = 0;
  for (let i = openIdx; i < src.length; i += 1) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; continue; }
    if (c === '/' && src[i + 1] === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 1; continue; }
    if (c === '"' || c === "'" || c === '`') {
      const q = c; i += 1;
      while (i < src.length && src[i] !== q) { if (src[i] === '\\') i += 1; i += 1; }
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') { depth -= 1; if (depth === 0) return src.slice(openIdx, i + 1); }
  }
  throw new Error('括号不配对');
}
const uniqueIndex = (src, anchor, from = 0) => {
  const i = src.indexOf(anchor, from);
  assert.ok(i >= 0, `锚点不在源码里(源码改了位置/文案?):${anchor}`);
  assert.equal(src.indexOf(anchor, i + 1) < 0 || from > 0, true, `锚点不唯一:${anchor}`);
  return i;
};
/**
 * 取某个输入框的 onKeyDown 处理器源码。
 *   mode 'element':锚点落在 <input / <textarea 的属性里,取包住它的那个元素;
 *   mode 'fn':锚点就是处理器函数的声明(如 `const onKeyDown = (e) =>`),取它的函数体。
 * within:锚点在文件里不唯一时,先定位到这段之后再找第一个。
 */
function keyHandler(src, { anchor, mode = 'element', within = null }) {
  const from = within ? uniqueIndex(src, within) : 0;
  const i = uniqueIndex(src, anchor, from);
  if (mode === 'fn') return balancedFrom(src, src.indexOf('{', src.indexOf('=>', i)));
  const start = Math.max(src.lastIndexOf('<input', i), src.lastIndexOf('<textarea', i));
  assert.ok(start >= 0, `锚点附近找不到输入框元素:${anchor}`);
  const k = src.indexOf('onKeyDown={', start);
  assert.ok(k >= 0 && !src.slice(start, k).includes('/>'), `这个输入框上没有 onKeyDown(锚点:${anchor})`);
  return balancedFrom(src, k + 'onKeyDown='.length);
}

// K2 清单:文件 / 用途 / 定位锚 / Enter 分支里的提交动作(守卫必须出现在动作之前)。
// 行号是 2026-10-08 fix/r146-crosstalk 上的位置,只作阅读提示;判定靠锚点。
export const K2_CALL_SITES = [
  { file: 'client/src/components/BtwWindow.jsx', what: '旁问输入框(~:251)', anchor: 'placeholder="继续旁问…（Enter 发送）"', action: 'submit()' },
  { file: 'client/src/components/PermissionPrompt.jsx', what: '提问卡「自定义回答」(~:414)', anchor: "'或自定义回答,回车提交…'", action: 'submit()' },
  { file: 'client/src/components/GoalBar.jsx', what: '目标条件编辑(~:99,原先只判 isComposing)', anchor: 'placeholder="输入新的目标条件"', action: 'saveEdit()' },
  { file: 'client/src/App.jsx', what: '顶栏会话重命名(~:207)', anchor: 'placeholder="自定义标题（留空恢复默认）"', action: 'save()' },
  { file: 'client/src/App.jsx', what: '侧栏会话重命名(~:1807)', anchor: 'placeholder="自定义标题（清空恢复默认）"', action: 'saveRename()' },
  { file: 'client/src/components/PermissionPrompt.jsx', what: 'MCP 表单卡文本框(~:641)', anchor: "type={f.type === 'number' ? 'number' : 'text'}", action: 'submit()' },
  { file: 'client/src/components/UnifiedSidebar.jsx', what: 'worktree 分支名(~:1730)', anchor: 'placeholder="分支名 (如 feature-X)"', action: 'createWorktree()' },
  { file: 'client/src/components/SettingsPanel.jsx', what: '权限规则(~:2900)', anchor: 'placeholder="如 Bash(git *) / Read(//path/**) / WebFetch(domain:example.com)"', action: 'addRule(key)' },
  { file: 'client/src/components/ChatSearch.jsx', what: '窗内检索(~:161)', anchor: 'const onKeyDown = (e) =>', mode: 'fn', action: 'go(' },
  { file: 'client/src/components/SettingsPanel.jsx', what: '称呼(~:2220)', anchor: 'type="text" maxLength={20} placeholder="未设置"', action: 'blur()' },
  { file: 'client/src/App.jsx', what: '自定义模型 ID(手机页,~:10325)', anchor: 'placeholder="自定义模型 ID…"', action: 'addCustom(v)' },
  { file: 'client/src/components/SessionSelectors.jsx', what: '自定义模型 ID(桌面弹层,~:758)', anchor: 'placeholder="自定义模型 ID..."', action: 'handleCustomSubmit()' },
  { file: 'client/src/components/ProviderPriceEditor.jsx', what: '价格行手输 model id(~:110)', anchor: 'placeholder="或手输 model id"', action: 'addRow(manual)' },
  { file: 'client/src/components/SettingsPanel.jsx', what: '环境变量值(~:2132;明文显示时输入法介入)', anchor: 'onBlur={() => saveValue(k)}', action: 'blur()' },
  { file: 'client/src/components/SettingsPanel.jsx', what: '新环境变量的值(~:2154)', anchor: 'placeholder="值" disabled={saving}', action: 'addKey()' },
  { file: 'client/src/components/SettingsPanel.jsx', what: '轻量快速模型 id(~:2576)', within: 'function SmallFastModelInput(', anchor: 'onBlur={commit}', action: 'blur()' },
  { file: 'client/src/App.jsx', what: '头像 URL / emoji(~:11120)', anchor: 'placeholder="图片 URL(https)或 emoji"', action: 'applyAvatarInput()' },
  { file: 'client/src/components/PermissionPrompt.jsx', what: '计划修改意见(⌘/Ctrl+Enter,~:217)', anchor: 'placeholder="告诉 Claude 该如何修改这份计划...（⌘/Ctrl+Enter 提交）"', action: 'submitRefine()' },
  { file: 'client/src/components/SubagentView.jsx', what: '历史子代理追问输入框(r317)', anchor: 'placeholder="向该历史子代理继续追问（保留原对话上下文，Enter 发送 / Shift+Enter 换行）…"', action: 'handleSendFollowup()' },
  { file: 'client/src/components/GitPluginInstallSection.jsx', what: 'Git 仓库插件直装 URL 输入框(r318)', anchor: 'data-testid="plugin-git-url-input"', action: 'handleInspectAndInstall()' },
  { file: 'client/src/components/SettingsPanel.jsx', what: 'MCP 参数规则构造器模式输入框(r321)', anchor: 'data-testid="mcp-param-pattern-input"', action: 'addBuilderRule()' },
  { file: 'client/src/components/SettingsPanel.jsx', what: '权限规则行内编辑输入框(r321)', anchor: 'data-testid="perm-rule-edit-input"', action: 'saveEditRule()' },
  { file: 'client/src/components/DiffViewer.jsx', what: 'Diff 行内审查批注输入框(r329)', anchor: 'placeholder="输入批注内容（Enter 保存，Esc 取消）"', action: 'saveAnnotation()' },
  { file: 'client/src/components/OfficeMediaPreview.jsx', what: 'Excel 分页跳页输入框(r330)', anchor: 'data-testid="xlsx-page-jump-input"', action: 'commitPageJump()' },
  { file: 'client/src/components/ArtifactsPanel.jsx', what: '制品抽屉本地文件预览路径输入框(r330)', anchor: 'data-testid="artifacts-local-preview-input"', action: 'submitLocalPreviewInput()' },
  { file: 'client/src/components/OnboardingWizard.jsx', what: '首启向导步骤 2 API Key 输入框(r327)', anchor: 'data-testid="onboarding-api-key-input"', action: 'handleSaveProvider()' },
  { file: 'client/src/components/OnboardingWizard.jsx', what: '首启向导步骤 2 模型名输入框(r327)', anchor: 'data-testid="onboarding-model-input"', action: 'handleSaveProvider()' },
  { file: 'client/src/App.jsx', what: '新建会话首页可选 Worktree 名称输入框(r333)', anchor: 'data-testid="home-worktree-name-input"', action: 'submit()' },
  { file: 'client/src/components/WorktreeSessionPopover.jsx', what: 'Worktree 顶栏收尾弹层本地提交说明输入框(r333)', anchor: 'data-testid="wt-session-commit-input"', action: 'submitCommit()' },
  { file: 'client/src/components/InlineCommentLayer.jsx', what: '文件与产物统一 1A 行内评论输入框(r329b)', anchor: 'data-testid="inline-comment-input"', action: 'submitAdd()' },
  { file: 'client/src/components/TunnelSection.jsx', what: '公网隧道手动强口令输入框(r335)', anchor: 'data-testid="tunnel-strong-password-input"', action: 'submitManualPassword()' },
  { file: 'client/src/components/TunnelSection.jsx', what: '公网命名隧道自定义域名输入框(r335)', anchor: 'data-testid="tunnel-named-hostname-input"', action: 'saveNamedConfig()' },
  { file: 'client/src/components/TunnelSection.jsx', what: '公网命名隧道令牌输入框(r335)', anchor: 'data-testid="tunnel-named-token-input"', action: 'saveNamedConfig()' },
  { file: 'client/src/components/RemoteHostsSection.jsx', what: '远程主机别名输入框(r335)', anchor: 'data-testid="ssh-host-alias-input"', action: 'submitForm()' },
  { file: 'client/src/components/RemoteHostsSection.jsx', what: '远程主机地址输入框(r335)', anchor: 'data-testid="ssh-host-address-input"', action: 'submitForm()' },
  { file: 'client/src/components/RemoteHostsSection.jsx', what: '远程主机用户名输入框(r335)', anchor: 'data-testid="ssh-host-username-input"', action: 'submitForm()' },
  { file: 'client/src/components/RemoteHostsSection.jsx', what: '远程主机私钥路径输入框(r335)', anchor: 'data-testid="ssh-host-identity-input"', action: 'submitForm()' },
  { file: 'client/src/components/RemoteHostsSection.jsx', what: '远程主机远端工作目录输入框(r335)', anchor: 'data-testid="ssh-host-workdir-input"', action: 'submitForm()' },
  { file: 'client/src/components/UnifiedSidebar.jsx', what: '添加工作区路径弹窗输入框(r329c)', anchor: 'placeholder="~/Desktop/my-project"', action: 'submitAddProjectDialog()' },
  { file: 'client/src/components/SkillsPanel.jsx', what: '公网 Git URL 技能导入输入框(r332)', anchor: 'data-testid="skill-git-url-input"', action: 'handleStageGitUrl()' },
  { file: 'client/src/components/SkillsPanel.jsx', what: '单文件 .md 技能手输 ID 输入框(r332)', anchor: 'data-testid="skill-inline-md-id-input"', action: 'submitInlineMdId()' },
  { file: 'client/src/components/SkillSecurityAuditModal.jsx', what: '安全体检弹窗冲突另存新 ID 输入框(r332)', anchor: 'data-testid="skill-audit-rename-input"', action: 'handleCommit()' },
  { file: 'client/src/components/SidebarUpdateControl.jsx', what: '更新浮层未安装态手动指定 claude 路径输入框(r325b)', anchor: 'placeholder="claude 可执行文件的完整路径"', action: 'switchActive(manualPath.trim())' },
  { file: 'client/src/components/BrowserToolbar.jsx', what: '统一浏览器地址栏输入框(r362)', anchor: 'data-testid="browser-address-input"', action: 'submitAddressNavigation()' },
  { file: 'client/src/components/BrowserSettingsTab.jsx', what: '浏览器设置自定义主页 URL 输入框(r362)', anchor: 'data-testid="browser-homepage-url-input"', action: 'saveCustomHomepage()' },
  { file: 'client/src/components/BrowserSettingsTab.jsx', what: '浏览器设置快捷端口名称输入框(r362)', anchor: 'data-testid="browser-quick-port-label-input"', action: 'handleAddQuickPort()' },
  { file: 'client/src/components/BrowserSettingsTab.jsx', what: '浏览器设置快捷端口号输入框(r362)', anchor: 'data-testid="browser-quick-port-number-input"', action: 'handleAddQuickPort()' },
  { file: 'client/src/components/BrowserAnnotationOverlay.jsx', what: '统一浏览器 1A 就地评论输入框(r338)', anchor: 'data-testid="browser-comment-input"', action: 'onSubmitPrimary?.()' },
  { file: 'client/src/components/WorkBrowserPanel.jsx', what: '工作浏览器侧栏安全评论输入框(r331b)', anchor: 'data-testid="mb-sidebar-comment-input"', action: 'submitSidebarComment()' },
  { file: 'client/src/components/WorkBrowserPanel.jsx', what: '工作浏览器评论行内编辑输入框(r331b)', anchor: 'data-testid="mb-edit-comment-input"', action: 'submitEditAnnotation()' },
  { file: 'client/src/components/PermissionPrompt.jsx', what: '子代理审批拒绝修改意见输入框(r344)', anchor: 'data-testid="subagent-reject-reason"', action: 'submitRejectWithReason()' },
  { file: 'client/src/components/SideBranchUi.jsx', what: '侧栏支线会话行重命名输入框(r345)', anchor: 'placeholder="自定义标题（清空恢复默认）"', action: 'saveRename()' },
  { file: 'client/src/components/ComposerContextChips.jsx', what: '输入框上下文折叠芯片说明编辑框(r347)', anchor: 'data-testid="composer-chip-note-input"', action: 'commitNoteAndClose()' },
  { file: 'client/src/components/VisualAnnotationCanvas.jsx', what: '可视化画布文字工具输入框(r347)', anchor: 'data-testid="visual-anno-text-input"', action: 'commitTextAnnotation()' },
  { file: 'client/src/components/VisualAnnotationCanvas.jsx', what: '可视化画布就地批注气泡输入框(r347)', anchor: 'data-testid="visual-anno-bubble-input"', action: 'commitBubbleNote()' },
  { file: 'client/src/components/MarkdownBlockComment.jsx', what: 'Markdown 块级内嵌评论卡输入框(r347)', anchor: 'data-testid="inline-comment-input"', action: 'submitBlockComment()' },
  { file: 'client/src/components/SettingsPanel.jsx', what: '居中悬浮设置中心跨 6 组 17 项搜索输入框(r349/r352)', anchor: 'data-testid="settings-search"', action: 'jumpFirstSearchHit()' },
  { file: 'client/src/App.jsx', what: '外观→界面首页实时天气城市输入框(r349)', anchor: 'data-testid="home-weather-city-input"', action: 'commitHomeWeatherCity()' },
  { file: 'client/src/App.jsx', what: 'Provider 左侧搜索过滤框(r352 M6)', anchor: 'data-testid="provider-search-input"', action: "setSearchQ('')", keyToken: 'Escape' },
  { file: 'client/src/App.jsx', what: 'Provider 自定义编辑表单 Esc 退出输入框(r352 M6)', within: 'function CustomProviderForm(', anchor: 'const handleFormKeyDown = (e) =>', mode: 'fn', action: 'blur?.()', keyToken: 'Escape' },
  { file: 'client/src/App.jsx', what: '新建会话首页起点分支输入框(r352 M10)', anchor: 'data-testid="home-worktree-base-input"', action: 'submit()' },
  { file: 'client/src/components/SettingsPanel.jsx', what: '设置页独立分支自动前缀输入框(r352 M10)', anchor: 'data-testid="settings-wt-prefix-input"', action: 'commitPrefix()' },
  { file: 'client/src/components/McpForm.jsx', what: 'MCP Filesystem 目录绝对路径手动输入框(r360)', anchor: 'data-testid="mcp-fs-dir-input"', action: 'addManualFsDir()' },
  { file: 'client/src/components/ChatInput.jsx', what: '对话主输入框(composer-input, r361a)', within: 'function ChatInput(', anchor: 'const handleKeyDown = (e) =>', mode: 'fn', action: 'handleSend({' },
  { file: 'client/src/components/UiSelect.jsx', what: '全站统一下拉控件键盘交互(r370)', within: 'export function UiSelect(', anchor: 'const handleKeyDown = (e) =>', mode: 'fn', action: 'commitSelect(' },
  { file: 'client/src/components/SettingsPanel.jsx', what: '输入预测增强自定义轻量模型输入框(r372)', anchor: 'data-testid="input-predict-model-input"', action: 'commitModel()' },
  { file: 'client/src/components/ControlFeedSettingsCard.jsx', what: '总控推送自定义 HTTPS 地址输入框(r377)', anchor: 'data-testid="control-feed-url-input"', action: 'handleSaveForm()' },
  { file: 'client/src/components/ControlFeedSettingsCard.jsx', what: '总控推送受信任 Ed25519 公钥输入框(r377)', anchor: 'data-testid="control-feed-pubkey-input"', action: 'handleSaveForm()' },
  { file: 'client/src/components/SubsessionProposalCard.jsx', what: '子会话建议卡标题编辑框(r366)', anchor: 'data-testid="proposal-edit-title-input"', action: 'saveEdit()' },
  { file: 'client/src/components/SubsessionProposalCard.jsx', what: '子会话建议卡指令正文编辑框 Esc 取消(r366)', anchor: 'data-testid="proposal-edit-prompt-input"', action: 'cancelEditor()', keyToken: 'Escape' },
  { file: 'client/src/components/ForkChoiceModal.jsx', what: '分叉弹窗自定义分支名称输入框(r373)', anchor: 'data-testid="fork-worktree-name-input"', action: 'submitChoice()' },
];

const GUARD_REACT = 'isImeReactKeydown(e)';
for (const site of K2_CALL_SITES) {
  await check(`K2 ${site.file.replace('client/src/', '')} · ${site.what}:Enter/Esc 处理前先过输入法判定`, async () => {
    const body = keyHandler(read(site.file), site);
    const tok = site.keyToken || 'Enter';
    assert.ok(body.includes(tok), `取到的处理器里没有 ${tok} 分支(锚点取错了?):\n${body.slice(0, 300)}`);
    const a = body.indexOf(site.action);
    assert.ok(a >= 0, `处理器里找不到提交动作 ${site.action}:\n${body.slice(0, 300)}`);
    const g = body.indexOf(GUARD_REACT);
    assert.ok(g >= 0, `缺输入法守卫:${tok} 分支没有调用共用判定 ${GUARD_REACT}\n      处理器:${body.replace(/\s+/g, ' ').slice(0, 260)}`);
    assert.ok(g < a, `守卫在提交动作之后才判(${GUARD_REACT} 应先于 ${site.action})`);
  });
}

// K5:三处带输入框的浮层,Esc 捕获监听在关闭前先过输入法判定(原生事件写法)
const K5_LISTENERS = [
  { file: 'client/src/components/AnchoredPopover.jsx', what: '锚定弹层 AnchoredPopover(模型 / Provider / UiSelect)', within: 'export function AnchoredPopover(', anchor: 'const onEsc = (e) =>', action: "onRequestCloseRef.current?.('escape')" },
  { file: 'client/src/components/SessionSelectors.jsx', what: '复合模型二级子菜单 Esc 退回一级(r325 模块 10)', within: 'export function ModelSelector(', anchor: 'const onSubmenuKey = (e) =>', action: 'closeSubmenu(' },
  { file: 'client/src/components/SettingsModalShell.jsx', what: '居中悬浮设置中心 Esc 单层退场(r349, 取代原 ProviderManagerModal)', within: 'export function SettingsModalShell(', anchor: 'const onSettingsModalKeydown = (e) =>', action: 'tryCloseRef.current?.()' },
  { file: 'client/src/components/ModelPickModal.jsx', what: '模型勾选弹窗(~:44)', anchor: 'const onKey = (e) =>', action: "setQuery('')" },
  { file: 'client/src/components/DiffViewer.jsx', what: 'Diff 行内批注编辑器 Esc 取消(r329)', anchor: 'const onEsc = (e) =>', action: 'setSelection(null)' },
  { file: 'client/src/components/OnboardingWizard.jsx', what: '首启开箱向导 Esc 关闭(r327)', anchor: 'const onEsc = (e) =>', action: 'closeRef.current?.()' },
  { file: 'client/src/components/InlineCommentLayer.jsx', what: '文件与产物行内评论框 Esc 取消(r329b)', within: 'function InlineCommentComposer(', anchor: 'const onEsc = (e) =>', action: 'onCancelRef.current?.()' },
  { file: 'client/src/components/InlineCommentLayer.jsx', what: '划选浮动评论按钮 Esc 收起(r339)', within: 'export function SelectionCommentZone(', anchor: 'const onTriggerEsc = (e) =>', action: 'setTrigger(null)' },
  { file: 'client/src/components/ChatLinkPopover.jsx', what: '网页链接二选一气泡 Esc 关闭(r339)', within: 'export function ChatLinkPopoverHost(', anchor: 'const onChatLinkPopoverEsc = (e) =>', action: 'closePopover({ restoreFocus: true })' },
  { file: 'client/src/components/SkillSecurityAuditModal.jsx', what: '技能安全体检报告弹窗 Esc 关闭(r332)', anchor: 'const onEsc = (e) =>', action: 'handleCancelRef.current?.()' },
  { file: 'client/src/components/SkillPreviewModal.jsx', what: '内置精选中文技能预览弹窗 Esc 关闭(r332)', anchor: 'const onEsc = (e) =>', action: 'onCloseRef.current?.()' },
  { file: 'client/src/components/SidebarUpdateControl.jsx', what: '移动端更新毛玻璃模态 Esc 关闭(r325b)', within: 'export function MobileUpdateModalHost(', anchor: 'const onEsc = (e) =>', action: 'closeModal()' },
  { file: 'client/src/components/BrowserAnnotationOverlay.jsx', what: '统一浏览器 1A 就地评论浮层 Esc 取消(r338)', within: 'export function BrowserCommentPopover(', anchor: 'const onEsc = (e) =>', action: 'onCloseRef.current?.()' },
  { file: 'client/src/components/BrowserToolbar.jsx', what: '统一浏览器地址栏 Esc 还原(r362)', within: 'export function BrowserToolbar(', anchor: 'const onUrlEsc = (e) =>', action: 'setAddressInput(' },
  { file: 'client/src/components/BrowserImportModal.jsx', what: '工作浏览器本机资料导入对话框 Esc 关闭(r331b)', anchor: 'const onEsc = (e) =>', action: 'onCloseRef.current?.()' },
  { file: 'client/src/components/ComposerContextChips.jsx', what: '上下文折叠芯片预览浮层 Esc 关闭(r347)', within: 'export function ComposerContextChips(', anchor: 'const onEsc = (e) =>', action: 'setOpenChipId(null)' },
  { file: 'client/src/components/MarkdownBlockComment.jsx', what: 'Markdown 块级评论卡 Esc 关闭(r347)', within: 'function MarkdownInlineCommentCard(', anchor: 'const onEsc = (e) =>', action: 'onCancelRef.current?.()' },
  { file: 'client/src/hooks/useVisualAnnotationSession.js', what: '可视化标注会话 5 级单层 Esc 退场(r347)', within: 'export function useVisualAnnotationSession(', anchor: 'const onKeyDown = (e) =>', action: 'setToolbarOpen(false)' },
  { file: 'client/src/components/GuideTour.jsx', what: '功能指引浮层 Esc 关闭与左右方向键翻页(r352 M9)', within: 'export function GuideTour(', anchor: 'const onGuideKeydown = (e) =>', action: 'onClose?.()', extraTokens: ['ArrowRight', 'ArrowLeft'] },
  { file: 'client/src/components/ChatInput.jsx', what: '会话监控向上抽屉 Esc 单层退场(r349)', within: 'function ChatInput(', anchor: 'const onDrawerEsc = (e) =>', action: 'setMonitorOpen(false)' },
  { file: 'client/src/components/SkinPanel.jsx', what: '皮肤导入与 AI 生成对话框 Esc 关闭(r359)', within: 'function SkinManagerDialog(', anchor: 'const onEsc = (e) =>', action: 'handleClose()' },
  { file: 'client/src/components/SubsessionProposalCard.jsx', what: '子会话建议批量启动汇总确认弹层 Esc 关闭(r366)', within: 'function BatchStartConfirmDialog(', anchor: 'const onEsc = (e) =>', action: 'onClose()' },
  { file: 'client/src/components/ForkChoiceModal.jsx', what: '分叉方式选择弹窗 Esc 关闭(r373)', within: 'export default function ForkChoiceModal(', anchor: 'const onEsc = (e) =>', action: 'onCloseRef.current?.()' },
  { file: 'client/src/components/WorkspaceTrustDialog.jsx', what: '信任此工作区弹窗 Esc 关闭(r373)', within: 'export default function WorkspaceTrustDialog(', anchor: 'const onKey = (e) =>', action: 'close(false)' },
];
const GUARD_NATIVE = 'isImeKeydown(e)';
for (const site of K5_LISTENERS) {
  await check(`K5 ${site.file.replace('client/src/', '')} · ${site.what}:组字中的 Esc 不关浮层`, async () => {
    const body = keyHandler(read(site.file), { ...site, mode: 'fn' });
    assert.ok(body.includes('Escape'), `取到的监听里没有 Escape(锚点取错了?):\n${body.slice(0, 300)}`);
    const a = body.indexOf(site.action);
    assert.ok(a >= 0, `监听里找不到关闭动作 ${site.action}`);
    const g = body.indexOf(GUARD_NATIVE);
    assert.ok(g >= 0, `缺输入法守卫:Esc 监听没有调用共用判定 ${GUARD_NATIVE}\n      监听:${body.replace(/\s+/g, ' ').slice(0, 260)}`);
    assert.ok(g < a, `守卫在关闭动作之后才判(${GUARD_NATIVE} 应先于 ${site.action})`);
    if (Array.isArray(site.extraTokens)) {
      for (const tok of site.extraTokens) {
        const idx = body.indexOf(tok);
        assert.ok(idx > g, `${tok} 分支必须存在且位于 ${GUARD_NATIVE} 守卫之后`);
      }
    }
  });
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
