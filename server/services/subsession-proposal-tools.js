// r366: 内置非阻塞进程内 MCP 服务 ccgui-subsession（propose_subsession / dismiss_subsession_proposal）。
// 仅在普通顶层交互会话可见；零工具支线、子会话与无人值守会话不可见。
// 使用 z.object(...).passthrough() 保证未知键（如 cwd）与非法枚举均交由严格业务白名单拦截，
// 统一返回 { isError: true, content: [{ type: 'text', text: JSON.stringify({ error, message }) }] }。
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readRegularFileCappedSync } from '../utils/read-capped.js';

export const SUBSESSION_TOOLS_SERVER = 'ccgui-subsession';
export const SUBSESSION_PROPOSE_TOOL = `mcp__${SUBSESSION_TOOLS_SERVER}__propose_subsession`;
export const SUBSESSION_DISMISS_TOOL = `mcp__${SUBSESSION_TOOLS_SERVER}__dismiss_subsession_proposal`;

export const SUBSESSION_MANAGED_MCP_PATH = join(
  process.platform === 'darwin'
    ? '/Library/Application Support/ClaudeCode'
    : (process.platform === 'win32' ? 'C:\\Program Files\\ClaudeCode' : '/etc/claude-code'),
  'managed-mcp.json',
);

const MCP_JSON_MAX_BYTES = 1024 * 1024;
const POISON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const SUBSESSION_SERVER_INSTRUCTIONS = [
  '当任务适合拆分为独立后台子会话并行执行，且需要用户在界面审阅并手动点击启动时，调用 mcp__ccgui-subsession__propose_subsession 提交子会话提案卡。',
  '该工具是非阻塞的：调用后立即返回 proposal_id，不会自动启动子会话。',
  '如需撤回自己在本会话中刚提出且未被用户编辑过的待决提案，可调用 mcp__ccgui-subsession__dismiss_subsession_proposal。',
  '禁止在提案参数中传入未声明字段（如 cwd）；子会话固定归属当前母会话工作区（可选启用独立 Git Worktree）。',
].join('\n');

export const PROPOSE_TOOL_DESC = '向用户提议一条待审阅确认的后台子会话卡片（非阻塞，不自动启动）。'
  + '必填字段：title（1–120 Unicode 码点）、prompt（1–32000 Unicode 码点）。'
  + '可选字段：summary（≤600 码点，后续不可编辑）、context（"fresh"|"fork"，默认 "fresh"，与 use_worktree:true 互斥）、'
  + 'use_worktree（布尔，默认 false）、model（可用模型 ID）、effort（"low"|"medium"|"high"|"max"）、'
  + 'permission_mode（"plan"|"dontAsk"|"default"|"acceptEdits"|"auto"|"bypassPermissions"，高于母权限或不支持 auto 时自动向下钳制）。'
  + '单回合最多成功创建 5 条（撤回不退额）。禁止传入任何未声明字段。';

export const DISMISS_TOOL_DESC = '撤回当前会话中尚未被用户编辑的待决（proposed）子会话提案。'
  + '必填字段：proposal_id；可选字段：reason（≤200 Unicode 码点）。跨会话 ID 返 PROPOSAL_NOT_FOUND，已编辑返 PROPOSAL_EDITED_LOCKED。';

const realDirOf = (p) => {
  try { return realpathSync.native(p); } catch { return resolve(String(p)); }
};

const normDir = (p) => {
  let s = String(p);
  if (process.platform === 'win32') s = s.replace(/\\/g, '/');
  if (process.platform === 'win32' || process.platform === 'darwin') s = s.toLowerCase();
  return s.replace(/\/+$/, '');
};

function mcpFileDeclaresServer(file, serverName) {
  let raw;
  try {
    raw = readFileSync(file, 'utf-8');
  } catch (e) {
    return e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? 'no' : 'unreadable';
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed?.mcpServers && Object.prototype.hasOwnProperty.call(parsed.mcpServers, serverName) ? 'yes' : 'no';
  } catch {
    return 'unreadable';
  }
}

function readClaudeJsonServerDecl(serverName) {
  const file = join(homedir(), '.claude.json');
  let raw;
  try {
    raw = readFileSync(file, 'utf-8');
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') {
      return { unreadable: false, userHit: false, localDirs: [] };
    }
    return { unreadable: true, userHit: false, localDirs: [] };
  }
  try {
    const obj = JSON.parse(raw);
    const userHit = Boolean(obj?.mcpServers && Object.prototype.hasOwnProperty.call(obj.mcpServers, serverName));
    const localDirs = [];
    if (obj?.projects && typeof obj.projects === 'object' && !Array.isArray(obj.projects)) {
      for (const [k, v] of Object.entries(obj.projects)) {
        if (POISON_KEYS.has(k)) continue;
        if (v?.mcpServers && Object.prototype.hasOwnProperty.call(v.mcpServers, serverName)) {
          localDirs.push(k);
        }
      }
    }
    return { unreadable: false, userHit, localDirs };
  } catch {
    return { unreadable: true, userHit: false, localDirs: [] };
  }
}

