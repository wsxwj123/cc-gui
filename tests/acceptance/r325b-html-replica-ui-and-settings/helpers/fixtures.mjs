#!/usr/bin/env node
// r325b-html-replica-ui-and-settings 隔离数据夹具生成器（纯黑盒，仅写临时 HOME 与工作区文件，不导入任何源码）
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const IDS = {
  MAIN_SID: '11111111-2222-4333-8444-55555555325b',
  SECONDARY_SID: '22222222-3333-4444-8555-66666666325b',
  ARCHIVE_SID: '33333333-4444-4555-8666-77777777325b',
  XSS_PARENT_SID: '44444444-5555-4666-8777-88888888325b',
  WORKTREE_SID: '55555555-6666-4777-8888-99999999325b',
  BETA_SID: '66666666-7777-4888-8999-aaaaaaaa325b',
  GAMMA_SID: '77777777-8888-4999-8aaa-bbbbbbbb325b',
  MAIN_SUBAGENT_ID: 'ar325bsubmain01',
  XSS_SUBAGENT_ID: 'ar325bsubxss001',
};

export function encodeHash(wsPath) {
  return String(wsPath).replace(/[^a-zA-Z0-9]/g, '-');
}

function createWorkspace(homeDir, wsRoot, folderName, addedAt, customPath = null) {
  const rawPath = customPath || path.join(wsRoot, folderName);
  fs.mkdirSync(rawPath, { recursive: true });
  const wsPath = fs.realpathSync(rawPath);
  const hash = encodeHash(wsPath);
  const projDir = path.join(homeDir, '.claude', 'projects', hash);
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: wsPath, addedAt })}\n`);
  return { name: path.basename(wsPath), wsPath, hash, projDir };
}

function initGitWithWorktree(wsAlphaPath, wsRoot) {
  try {
    fs.writeFileSync(path.join(wsAlphaPath, 'README.md'), '# r325b-ws-alpha\n');
    const git = (args, cwd = wsAlphaPath) => execFileSync('git', args, {
      cwd,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'r325b',
        GIT_AUTHOR_EMAIL: 'r325b@local.test',
        GIT_COMMITTER_NAME: 'r325b',
        GIT_COMMITTER_EMAIL: 'r325b@local.test',
      },
    });
    git(['init', '-q', '-b', 'main']);
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'init']);
    const wtDir = path.join(wsRoot, 'r325b-ws-alpha-wt');
    git(['worktree', 'add', '-q', '-b', 'feat/r325b-font', wtDir]);
    return fs.realpathSync(wtDir);
  } catch {
    return null;
  }
}

function writeSubagentFiles(projDir, sid, wsPath, { agentId, toolUseId, agentType, description, prompt, reply, startIso, endIso }) {
  const subDir = path.join(projDir, sid, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, `agent-${agentId}.meta.json`), `${JSON.stringify({
    agentType,
    description,
    toolUseId,
  })}\n`);
  const sb = {
    isSidechain: true,
    agentId,
    userType: 'external',
    entrypoint: 'cli',
    cwd: wsPath,
    sessionId: sid,
    version: '2.1.358',
    gitBranch: 'main',
  };
  const subLines = [
    { ...sb, parentUuid: null, type: 'user', uuid: `u-${agentId}`, timestamp: startIso, message: { role: 'user', content: prompt } },
    {
      ...sb,
      parentUuid: `u-${agentId}`,
      type: 'assistant',
      uuid: `a-${agentId}`,
      timestamp: endIso,
      requestId: `req-${agentId}`,
      message: {
        id: `msg-${agentId}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: reply }],
        usage: { input_tokens: 480, output_tokens: 140, cache_read_input_tokens: 1800, cache_creation_input_tokens: 0 },
      },
    },
  ];
  fs.writeFileSync(path.join(subDir, `agent-${agentId}.jsonl`), `${subLines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

function seedAll(worktree, homeDir, wsRoot, manifestPath) {
  const pkgVer = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8')).version;
  const now = Date.now();

  const wsAlpha = createWorkspace(homeDir, wsRoot, 'r325b-ws-alpha', now - 10_000);
  const wtPath = initGitWithWorktree(wsAlpha.wsPath, wsRoot);
  const wsAlphaWt = wtPath ? createWorkspace(homeDir, wsRoot, 'r325b-ws-alpha-wt', now - 12_000, wtPath) : null;
  const wsBeta = createWorkspace(homeDir, wsRoot, 'r325b-ws-beta', now - 20_000);
  const wsGamma = createWorkspace(homeDir, wsRoot, 'r325b-ws-gamma', now - 30_000);

  const trusted = [wsAlpha.wsPath, wsBeta.wsPath, wsGamma.wsPath, ...(wsAlphaWt ? [wsAlphaWt.wsPath] : [])];
  fs.writeFileSync(path.join(homeDir, '.claude-gui', 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: pkgVer })}\n`);
  fs.writeFileSync(path.join(homeDir, '.claude-gui', 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  fs.writeFileSync(path.join(homeDir, '.claude-gui', 'workspace-trust.json'), `${JSON.stringify({ trusted }, null, 2)}\n`);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), `${JSON.stringify({
    projects: Object.fromEntries(trusted.map((p) => [p, { hasTrustDialogAccepted: true }])),
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), `${JSON.stringify({
    model: 'claude-opus-4-6',
    env: { ANTHROPIC_AUTH_TOKEN: 'sk-r325b-local-offline-pin' },
  }, null, 2)}\n`);

  const docsDir = path.join(wsAlpha.wsPath, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  const mdPath = path.join(docsDir, 'r325b-spec.md');
  fs.writeFileSync(mdPath, '# R325B 演示文档\n\n用于验证产物与单窗格列宽适配。\n');

  const mkBase = (wsPath, sid, branch = 'main') => ({
    parentUuid: null,
    isSidechain: false,
    userType: 'external',
    entrypoint: 'cli',
    cwd: wsPath,
    sessionId: sid,
    version: '2.1.358',
    gitBranch: branch,
  });

  // 1) 主会话：4 轮对话（驱动 TurnScrubber）、带完整 usage/cache/rate、代码块、子代理
  {
    const sid = IDS.MAIN_SID;
    const base = mkBase(wsAlpha.wsPath, sid);
    const t0 = now - 300_000;
    const ts = (s) => new Date(t0 + s * 1000).toISOString();
    const toolAgent = 'toolu_r325b_agent_main';
    const toolWrite = 'toolu_r325b_write_doc';
    const mainTitle = 'R325B_MAIN_SESSION 主会话标题验收样本';

    const lines = [
      { type: 'summary', summary: mainTitle, leafUuid: 'r325b-a4' },
      {
        ...base,
        type: 'user',
        isMeta: false,
        uuid: 'r325b-u1',
        timestamp: ts(1),
        message: { role: 'user', content: 'R325B_MAIN_SESSION 第 1 轮：请派发子代理检查并给出 Python 示例。' },
      },
      {
        ...base,
        parentUuid: 'r325b-u1',
        type: 'assistant',
        uuid: 'r325b-a1-tools',
        timestamp: ts(3),
        requestId: 'req_r325b_1a',
        message: {
          id: 'msg_r325b_1a',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-6',
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: '正在写入说明文档并派发子代理。' },
            { type: 'tool_use', id: toolWrite, name: 'Write', input: { file_path: mdPath, content: '# R325B 演示文档\n' } },
            { type: 'tool_use', id: toolAgent, name: 'Agent', input: { description: 'R325B 主会话子代理任务', prompt: '执行主会话子代理核查', subagent_type: 'general-purpose' } },
          ],
          usage: { input_tokens: 240, output_tokens: 80, cache_read_input_tokens: 3200, cache_creation_input_tokens: 180 },
        },
      },
      {
        ...base,
        parentUuid: 'r325b-a1-tools',
        type: 'user',
        uuid: 'r325b-tr1',
        timestamp: ts(6),
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: toolWrite, content: 'File created successfully' },
            { type: 'tool_result', tool_use_id: toolAgent, content: [{ type: 'text', text: 'R325B_SUB_MAIN_DONE' }] },
          ],
        },
        toolUseResult: { status: 'completed', agentId: IDS.MAIN_SUBAGENT_ID, agentType: 'general-purpose', content: [{ type: 'text', text: 'R325B_SUB_MAIN_DONE' }] },
      },
      {
        ...base,
        parentUuid: 'r325b-tr1',
        type: 'assistant',
        uuid: 'r325b-a1',
        timestamp: ts(10),
        requestId: 'req_r325b_1b',
        durationMs: 2800,
        message: {
          id: 'msg_r325b_1b',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-6',
          stop_reason: 'end_turn',
          content: [{
            type: 'text',
            text: [
              '第一轮核查完成，下面是用于校验等宽字体的 Python 代码片段：',
              '',
              '```python',
              'def clamp_width(value: int) -> int:',
              '    return max(480, min(1600, value))',
              '```',
              '',
              '以上代码块应保持等宽字体且不受外观非代码字体切换影响。',
            ].join('\n'),
          }],
          usage: { input_tokens: 1000, output_tokens: 220, cache_read_input_tokens: 4600, cache_creation_input_tokens: 300 },
        },
      },
      // 第 2 轮
      {
        ...base,
        parentUuid: 'r325b-a1',
        type: 'user',
        isMeta: false,
        uuid: 'r325b-u2',
        timestamp: ts(20),
        message: { role: 'user', content: 'R325B_TURN_2 请继续输出一段较长正文用于检验单窗格列宽与呼吸留白。' },
      },
      {
        ...base,
        parentUuid: 'r325b-u2',
        type: 'assistant',
        uuid: 'r325b-a2',
        timestamp: ts(24),
        requestId: 'req_r325b_2',
        durationMs: 2400,
        message: {
          id: 'msg_r325b_2',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          content: [{
            type: 'text',
            text: '第二轮长文样本：当右侧辅助面板展开导致中间单窗格容器缩窄时，阅读内容列应当自动收敛以保留舒适的呼吸留白，同时严禁覆盖用户在大屏落盘的偏好列宽值。'.repeat(3),
          }],
          usage: { input_tokens: 1800, output_tokens: 360, cache_read_input_tokens: 6000, cache_creation_input_tokens: 200 },
        },
      },
      // 第 3 轮
      {
        ...base,
        parentUuid: 'r325b-a2',
        type: 'user',
        isMeta: false,
        uuid: 'r325b-u3',
        timestamp: ts(35),
        message: { role: 'user', content: 'R325B_TURN_3 请补充第三轮内容，确保对话导航条 TurnScrubber 稳定呈现。' },
      },
      {
        ...base,
        parentUuid: 'r325b-u3',
        type: 'assistant',
        uuid: 'r325b-a3',
        timestamp: ts(39),
        requestId: 'req_r325b_3',
        durationMs: 1900,
        message: {
          id: 'msg_r325b_3',
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-4-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '第三轮完成，用于验证 TurnScrubber 避让逻辑与用量行去模型名规则。' }],
          usage: { input_tokens: 2200, output_tokens: 240, cache_read_input_tokens: 8000, cache_creation_input_tokens: 0 },
        },
      },
      // 第 4 轮
      {
        ...base,
        parentUuid: 'r325b-a3',
        type: 'user',
        isMeta: false,
        uuid: 'r325b-u4',
        timestamp: ts(50),
        message: { role: 'user', content: 'R325B_TURN_4 请总结四轮对话以便核对底部用量行。' },
      },
      {
        ...base,
        parentUuid: 'r325b-u4',
        type: 'assistant',
        uuid: 'r325b-a4',
        timestamp: ts(54),
        requestId: 'req_r325b_4',
        durationMs: 2100,
        message: {
          id: 'msg_r325b_4',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '第四轮总结完成：本会话共四轮，覆盖子代理、代码块、用量明细与 TurnScrubber 验证。' }],
          usage: { input_tokens: 3400, output_tokens: 280, cache_read_input_tokens: 12000, cache_creation_input_tokens: 500 },
        },
      },
    ];
    fs.writeFileSync(path.join(wsAlpha.projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

    writeSubagentFiles(wsAlpha.projDir, sid, wsAlpha.wsPath, {
      agentId: IDS.MAIN_SUBAGENT_ID,
      toolUseId: toolAgent,
      agentType: 'general-purpose',
      description: 'R325B 主会话子代理任务',
      prompt: '执行主会话子代理核查',
      reply: 'R325B_SUB_MAIN_BODY 主会话子代理详细回复内容。',
      startIso: ts(4),
      endIso: ts(5),
    });
  }

  // 2) 对比会话
  {
    const sid = IDS.SECONDARY_SID;
    const base = mkBase(wsAlpha.wsPath, sid);
    const t0 = now - 500_000;
    const lines = [
      { type: 'summary', summary: 'R325B_SECONDARY_SESSION 对比与多屏会话', leafUuid: 'r325b-sec-a1' },
      { ...base, type: 'user', isMeta: false, uuid: 'r325b-sec-u1', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'R325B_SECONDARY_SESSION 对比消息' } },
      { ...base, parentUuid: 'r325b-sec-u1', type: 'assistant', uuid: 'r325b-sec-a1', timestamp: new Date(t0 + 1500).toISOString(), message: { id: 'msg_sec', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'R325B_SECONDARY_REPLY 就绪。' }], usage: { input_tokens: 320, output_tokens: 90 } } },
    ];
    fs.writeFileSync(path.join(wsAlpha.projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  }

  // 3) 归档/删除/撤销专用会话
  {
    const sid = IDS.ARCHIVE_SID;
    const base = mkBase(wsAlpha.wsPath, sid);
    const t0 = now - 650_000;
    const lines = [
      { type: 'summary', summary: 'R325B_ARCHIVE_TARGET 快捷操作验收会话', leafUuid: 'r325b-arc-a1' },
      { ...base, type: 'user', isMeta: false, uuid: 'r325b-arc-u1', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'R325B_ARCHIVE_TARGET 快捷归档与删除样本' } },
      { ...base, parentUuid: 'r325b-arc-u1', type: 'assistant', uuid: 'r325b-arc-a1', timestamp: new Date(t0 + 1500).toISOString(), message: { id: 'msg_arc', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'R325B_ARCHIVE_REPLY 归档/删除样本。' }], usage: { input_tokens: 200, output_tokens: 60 } } },
    ];
    fs.writeFileSync(path.join(wsAlpha.projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  }

  // 4) 特殊标题（含 XSS 向量与原型链键名 constructor）且带子代理的会话
  {
    const sid = IDS.XSS_PARENT_SID;
    const base = mkBase(wsAlpha.wsPath, sid);
    const t0 = now - 800_000;
    const ts = (s) => new Date(t0 + s * 1000).toISOString();
    const toolAgent = 'toolu_r325b_agent_xss';
    const xssTitle = 'constructor <img src=x onerror=window.__r325bXssHit=1> <script>window.__r325bXssHit=2</script>';
    const lines = [
      { type: 'summary', summary: xssTitle, leafUuid: 'r325b-xss-a2' },
      { ...base, type: 'user', isMeta: false, uuid: 'r325b-xss-u1', timestamp: ts(1), message: { role: 'user', content: xssTitle } },
      {
        ...base,
        parentUuid: 'r325b-xss-u1',
        type: 'assistant',
        uuid: 'r325b-xss-a1',
        timestamp: ts(3),
        message: {
          id: 'msg_xss_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: toolAgent, name: 'Agent', input: { description: 'R325B_XSS_SUBAGENT 安全校验子任务', prompt: '纯文本防注入校验', subagent_type: 'researcher' } }],
          usage: { input_tokens: 260, output_tokens: 70 },
        },
      },
      {
        ...base,
        parentUuid: 'r325b-xss-a1',
        type: 'user',
        uuid: 'r325b-xss-tr1',
        timestamp: ts(5),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolAgent, content: [{ type: 'text', text: 'R325B_XSS_SUB_OK' }] }] },
        toolUseResult: { status: 'completed', agentId: IDS.XSS_SUBAGENT_ID, agentType: 'researcher', content: [{ type: 'text', text: 'R325B_XSS_SUB_OK' }] },
      },
      {
        ...base,
        parentUuid: 'r325b-xss-tr1',
        type: 'assistant',
        uuid: 'r325b-xss-a2',
        timestamp: ts(7),
        message: { id: 'msg_xss_2', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'R325B_XSS_PARENT_DONE' }], usage: { input_tokens: 300, output_tokens: 80 } },
      },
    ];
    fs.writeFileSync(path.join(wsAlpha.projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    writeSubagentFiles(wsAlpha.projDir, sid, wsAlpha.wsPath, {
      agentId: IDS.XSS_SUBAGENT_ID,
      toolUseId: toolAgent,
      agentType: 'researcher',
      description: 'R325B_XSS_SUBAGENT 安全校验子任务',
      prompt: '纯文本防注入校验',
      reply: 'R325B_XSS_SUB_DETAIL_BODY 纯文本渲染安全。',
      startIso: ts(4),
      endIso: ts(5),
    });
  }

  // 5) Worktree 工作区会话（供 B15 侧栏 Worktree 中文徽标字体校验）
  if (wsAlphaWt) {
    const sid = IDS.WORKTREE_SID;
    const base = mkBase(wsAlphaWt.wsPath, sid, 'feat/r325b-font');
    const t0 = now - 350_000;
    const lines = [
      { type: 'summary', summary: 'R325B_WORKTREE_SESSION 工作树分支会话', leafUuid: 'r325b-wt-a1' },
      { ...base, type: 'user', isMeta: false, uuid: 'r325b-wt-u1', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'R325B_WORKTREE_SESSION 校验 worktree 徽标字体' } },
      { ...base, parentUuid: 'r325b-wt-u1', type: 'assistant', uuid: 'r325b-wt-a1', timestamp: new Date(t0 + 1200).toISOString(), message: { id: 'msg_wt', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Worktree 会话就绪。' }], usage: { input_tokens: 180, output_tokens: 50 } } },
    ];
    fs.writeFileSync(path.join(wsAlphaWt.projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  }

  // 6) Beta / Gamma 工作区会话
  for (const [ws, sid, label] of [
    [wsBeta, IDS.BETA_SID, 'R325B_BETA_SESSION 工作区B会话'],
    [wsGamma, IDS.GAMMA_SID, 'R325B_GAMMA_SESSION 工作区C会话'],
  ]) {
    const base = mkBase(ws.wsPath, sid, '');
    const t0 = now - 420_000;
    const lines = [
      { type: 'summary', summary: label, leafUuid: `${sid}-a1` },
      { ...base, type: 'user', isMeta: false, uuid: `${sid}-u1`, timestamp: new Date(t0).toISOString(), message: { role: 'user', content: `${label} 提问` } },
      { ...base, parentUuid: `${sid}-u1`, type: 'assistant', uuid: `${sid}-a1`, timestamp: new Date(t0 + 1200).toISOString(), message: { id: `msg-${sid.slice(0, 6)}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: `${label} 回复` }], usage: { input_tokens: 180, output_tokens: 60 } } },
    ];
    fs.writeFileSync(path.join(ws.projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  }

  const manifest = {
    pkgVer,
    ids: IDS,
    workspaces: {
      alpha: wsAlpha,
      beta: wsBeta,
      gamma: wsGamma,
      ...(wsAlphaWt ? { alphaWt: wsAlphaWt } : {}),
    },
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const [, , worktree, homeDir, wsRoot, manifestPath] = process.argv;
  if (!worktree || !homeDir || !wsRoot || !manifestPath) {
    console.error('用法: node fixtures.mjs <worktree> <homeDir> <wsRoot> <manifestPath>');
    process.exit(1);
  }
  seedAll(worktree, homeDir, wsRoot, manifestPath);
}
