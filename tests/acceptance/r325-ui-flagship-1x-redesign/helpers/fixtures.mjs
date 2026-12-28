#!/usr/bin/env node
// r325-ui-flagship-1x-redesign 隔离数据夹具生成器（纯黑盒，仅写临时 HOME 与临时工作区文件，不导入任何项目源码）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const IDS = {
  MAIN_SID: '11111111-2222-4333-8444-555555550325',
  SECONDARY_SID: '22222222-3333-4444-8555-666666660325',
  SUB_ONLY_SID: '33333333-4444-4555-8666-777777770325',
  EMPTY_MON_SID: '44444444-5555-4666-8777-888888880325',
  FORK_COPY_SID: '55555555-6666-4777-8888-999999990325',
  BETA_SID: '66666666-7777-4888-8999-aaaaaaaa0325',
  GAMMA_SID: '77777777-8888-4999-8aaa-bbbbbbbb0325',
  MAIN_SUBAGENT_ID: 'ar325submain001',
  SUB_ONLY_AGENT_ID: 'ar325subonly001',
};

export function encodeHash(wsPath) {
  return String(wsPath).replace(/[^a-zA-Z0-9]/g, '-');
}

function createWorkspace(homeDir, wsRoot, folderName, addedAt) {
  const rawPath = path.join(wsRoot, folderName);
  fs.mkdirSync(rawPath, { recursive: true });
  const wsPath = fs.realpathSync(rawPath);
  const hash = encodeHash(wsPath);
  const projDir = path.join(homeDir, '.claude', 'projects', hash);
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: wsPath, addedAt })}\n`);
  return { name: folderName, wsPath, hash, projDir };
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
    gitBranch: '',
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
        usage: { input_tokens: 600, output_tokens: 180, cache_read_input_tokens: 2400, cache_creation_input_tokens: 0 },
      },
    },
  ];
  fs.writeFileSync(path.join(subDir, `agent-${agentId}.jsonl`), `${subLines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

function seedAll(worktree, homeDir, wsRoot, manifestPath) {
  const pkgVer = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8')).version;
  const now = Date.now();

  const wsAlpha = createWorkspace(homeDir, wsRoot, 'r325-ws-alpha', now - 10_000);
  const wsBeta = createWorkspace(homeDir, wsRoot, 'r325-ws-beta', now - 20_000);
  const wsGamma = createWorkspace(homeDir, wsRoot, 'r325-ws-gamma', now - 30_000);

  const trusted = [wsAlpha.wsPath, wsBeta.wsPath, wsGamma.wsPath];
  fs.writeFileSync(path.join(homeDir, '.claude-gui', 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: pkgVer })}\n`);
  fs.writeFileSync(path.join(homeDir, '.claude-gui', 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  fs.writeFileSync(path.join(homeDir, '.claude-gui', 'workspace-trust.json'), `${JSON.stringify({ trusted }, null, 2)}\n`);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), `${JSON.stringify({
    projects: Object.fromEntries(trusted.map((p) => [p, { hasTrustDialogAccepted: true }])),
  }, null, 2)}\n`);
  // 写入本地占位 token 固定按量计价展示口径（离线隔离不发起真实外网请求）
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), `${JSON.stringify({
    model: 'claude-opus-4-6',
    env: { ANTHROPIC_AUTH_TOKEN: 'sk-r325-local-billing-pin' },
  }, null, 2)}\n`);

  // 写入演示产物文件（Markdown 与带 <canvas> 的 HTML 供产物抽屉与画布豁免验证）
  const docsDir = path.join(wsAlpha.wsPath, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  const mdArtifactPath = path.join(docsDir, 'r325-report.md');
  const mdArtifactContent = '# R325 产物说明\n\n这是用于验证产物抽屉、文案更名与预览渲染的示例文档。\n';
  fs.writeFileSync(mdArtifactPath, mdArtifactContent);

  const htmlArtifactPath = path.join(docsDir, 'r325-canvas-preview.html');
  const htmlArtifactContent = [
    '<!doctype html><html><head><meta charset="utf-8"><title>R325 Canvas Preview</title></head>',
    '<body><h3>R325_PREVIEW_CANVAS</h3><canvas id="r325-preview-canvas" width="240" height="120"></canvas>',
    '<script>const c=document.getElementById("r325-preview-canvas");const g=c.getContext("2d");g.fillStyle="#2563eb";g.fillRect(0,0,240,120);</script></body></html>',
  ].join('\n');
  fs.writeFileSync(htmlArtifactPath, htmlArtifactContent);

  const mkBase = (wsPath, sid) => ({
    parentUuid: null,
    isSidechain: false,
    userType: 'external',
    entrypoint: 'cli',
    cwd: wsPath,
    sessionId: sid,
    version: '2.1.358',
    gitBranch: '',
  });

  // 1) 主演示会话：覆盖原生 1x 阶梯、子代理面包屑、产物、千级/百万级用量、无用量降级、报错降级、代码块
  {
    const sid = IDS.MAIN_SID;
    const base = mkBase(wsAlpha.wsPath, sid);
    const t0 = now - 300_000;
    const ts = (s) => new Date(t0 + s * 1000).toISOString();
    const toolWriteMd = 'toolu_r325_write_md';
    const toolWriteHtml = 'toolu_r325_write_html';
    const toolAgent = 'toolu_r325_agent_main';
    const mainTitle = 'R325_MAIN_SESSION 旗舰原生 1x 重构验收主会话 — 超长标题截断与面包屑退让检验样本';

    const lines = [
      { type: 'summary', summary: mainTitle, leafUuid: 'r325-a4' },
      // 第 1 轮：产物写入 + 子代理 + 代码块 + 千级用量（1240 -> 1.2k）+ 耗时元数据供速率展示
      {
        ...base,
        type: 'user',
        isMeta: false,
        uuid: 'r325-u1',
        timestamp: ts(1),
        message: { role: 'user', content: 'R325_MAIN_SESSION 请生成产物文档、派发子代理检查并给出 Python 代码示例。' },
      },
      {
        ...base,
        parentUuid: 'r325-u1',
        type: 'assistant',
        uuid: 'r325-a1-tools',
        timestamp: ts(4),
        requestId: 'req_r325_1a',
        message: {
          id: 'msg_r325_1a',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-6',
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: '正在写出产物并派发子代理检查。' },
            { type: 'tool_use', id: toolWriteMd, name: 'Write', input: { file_path: mdArtifactPath, content: mdArtifactContent } },
            { type: 'tool_use', id: toolWriteHtml, name: 'Write', input: { file_path: htmlArtifactPath, content: htmlArtifactContent } },
            { type: 'tool_use', id: toolAgent, name: 'Agent', input: { description: 'R325 主会话子代理检查', prompt: '执行 R325 主会话子代理检查', subagent_type: 'general-purpose' } },
          ],
          usage: { input_tokens: 240, output_tokens: 86, cache_read_input_tokens: 4000, cache_creation_input_tokens: 200 },
        },
      },
      {
        ...base,
        parentUuid: 'r325-a1-tools',
        type: 'user',
        uuid: 'r325-tr1',
        timestamp: ts(8),
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: toolWriteMd, content: 'File created successfully' },
            { type: 'tool_result', tool_use_id: toolWriteHtml, content: 'File created successfully' },
            { type: 'tool_result', tool_use_id: toolAgent, content: [{ type: 'text', text: 'R325_SUB_MAIN_DONE' }] },
          ],
        },
        toolUseResult: { status: 'completed', agentId: IDS.MAIN_SUBAGENT_ID, agentType: 'general-purpose', content: [{ type: 'text', text: 'R325_SUB_MAIN_DONE' }] },
      },
      {
        ...base,
        parentUuid: 'r325-tr1',
        type: 'assistant',
        uuid: 'r325-a1',
        timestamp: ts(12),
        requestId: 'req_r325_1b',
        durationMs: 3400,
        message: {
          id: 'msg_r325_1b',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-6',
          stop_reason: 'end_turn',
          content: [{
            type: 'text',
            text: [
              '第一轮已完成产物生成与检查，用于核验原生 1x 14px 正文与行高比例。',
              '',
              '```python',
              'def compute_scale(base_px: int = 16) -> int:',
              '    return base_px',
              '```',
              '',
              '以上代码块用于验证 13px 等宽字体、透明语言标签与底边 1px 分割线。',
            ].join('\n'),
          }],
          usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 4400, cache_creation_input_tokens: 400 },
        },
      },
      // 第 2 轮：原生 1M 模型两步累加达百万级输入（650k + 600k = 1,250,000 -> 1.2M / 1.3M），单步上下文 750k 严格 <= 1M 窗口
      {
        ...base,
        parentUuid: 'r325-a1',
        type: 'user',
        isMeta: false,
        uuid: 'r325-u2',
        timestamp: ts(25),
        message: { role: 'user', content: 'R325_MILLION_TURN 请返回一条大上下文回复用于核对百万级用量缩写与无头像右对齐气泡。' },
      },
      {
        ...base,
        parentUuid: 'r325-u2',
        type: 'assistant',
        uuid: 'r325-a2-tools',
        timestamp: ts(27),
        requestId: 'req_r325_2a',
        message: {
          id: 'msg_r325_2a',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-6',
          stop_reason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'toolu_r325_read_md', name: 'Read', input: { file_path: mdArtifactPath } },
          ],
          usage: { input_tokens: 650_000, output_tokens: 120, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 0 },
        },
      },
      {
        ...base,
        parentUuid: 'r325-a2-tools',
        type: 'user',
        uuid: 'r325-tr2',
        timestamp: ts(28),
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_r325_read_md', content: mdArtifactContent },
          ],
        },
      },
      {
        ...base,
        parentUuid: 'r325-tr2',
        type: 'assistant',
        uuid: 'r325-a2',
        timestamp: ts(30),
        requestId: 'req_r325_2b',
        durationMs: 5000,
        message: {
          id: 'msg_r325_2b',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'R325_MILLION_REPLY 这是一条大上下文单轮回复，用于校验百万级 token 格式化、无边框速率文字与右侧复制/重做/分叉防抖动。' }],
          usage: { input_tokens: 600_000, output_tokens: 300, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 0 },
        },
      },
      // 第 2b 轮：最后一条带 usage 的常规高缓存命中回复（总上下文 140k，缓存命中 86%，避免触发上下文防爆表清零）
      {
        ...base,
        parentUuid: 'r325-a2',
        type: 'user',
        isMeta: false,
        uuid: 'r325-u2b',
        timestamp: ts(36),
        message: { role: 'user', content: 'R325_CACHE_HIT_TURN 请返回一条常规高缓存命中回复以展示顶栏上下文胶囊命中率。' },
      },
      {
        ...base,
        parentUuid: 'r325-u2b',
        type: 'assistant',
        uuid: 'r325-a2b',
        timestamp: ts(39),
        requestId: 'req_r325_2c',
        durationMs: 2200,
        message: {
          id: 'msg_r325_2c',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'R325_CACHE_HIT_REPLY 本轮用于验证顶栏上下文胶囊命中率与窗口占用百分比。' }],
          usage: { input_tokens: 15_000, output_tokens: 160, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 5_000 },
        },
      },
      // 第 3 轮：无 usage 字段的历史定稿回复
      {
        ...base,
        parentUuid: 'r325-a2b',
        type: 'user',
        isMeta: false,
        uuid: 'r325-u3',
        timestamp: ts(45),
        message: { role: 'user', content: 'R325_NO_USAGE_TURN 请给出一条无用量字段的历史回复。' },
      },
      {
        ...base,
        parentUuid: 'r325-u3',
        type: 'assistant',
        uuid: 'r325-a3',
        timestamp: ts(48),
        requestId: 'req_r325_3',
        message: {
          id: 'msg_r325_3',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'R325_NO_USAGE_REPLY 这条历史回复不含 usage 字段，底部仍须保留精简底行与右侧操作钮且行尾无孤立分隔点。' }],
        },
      },
      // 第 4 轮：报错中断回复
      {
        ...base,
        parentUuid: 'r325-a3',
        type: 'user',
        isMeta: false,
        uuid: 'r325-u4',
        timestamp: ts(60),
        message: { role: 'user', content: 'R325_ERROR_TURN 触发一条中断报错历史回复样本。' },
      },
      {
        ...base,
        parentUuid: 'r325-u4',
        type: 'assistant',
        uuid: 'r325-a4',
        timestamp: ts(62),
        requestId: 'req_r325_4',
        error: 'overloaded_error',
        isApiErrorMessage: true,
        apiErrorStatus: 529,
        message: {
          id: 'msg_r325_4',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'R325_ERROR_REPLY 请求临时过载中断，底部仍应保留精简操作行。' }],
        },
      },
    ];
    fs.writeFileSync(path.join(wsAlpha.projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

    writeSubagentFiles(wsAlpha.projDir, sid, wsAlpha.wsPath, {
      agentId: IDS.MAIN_SUBAGENT_ID,
      toolUseId: toolAgent,
      agentType: 'general-purpose',
      description: 'R325 主会话子代理检查',
      prompt: '执行 R325 主会话子代理检查',
      reply: 'R325_SUB_MAIN_BODY 子代理视图检查完成，无费用行尾不留孤立分隔点。',
      startIso: ts(5),
      endIso: ts(7),
    });
  }

  // 2) 未选中对比会话（兼作双分屏右侧会话 & 假 CLI 实时监控测试会话）
  {
    const sid = IDS.SECONDARY_SID;
    const base = mkBase(wsAlpha.wsPath, sid);
    const t0 = now - 600_000;
    const lines = [
      { type: 'summary', summary: 'R325_SECONDARY_SESSION 未选中对比与多屏隔离会话', leafUuid: 'r325-sec-a1' },
      { ...base, type: 'user', isMeta: false, uuid: 'r325-sec-u1', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'R325_SECONDARY_SESSION 用于对比未选中会话样式及多屏隔离。' } },
      { ...base, parentUuid: 'r325-sec-u1', type: 'assistant', uuid: 'r325-sec-a1', timestamp: new Date(t0 + 2000).toISOString(), message: { id: 'msg_sec_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'R325_SECONDARY_REPLY 对比会话就绪。' }], usage: { input_tokens: 400, output_tokens: 100 } } },
    ];
    fs.writeFileSync(path.join(wsAlpha.projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  }

  // 3) 仅有子智能体、无后台任务的会话（B27 智能默认态样本）
  {
    const sid = IDS.SUB_ONLY_SID;
    const base = mkBase(wsAlpha.wsPath, sid);
    const t0 = now - 900_000;
    const ts = (s) => new Date(t0 + s * 1000).toISOString();
    const toolAgent = 'toolu_r325_subonly';
    const lines = [
      { type: 'summary', summary: 'R325_SUB_ONLY_SESSION 仅含子智能体监控默认态样本', leafUuid: 'r325-subo-a2' },
      { ...base, type: 'user', isMeta: false, uuid: 'r325-subo-u1', timestamp: ts(1), message: { role: 'user', content: 'R325_SUB_ONLY_SESSION 仅派发一个子智能体，不启动后台命令。' } },
      {
        ...base, parentUuid: 'r325-subo-u1', type: 'assistant', uuid: 'r325-subo-a1', timestamp: ts(3),
        message: {
          id: 'msg_subo_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: toolAgent, name: 'Agent', input: { description: 'R325 独立子智能体样本', prompt: '只读核查', subagent_type: 'researcher' } }],
          usage: { input_tokens: 300, output_tokens: 80 },
        },
      },
      {
        ...base, parentUuid: 'r325-subo-a1', type: 'user', uuid: 'r325-subo-tr1', timestamp: ts(6),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolAgent, content: [{ type: 'text', text: 'R325_SUBONLY_OK' }] }] },
        toolUseResult: { status: 'completed', agentId: IDS.SUB_ONLY_AGENT_ID, agentType: 'researcher', content: [{ type: 'text', text: 'R325_SUBONLY_OK' }] },
      },
      {
        ...base, parentUuid: 'r325-subo-tr1', type: 'assistant', uuid: 'r325-subo-a2', timestamp: ts(8),
        message: { id: 'msg_subo_2', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'R325_SUB_ONLY_REPLY 子智能体核查结束。' }], usage: { input_tokens: 320, output_tokens: 90 } },
      },
    ];
    fs.writeFileSync(path.join(wsAlpha.projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    writeSubagentFiles(wsAlpha.projDir, sid, wsAlpha.wsPath, {
      agentId: IDS.SUB_ONLY_AGENT_ID,
      toolUseId: toolAgent,
      agentType: 'researcher',
      description: 'R325 独立子智能体样本',
      prompt: '只读核查',
      reply: 'R325_SUBONLY_DETAIL_BODY 独立子智能体详情页内容。',
      startIso: ts(4),
      endIso: ts(5),
    });
  }

  // 4) 空监控 & 空产物会话
  {
    const sid = IDS.EMPTY_MON_SID;
    const base = mkBase(wsAlpha.wsPath, sid);
    const t0 = now - 1_200_000;
    const lines = [
      { type: 'summary', summary: 'R325_EMPTY_SESSION 空监控与空产物样本', leafUuid: 'r325-emp-a1' },
      { ...base, type: 'user', isMeta: false, uuid: 'r325-emp-u1', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'R325_EMPTY_SESSION 无产物无子智能体无后台任务。' } },
      { ...base, parentUuid: 'r325-emp-u1', type: 'assistant', uuid: 'r325-emp-a1', timestamp: new Date(t0 + 2000).toISOString(), message: { id: 'msg_emp_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'R325_EMPTY_REPLY 这条纯文本会话没有任何产物或监控任务。' }], usage: { input_tokens: 150, output_tokens: 60 } } },
    ];
    fs.writeFileSync(path.join(wsAlpha.projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  }

  // 5) 工作区 Beta 与 Gamma 演示会话（B16 隐藏项目过滤三工作区样本）
  for (const [ws, sid, label] of [
    [wsBeta, IDS.BETA_SID, 'R325_BETA_SESSION 工作区B会话'],
    [wsGamma, IDS.GAMMA_SID, 'R325_GAMMA_SESSION 工作区C会话'],
  ]) {
    const base = mkBase(ws.wsPath, sid);
    const t0 = now - 400_000;
    const lines = [
      { type: 'summary', summary: label, leafUuid: `${sid}-a1` },
      { ...base, type: 'user', isMeta: false, uuid: `${sid}-u1`, timestamp: new Date(t0).toISOString(), message: { role: 'user', content: `${label} 提问` } },
      { ...base, parentUuid: `${sid}-u1`, type: 'assistant', uuid: `${sid}-a1`, timestamp: new Date(t0 + 1500).toISOString(), message: { id: `msg-${sid.slice(0, 6)}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: `${label} 回复内容` }], usage: { input_tokens: 200, output_tokens: 80 } } },
    ];
    fs.writeFileSync(path.join(ws.projDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  }

  // 预置 1 个本地自定义 Provider（提供含不支持思考的模型与有限思考能力模型，供 B29/B31 使用，无真实外联）
  fs.writeFileSync(path.join(homeDir, '.claude-gui', 'custom-providers.json'), `${JSON.stringify([
    {
      id: 'r325-mock-provider',
      name: 'R325测试通道',
      type: 'anthropic',
      baseURL: 'http://127.0.0.1:1/mock-offline',
      apiKey: 'sk-r325-offline',
      models: ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'r325-no-think-mini'],
      defaultModel: 'claude-opus-4-6',
      modelMeta: { 'r325-no-think-mini': { reasoning: false } },
    },
  ], null, 2)}\n`);

  const manifest = {
    ids: IDS,
    workspaces: { alpha: wsAlpha, beta: wsBeta, gamma: wsGamma },
    artifacts: { mdPath: mdArtifactPath, htmlPath: htmlArtifactPath },
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

// 仅当直接作为 CLI 脚本执行时生成夹具
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const [, , worktree, homeDir, wsRoot, manifestPath] = process.argv;
  if (!worktree || !homeDir || !wsRoot || !manifestPath) {
    console.error('用法: node fixtures.mjs <worktree> <homeDir> <wsRoot> <manifestPath>');
    process.exit(1);
  }
  seedAll(worktree, homeDir, wsRoot, manifestPath);
}