/**
 * 同名 MCP 遮蔽检测（复用 xsession.js 同源口径）：
 * 仅当企业托管、用户/本地 ~/.claude.json、项目逐级 .mcp.json 均无同名 ccgui-subsession 声明且可读时返空数组。
 */
export function shadowingSubsessionServerScopes(cwd, { managedPath = SUBSESSION_MANAGED_MCP_PATH } = {}) {
  const scopes = [];
  const managed = mcpFileDeclaresServer(managedPath, SUBSESSION_TOOLS_SERVER);
  if (managed !== 'no') scopes.push(managed === 'yes' ? '企业托管' : '企业托管(managed-mcp.json 读不出,按有算)');

  const cj = readClaudeJsonServerDecl(SUBSESSION_TOOLS_SERVER);
  if (cj.unreadable) scopes.push('用户 / 本地(~/.claude.json 读不出,按有算)');
  if (cj.userHit) scopes.push('用户');

  if (typeof cwd !== 'string' || !cwd) return scopes;
  const here = normDir(realDirOf(cwd));
  if (cj.localDirs.some((k) => {
    const d = normDir(realDirOf(k));
    return here === d || here.startsWith(`${d}/`);
  })) {
    scopes.push('本地');
  }

  for (let dir = resolve(cwd), i = 0; i < 64; i += 1) {
    let raw = null;
    try {
      raw = readRegularFileCappedSync(join(dir, '.mcp.json'), MCP_JSON_MAX_BYTES);
    } catch (e) {
      if (e?.code !== 'ENOENT') {
        scopes.push('项目(.mcp.json 读取失败或超过上限,按有算)');
        break;
      }
    }
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          scopes.push('项目(.mcp.json 格式异常,按有算)');
          break;
        }
        if (parsed.mcpServers && Object.prototype.hasOwnProperty.call(parsed.mcpServers, SUBSESSION_TOOLS_SERVER)) {
          scopes.push('项目');
          break;
        }
      } catch {
        scopes.push('项目(.mcp.json 解析失败,按有算)');
        break;
      }
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return scopes;
}

const isKnownProposalError = (e) => (
  Boolean(e && typeof e.code === 'string' && /^PROPOSAL_[A-Z_]+$/.test(e.code) && typeof e.message === 'string' && e.message.length > 0)
);

const jsonResult = (obj, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(obj) }],
  isError: Boolean(isError),
});

async function runTool(fn, args, fallbackMsg, label) {
  try {
    const out = await fn(args);
    return jsonResult(out, false);
  } catch (e) {
    if (isKnownProposalError(e)) {
      return jsonResult({ error: e.code, message: e.message }, true);
    }
    console.warn(`[subsession-proposals] MCP ${label} 内部异常: ${e?.code || e?.name || 'Error'}`);
    return jsonResult({ error: 'PROPOSAL_UNAVAILABLE', message: fallbackMsg }, true);
  }
}

export function createSubsessionProposalToolHandlers({ propose, dismiss }) {
  if (typeof propose !== 'function' || typeof dismiss !== 'function') {
    throw new TypeError('createSubsessionProposalToolHandlers: propose / dismiss 必须是函数');
  }
  return {
    propose_subsession: (args) => runTool(propose, args, '子会话提案服务暂不可用', 'propose_subsession'),
    dismiss_subsession_proposal: (args) => runTool(dismiss, args, '撤回子会话提案失败', 'dismiss_subsession_proposal'),
  };
}

const PROPOSE_SCHEMA = z.object({
  title: z.any().optional().describe('提案标题（必填，非纯空白，1–120 码点）'),
  prompt: z.any().optional().describe('子会话完整首轮指令（必填，非纯空白，1–32000 码点）'),
  summary: z.any().optional().describe('简短摘要说明（可选，≤600 码点）'),
  context: z.any().optional().describe('上下文来源："fresh" | "fork"（默认 "fresh"）'),
  use_worktree: z.any().optional().describe('是否使用独立 Git Worktree（布尔，默认 false，与 fork 互斥）'),
  model: z.any().optional().describe('目标可用模型 ID（可选）'),
  effort: z.any().optional().describe('思考强度："low" | "medium" | "high" | "max"（可选）'),
  permission_mode: z.any().optional().describe('建议权限档位（可选，高于母权限或不支持 auto 时自动钳制）'),
}).passthrough();

const DISMISS_SCHEMA = z.object({
  proposal_id: z.any().optional().describe('要撤回的提案 ID（必填）'),
  reason: z.any().optional().describe('撤回原因说明（可选，≤200 码点）'),
}).passthrough();

export function createSubsessionProposalToolsServer(handlers) {
  return createSdkMcpServer({
    name: SUBSESSION_TOOLS_SERVER,
    version: '1.0.0',
    alwaysLoad: true,
    instructions: SUBSESSION_SERVER_INSTRUCTIONS,
    tools: [
      tool('propose_subsession', PROPOSE_TOOL_DESC, PROPOSE_SCHEMA, (args) => handlers.propose_subsession(args)),
      tool('dismiss_subsession_proposal', DISMISS_TOOL_DESC, DISMISS_SCHEMA, (args) => handlers.dismiss_subsession_proposal(args)),
    ],
  });
}
