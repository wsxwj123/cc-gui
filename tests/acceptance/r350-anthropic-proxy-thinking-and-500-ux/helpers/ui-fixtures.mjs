// r350 Playwright 黑盒 UI 夹具构建器：在隔离临时 HOME 中生成标准 Claude Code 会话 .jsonl
// 供 B12–B16 端到端观测；零导入项目源码，仅写临时目录并调用现有 tests/acceptance/pretrust.mjs。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');

const USAGE_ZERO = {
  output_tokens_details: null,
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
  service_tier: null,
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  inference_geo: null,
  iterations: null,
  speed: null,
  fallback_credit: null,
};

const USAGE_NORMAL = {
  input_tokens: 120,
  output_tokens: 34,
  cache_read_input_tokens: 5120,
  cache_creation_input_tokens: 340,
};

const encodeProjectDir = (cwd) => cwd.replace(/[/\\]/g, '-');
const makeSid = (tag) => {
  const hex = crypto.createHash('sha1').update(`r350-${tag}`).digest('hex').slice(0, 12);
  return `a3500001-0000-4000-8000-${hex}`;
};
const isoAt = (seq) => new Date(Date.UTC(2026, 11, 20, 8, Math.floor(seq / 60), seq % 60)).toISOString();

function writeSessionFile(projectDir, cwd, sid, summary, turns, baseSeq) {
  const base = {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'cli',
    cwd,
    sessionId: sid,
    version: '2.1.322',
    gitBranch: '',
  };
  const lines = [{ type: 'summary', summary, leafUuid: `leaf-${sid}` }];
  let parentUuid = null;
  let seq = baseSeq;

  for (const t of turns) {
    const uuid = crypto.randomUUID();
    if (t.kind === 'user') {
      lines.push({
        ...base,
        parentUuid,
        promptId: `p-${sid}`,
        type: 'user',
        isMeta: false,
        message: { role: 'user', content: t.text },
        uuid,
        timestamp: isoAt(seq),
        permissionMode: 'default',
        promptSource: 'sdk',
      });
    } else if (t.kind === 'assistant') {
      lines.push({
        ...base,
        parentUuid,
        type: 'assistant',
        uuid,
        timestamp: isoAt(seq),
        effort: 'high',
        requestId: `req_${uuid.slice(0, 8)}`,
        message: {
          model: 'claude-sonnet-4-6',
          id: `msg_${uuid.slice(0, 8)}`,
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: t.text }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          stop_details: null,
          usage: USAGE_NORMAL,
        },
      });
    } else if (t.kind === 'api-error') {
      const rec = {
        ...base,
        parentUuid,
        type: 'assistant',
        uuid,
        timestamp: isoAt(seq),
        isApiErrorMessage: true,
        perTurnEffort: null,
        message: {
          diagnostics: null,
          id: crypto.randomUUID(),
          container: null,
          model: '<synthetic>',
          role: 'assistant',
          stop_details: null,
          stop_reason: 'stop_sequence',
          stop_sequence: '',
          type: 'message',
          usage: USAGE_ZERO,
          content: [{ type: 'text', text: t.text }],
          context_management: null,
        },
      };
      if (t.error !== undefined) rec.error = t.error;
      if (t.status !== undefined) rec.apiErrorStatus = t.status;
      lines.push(rec);
    }
    parentUuid = uuid;
    seq += 1;
  }

  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

export function buildUiFixtures(homeDir, wsDir) {
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version;
  const guiDir = path.join(homeDir, '.claude-gui');
  fs.mkdirSync(guiDir, { recursive: true });
  fs.writeFileSync(path.join(guiDir, 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: pkgVersion })}\n`);
  fs.writeFileSync(path.join(guiDir, 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);

  fs.mkdirSync(wsDir, { recursive: true });
  const realWs = fs.realpathSync(wsDir);
  pretrustWorkspace(homeDir, realWs);
  const projectDir = path.join(homeDir, '.claude', 'projects', encodeProjectDir(realWs));

  const sessions = {};
  let seq = 10;
  const add = (key, title, turns) => {
    const sid = makeSid(key);
    const taggedTurns = turns.map((t, idx) => (
      idx === 0 && t.kind === 'user' && !t.text.includes(title)
        ? { ...t, text: `${title} ${t.text}` }
        : t
    ));
    writeSessionFile(projectDir, realWs, sid, title, taggedTurns, seq);
    sessions[key] = { sid, title };
    seq += 10;
  };

  // 预热与常规对话
  add('warmup', 'R350-WARMUP', [
    { kind: 'user', text: '预热会话请求' },
    { kind: 'assistant', text: '预热完成，一切正常。' },
  ]);

  // B12: 标准 127.0.0.1:8789 500 报错
  add('b12', 'R350-B12-STD', [
    { kind: 'user', text: '帮我分析报错' },
    {
      kind: 'api-error',
      status: 500,
      error: 'server_error',
      text: 'API Error: 500 Internal Server Error (request_id: x). This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (127.0.0.1:8789).',
    },
  ]);

  // B13: 多主机/端口与最先出现优先级
  add('b13_8788', 'R350-B13-LH8788', [
    { kind: 'user', text: 'B13 localhost:8788' },
    { kind: 'api-error', error: 'server_error', text: '502 Bad Gateway from localhost:8788 upstream' },
  ]);
  add('b13_8790', 'R350-B13-V68790', [
    { kind: 'user', text: 'B13 [::1]:8790' },
    { kind: 'api-error', error: 'server_error', text: 'HTTP/1.1 500 at [::1]:8790 failed' },
  ]);
  add('b13_8798', 'R350-B13-P8798', [
    { kind: 'user', text: 'B13 127.0.0.1:8798' },
    { kind: 'api-error', error: 'server_error', text: 'request failed status: 500 via 127.0.0.1:8798' },
  ]);
  add('b13_8799', 'R350-B13-P8799', [
    { kind: 'user', text: 'B13 127.0.0.1:8799' },
    { kind: 'api-error', status: 500, error: 'server_error', text: 'inference gateway error (127.0.0.1:8799)' },
  ]);
  add('b13_first', 'R350-B13-FIRST', [
    { kind: 'user', text: 'B13 双地址优先级' },
    { kind: 'api-error', status: 500, error: 'server_error', text: 'API Error: 500 first=127.0.0.1:8788 second=127.0.0.1:8789' },
  ]);

  // B14: 10 条反向误报用例
  const b14Cases = [
    ['b14_01', 'R350-B14-01', { text: 'API Error: 500 overloaded', status: 500, error: 'overloaded_error' }],
    ['b14_02', 'R350-B14-02', { text: 'ECONNREFUSED 127.0.0.1:8789', error: 'unknown' }],
    ['b14_03', 'R350-B14-03', { text: 'anthropic upstream not configured 127.0.0.1:8789', error: 'unknown' }],
    ['b14_04', 'R350-B14-04', { text: '502 upstream fetch failed: upstream headers timeout (300s) 127.0.0.1:8789', status: 502, error: 'unknown' }],
    ['b14_05', 'R350-B14-05', { text: 'API Error: 401 Unauthorized (127.0.0.1:8789)', status: 401, error: 'authentication_failed' }],
    ['b14_06', 'R350-B14-06', { text: 'API Error: 500 Internal Server Error (127.0.0.1:8789)', status: 400, error: 'unknown' }],
    ['b14_07', 'R350-B14-07', { text: 'API Error: 500 (127.0.0.1:11434)', status: 500, error: 'server_error' }],
    ['b14_08', 'R350-B14-08', { text: 'API Error: 500 (127.0.0.1:87890)', status: 500, error: 'server_error' }],
    ['b14_09', 'R350-B14-09', { text: 'API Error: 500 (my_127.0.0.1:8789)', status: 500, error: 'server_error' }],
    ['b14_10', 'R350-B14-10', { text: 'API Error: 500 (not_localhost:8789)', status: 500, error: 'server_error' }],
  ];
  for (const [k, title, err] of b14Cases) {
    add(k, title, [
      { kind: 'user', text: `验证误报 ${k}` },
      { kind: 'api-error', ...err },
    ]);
  }

  // B15: 历史最后回合报错 / 普通助手正文含 127.0.0.1:8789 与 500 / 已恢复（成功对话或新用户消息未回复）
  add('b15_err_last', 'R350-B15-ERRLAST', [
    { kind: 'user', text: '旧问题' },
    { kind: 'api-error', status: 500, error: 'server_error', text: 'API Error: 500 Internal Server Error (127.0.0.1:8789)' },
  ]);
  add('b15_normal_text', 'R350-B15-NORMAL', [
    { kind: 'user', text: '代理地址是多少' },
    { kind: 'assistant', text: '本机测试日志示例：API Error: 500 Internal Server Error (127.0.0.1:8789)，仅作普通回答文本展示。' },
  ]);
  add('b15_recovered_reply', 'R350-B15-RECOK', [
    { kind: 'user', text: '第一次尝试' },
    { kind: 'api-error', status: 500, error: 'server_error', text: 'API Error: 500 Internal Server Error (127.0.0.1:8789)' },
    { kind: 'user', text: '再试一次' },
    { kind: 'assistant', text: '这次回复正常完成了。' },
  ]);
  add('b15_recovered_user', 'R350-B15-RECUSR', [
    { kind: 'user', text: '第一次尝试' },
    { kind: 'api-error', status: 500, error: 'server_error', text: 'API Error: 500 Internal Server Error (127.0.0.1:8789)' },
    { kind: 'user', text: '用户已发出新消息但尚未收到回复' },
  ]);

  // B16: 5 条提示并存顺序 + 200,000+ 字符极端重复输入性能
  add('b16_five', 'R350-B16-FIVE', [
    { kind: 'user', text: '验证 5 条提示顺序' },
    {
      kind: 'api-error',
      error: 'unknown',
      text: [
        'API Error: 500 Internal Server Error (127.0.0.1:8789).',
        'Extra usage is required for long context requests (1M context).',
        'Not logged in · Please run /login',
        'Invalid signature in thinking block',
        '[ede_diagnostic] result_type=assistant last_content_type=none stop_reason=end_turn',
      ].join(' '),
    },
  ]);

  const hugeErr = `API Error: 500 ${'127.0.0.1:'.repeat(20_500)}127.0.0.1:8789 internal server error`;
  add('b16_huge', 'R350-B16-HUGE', [
    { kind: 'user', text: '验证超长报错性能' },
    { kind: 'api-error', status: 500, error: 'server_error', text: hugeErr },
  ]);

  return {
    workspaceDir: realWs,
    workspaceName: path.basename(realWs),
    projectDir,
    hugeLength: hugeErr.length,
    sessions,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [homeDir, wsDir, manifestFile] = process.argv.slice(2);
  if (!homeDir || !wsDir || !manifestFile) {
    console.error('用法: node ui-fixtures.mjs <homeDir> <wsDir> <manifestFile>');
    process.exit(2);
  }
  const actualWs = wsDir === '__AUTO__'
    ? path.join(fs.realpathSync(os.tmpdir()), `cgui-r350-ws-${Date.now().toString(36)}`)
    : wsDir;
  const manifest = buildUiFixtures(homeDir, actualWs);
  fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
}
