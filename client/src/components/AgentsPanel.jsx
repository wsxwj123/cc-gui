import React, { useEffect, useState, useRef } from 'react';
import { Bot, RefreshCw, Save, Check, Plus, FileText, Download, Package, Trash2, Pencil } from './Icon.jsx';
import { UiSelect } from './UiSelect.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { useMultiSelect, SelModeToggle, BatchBar, SelCheckbox } from './MultiSelect.jsx';
import { useStore } from '../stores/sessionStore.js';
import { fetchSwr, invalidateSwr, peekSwr } from '../utils/swrCache.js';

const AGENTS_SWR_TTL_MS = 30_000;

// r229:列表以命令行实际加载的子代理为准(GET /api/agents,接口文件 2.2),每条带来源。标签文字见接口文件第四节。
const AGENT_SOURCE_LABELS = { other: '内置或其他', user: '个人', project: '工作区', plugin: '插件' };
const agentSourceLabel = (a) => AGENT_SOURCE_LABELS[a?.source] || AGENT_SOURCE_LABELS.other;
// 个人子代理的读、写、删接口按 ~/.claude/agents 下的文件名定位。frontmatter 里的 name 可能与文件名不同,
// 所以从返回的 file 取文件名(去扩展名;Windows 路径按 \ 也切);没有 file 时才退回 name。
function agentFileKey(a) {
  const base = String(a?.file || '').split(/[\\/]/).pop() || '';
  return base.replace(/\.(md|json)$/i, '') || a?.name || '';
}
const agentRowId = (a) => `${a?.source || ''}:${a?.file || a?.name || ''}`;
// 只能查看的条目在右侧显示的说明(条件 + 祈使,不出现编辑入口)
function readOnlyHint(a) {
  if (a?.source === 'project') return a.file ? `工作区的子代理在这里只能查看。要修改,编辑文件 ${a.file}。` : '工作区的子代理在这里只能查看。';
  if (a?.source === 'plugin') return '插件带的子代理在这里只能查看,随插件安装与卸载。';
  return '内置或其他来源的子代理在这里只能查看。';
}
function agentsNoticeOf(native) {
  const e = native?.error;
  if (!e) return '';
  const reason = typeof e.message === 'string' && e.message.trim() ? e.message.trim() : String(e.code || '原因未知');
  return `未能从命令行读取子代理列表:${reason}${native.stale ? '。下面是上次读到的列表' : ''}`;
}

// ── 维护型常量:CLI 内置工具真实注册表 ──────────────────────────────────
// agent .md 的 tools 字段 = 声明 ∩ CLI 真实注册表,写错名不报错、被 CLI 静默丢弃
// (memory [[subagent-toolset-not-from-md-todowrite-primary-only]])。此清单据本机
// claude 2.1.208 headless `claude -p --output-format stream-json --verbose` 抓 init
// 事件 tools 数组实测(2026-07-14),【随 CLI 版本升级需重抓维护】。
// 注:AskUserQuestion/ExitPlanMode 不出现在裸 -p 的 init 里,但在 GUI 的 SDK 会话
// 上下文注册(chat.js canUseTool 依赖),属有效名。chat.js:181/useWebSocket.js:120
// 的清单是权限分级用途且含已废名(Glob/Grep/LS/TodoWrite),不能当源。
const KNOWN_CLI_TOOLS = new Set([
  'Task', 'Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch',
  'Skill', 'ToolSearch', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop',
  'TaskUpdate', 'AskUserQuestion', 'ExitPlanMode', 'Artifact', 'CronCreate', 'CronDelete',
  'CronList', 'DesignSync', 'EnterWorktree', 'ExitWorktree', 'ListMcpResourcesTool',
  'Monitor', 'PushNotification', 'ReadMcpResourceDirTool', 'ReadMcpResourceTool',
  'RemoteTrigger', 'ReportFindings', 'ScheduleWakeup', 'SendMessage', 'Workflow',
]);
// 已废/更名工具 → 替代建议(2.1.183 起注册表移除 Glob/Grep/LS/NotebookRead/TodoWrite/
// BashOutput/KillShell/SlashCommand,headless 实测确认)。
const STALE_TOOL_HINTS = {
  TodoWrite: '已更名,改用 TaskCreate/TaskUpdate/TaskList',
  Glob: '已移除,建议删除(文件检索由 Read/Bash 覆盖)',
  Grep: '已移除,建议删除(内容检索经 Bash 的 grep)',
  LS: '已移除,建议删除',
  NotebookRead: '已移除,改用 Read',
  BashOutput: '已更名,改用 TaskOutput',
  KillShell: '已更名,改用 TaskStop',
  SlashCommand: '已移除,改用 Skill',
};

// 解析 .md frontmatter 的 `tools:` 行 → token 数组;无 frontmatter/无 tools 行返回 null
// (null = 继承全部工具)。与 server/routes/agents.js rewriteAgentMcpTools 同口径:
// 仅按行解析,不做完整 YAML。
function parseToolsTokens(content) {
  const lines = String(content || '').split('\n');
  if (lines[0]?.trim() !== '---') return null;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') return null;
    if (/^tools:/.test(lines[i])) {
      return lines[i].replace(/^tools:\s*/, '').split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return null;
}

// 解析/改写 frontmatter 的 `model:` 行。parse:无 frontmatter 返回 null(解析失败,
// 编辑面板不显示下拉),有 frontmatter 无 model 行返回 ''(= 继承)。write:model 为空
// 删除该行(删行与 model: inherit 等效——继承主对话模型);frontmatter 不合法原样返回。
function parseModelValue(content) {
  const lines = String(content || '').split('\n');
  if (lines[0]?.trim() !== '---') return null;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '---') return '';
    if (line.startsWith('model:')) {
      let pos = 6;
      while (pos < line.length) {
        const ch = line.charCodeAt(pos);
        if (ch !== 32 && ch !== 9 && ch !== 13 && ch !== 11 && ch !== 12) break;
        pos += 1;
      }
      return line.slice(pos).trim();
    }
  }
  return null;
}
function withModelValue(content, model) {
  const lines = String(content || '').split('\n');
  if (lines[0]?.trim() !== '---') return content;
  let end = -1;
  for (let i = 1; i < lines.length; i++) { if (lines[i].trim() === '---') { end = i; break; } }
  if (end === -1) return content;
  for (let i = 1; i < end; i++) {
    if (/^model:/.test(lines[i])) {
      if (!model) lines.splice(i, 1); else lines[i] = `model: ${model}`;
      return lines.join('\n');
    }
  }
  if (model) lines.splice(end, 0, `model: ${model}`);
  return lines.join('\n');
}

export function AgentsPanel() {
  // 按会话存储里当前选中的工作区读(工作区级子代理只在带 cwd 时出现);切换工作区重读。
  const cwd = useStore((s) => s.selectedProject?.path) || '';
  const initialAgentsSnap = peekSwr(`agents:${cwd}`)?.data || null;
  const [agents, setAgents] = useState(() => (Array.isArray(initialAgentsSnap?.agents) ? initialAgentsSnap.agents : []));
  const ms = useMultiSelect();
  const [loading, setLoading] = useState(() => !initialAgentsSnap);
  const [selected, setSelected] = useState(null);
  const [content, setContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const savedTimerRef = useRef(null);
  const agentsAbortRef = useRef(null);
  useEffect(() => () => {
    clearTimeout(savedTimerRef.current);
    agentsAbortRef.current?.abort();
  }, []);
  // 编辑乐观锁:open/save 记录磁盘 mtimeMs,保存时带回,server 不一致返 409
  // (典型:编辑期间 MCP 自动同步后台改写同一文件)。conflict = 409 返回的 {mtimeMs, content}。
  const [fileMtime, setFileMtime] = useState(null);
  const [conflict, setConflict] = useState(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  // 当前 provider 的默认模型 + 可选模型,供新建 agent 时预填 model 字段。
  const [defaultModel, setDefaultModel] = useState('sonnet');
  const [modelOptions, setModelOptions] = useState([]);
  const [newModel, setNewModel] = useState('sonnet');
  // BG5:内置预设(随 GUI 分发,移植自 oh-my-opencode-slim)。按需安装到 ~/.claude/agents。
  const [showBuiltin, setShowBuiltin] = useState(false);
  const [builtin, setBuiltin] = useState([]);
  const [installing, setInstalling] = useState('');

  const fetchBuiltin = async () => {
    try {
      const d = await (await fetch('/api/agents/builtin')).json();
      setBuiltin(Array.isArray(d?.agents) ? d.agents : []);
    } catch {}
  };
  const installBuiltin = async (names, overwrite) => {
    setInstalling(names ? names[0] : '__all__');
    try {
      await fetch('/api/agents/builtin/install', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ names, overwrite }),
      });
      invalidateSwr('agents:', { prefix: true });
      await fetchBuiltin();
      await fetchAgents(true);
    } catch {}
    setInstalling('');
  };

  const [nativeInfo, setNativeInfo] = useState(() => initialAgentsSnap?.native || null);
  const [everLoaded, setEverLoaded] = useState(() => Boolean(initialAgentsSnap)); // 只有第一次读取用整块转圈,之后刷新保留列表
  const [viewing, setViewing] = useState(null); // 只能查看的条目(非个人子代理)
  const fetchAgents = async (refresh = false) => {
    agentsAbortRef.current?.abort();
    const ac = new AbortController();
    agentsAbortRef.current = ac;
    const swrKey = `agents:${cwd}`;
    const cached = !refresh ? peekSwr(swrKey) : null;
    if (cached?.data) {
      setAgents(Array.isArray(cached.data.agents) ? cached.data.agents : []);
      setNativeInfo(cached.data.native || null);
      setEverLoaded(true);
      setLoading(false);
    } else {
      setLoading(true);
    }
    try {
      const d = await fetchSwr(
        swrKey,
        async ({ signal }) => {
          const params = [];
          if (cwd) params.push(`cwd=${encodeURIComponent(cwd)}`);
          if (refresh) params.push('refresh=1');
          const res = await fetch(`/api/agents${params.length ? `?${params.join('&')}` : ''}`, { signal });
          return res.json();
        },
        {
          ttlMs: AGENTS_SWR_TTL_MS,
          force: refresh,
          signal: ac.signal,
          onBackgroundUpdate: (next) => {
            if (ac.signal.aborted) return;
            setAgents(Array.isArray(next?.agents) ? next.agents : []);
            setNativeInfo(next?.native || null);
            setEverLoaded(true);
          },
        },
      );
      if (ac.signal.aborted) return;
      setAgents(Array.isArray(d?.agents) ? d.agents : []);
      setNativeInfo(d?.native || null);
    } catch {}
    if (agentsAbortRef.current === ac) {
      setLoading(false);
      setEverLoaded(true);
    }
  };
  const fetchAgentsRef = useRef(null);
  fetchAgentsRef.current = fetchAgents;
  useEffect(() => {
    setViewing(null);
    void fetchAgents(false);
    return () => { agentsAbortRef.current?.abort(); };
  }, [cwd]);
  useEffect(() => {
    const onPluginsChanged = () => {
      invalidateSwr('agents:', { prefix: true });
      void fetchAgentsRef.current?.(true);
    };
    window.addEventListener('cgui:plugins-changed', onPluginsChanged);
    return () => window.removeEventListener('cgui:plugins-changed', onPluginsChanged);
  }, []);

  // 取当前 provider 的默认模型与可用模型(同 /api/model,ModelSelector 用的同一源)。
  useEffect(() => {
    fetch('/api/model').then((r) => r.json()).then((d) => {
      const cur = d.model || 'sonnet';
      // 别名 + 当前 provider 的具体模型 id 一起作为下拉选项(去重)。别名在
      // 任意 provider 下都被 CLI 路由到对应模型,具体 id 适合钉死某个模型。
      // ⚠️/api/model 的 available 是【对象数组】{id,name,tier,...}(model-resolver),
      // 必须取 .id 转成字符串——否则 <option>{对象}</option> 渲染对象 → React
      // "Objects are not valid as a React child" → 生产白屏(dev 因 available 为空掩盖)。
      const ids = (Array.isArray(d.available) ? d.available : [])
        .map((x) => (typeof x === 'string' ? x : x && x.id)).filter(Boolean);
      // inherit = 继承主对话当前模型(CLI 原生支持的 model 取值)。
      const opts = Array.from(new Set(['inherit', 'sonnet', 'opus', 'haiku', cur, ...ids])).filter(Boolean);
      setDefaultModel(cur);
      setModelOptions(opts);
      setNewModel(cur);
    }).catch(() => {});
  }, []);

  // name 是 ~/.claude/agents 下的文件名(去扩展名),见 agentFileKey
  const open = async (name) => {
    setViewing(null);
    setSelected(name);
    setConflict(null);
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(name)}`);
      const d = await res.json();
      setContent(res.ok ? (d.content || '') : '');
      setFileMtime(res.ok ? (d.mtimeMs ?? null) : null);
    } catch { setContent(''); setFileMtime(null); }
  };

  const save = async (force = false) => {
    if (!selected) return;
    setSaving(true);
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(selected)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        // 不带 expectedMtimeMs = 无条件覆盖(强制覆盖/新建场景 fileMtime 为 null)。
        body: JSON.stringify({ content, ...(!force && fileMtime != null ? { expectedMtimeMs: fileMtime } : {}) }),
      });
      if (res.status === 409) {
        const d = await res.json().catch(() => null);
        if (d) setConflict({ mtimeMs: d.mtimeMs ?? null, content: d.content ?? '' });
      } else if (res.ok) {
        const d = await res.json().catch(() => null);
        setFileMtime(d?.mtimeMs ?? null);
        // 新建时 server 会把当前 MCP 同步进 tools 并回传改写后内容,刷进编辑区。
        if (typeof d?.content === 'string') setContent(d.content);
        setConflict(null);
        invalidateSwr('agents:', { prefix: true });
        setSaved(true); clearTimeout(savedTimerRef.current); savedTimerRef.current = setTimeout(() => setSaved(false), 1500); fetchAgents(true);
      }
    } catch {}
    setSaving(false);
  };

  const del = async (a) => {
    const name = agentFileKey(a);
    // window.confirm 在 Tauri WKWebView 里被屏蔽(返回 falsy)→ 删除按钮"点了没反应"。
    // 用项目自带的 confirmDialog(应用内弹层,异步返回 boolean)。
    if (!(await confirmDialog(`删除 agent「${a.name}」？\n将删除 ${a.file || `~/.claude/agents/${name}.md`}，不可恢复。`, { danger: true }))) return;
    try {
      await fetch(`/api/agents/${encodeURIComponent(name)}`, { method: 'DELETE' });
      if (selected === name) { setSelected(null); setContent(''); setFileMtime(null); setConflict(null); }
      invalidateSwr('agents:', { prefix: true });
      fetchAgents(true);
      if (showBuiltin) fetchBuiltin();
    } catch {}
  };

  // 批量删除:只作用于个人子代理(a.editable 才有删除按钮),按文件名并发调各自 DELETE 端点。
  const delOne = (name) => fetch(`/api/agents/${encodeURIComponent(name)}`, { method: 'DELETE' })
    .then(async (r) => { if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || '删除失败'); } });
  const onBatchDelete = async () => {
    const hitOpen = selected && ms.selected.has(selected);
    const res = await ms.runDelete(delOne, { noun: '个 agent' });
    if (res) {
      if (hitOpen) { setSelected(null); setContent(''); setFileMtime(null); setConflict(null); }
      fetchAgents();
      if (showBuiltin) fetchBuiltin();
      if (res.failed.length) confirmDialog(`${res.failed.length}/${res.total} 个 agent 删除失败`, { danger: false });
    }
  };

  const createNew = async () => {
    if (!/^[a-z0-9-]{1,64}$/.test(newName)) return confirmDialog('名字只能小写字母、数字、-');
    setViewing(null);
    setSelected(newName);
    setFileMtime(null); // 新文件,保存走无条件写入
    setConflict(null);
    setContent(`---\nname: ${newName}\ndescription: 此处填写该 agent 的功能概览,主对话据此判断何时调用它\nmodel: ${newModel || defaultModel}\ntools: Read, Edit, Write, Bash, TaskCreate, TaskUpdate, TaskList, AskUserQuestion, ExitPlanMode\n---\n\n此处填写该 agent 的系统提示词:说明其职责、处理方式与输出要求。\n`);
    setCreating(false); setNewName('');
  };

  // tools 校验(非阻塞):未知的非 mcp__ 工具名 → 黄色警告,仍可保存(CLI 只是静默忽略)。
  const toolTokens = selected ? parseToolsTokens(content) : null;
  const unknownTools = (toolTokens || []).filter((t) => !t.startsWith('mcp__') && t !== '*' && !KNOWN_CLI_TOOLS.has(t));
  // 编辑面板的 model 下拉:从 frontmatter 解析;null=frontmatter 不合法不显示。
  // ''(无 model 行)与 inherit 等效,显示为 inherit;手输自定义 id 直接改正文 model: 行。
  // tools 只读 chips 摘要:普通工具计数一组,mcp__<server>__* 按 server 分组。
  // 纯前端解析;toolTokens 为 null(无 frontmatter/无 tools 行)则不显示。
  let builtinToolCount = 0;
  const mcpGroups = new Map(); // server → { all: 含 __* 通配, count: 单独放行的工具数 }
  for (const t of toolTokens || []) {
    if (t.startsWith('mcp__')) {
      const rest = t.slice(5);
      const idx = rest.indexOf('__');
      const server = idx === -1 ? rest : rest.slice(0, idx);
      const g = mcpGroups.get(server) || { all: false, count: 0 };
      if (idx !== -1 && rest.slice(idx + 2) === '*') g.all = true; else g.count++;
      mcpGroups.set(server, g);
    } else builtinToolCount++;
  }
  const editModel = selected ? parseModelValue(content) : null;
  const baseModelOpts = modelOptions.length ? modelOptions : ['inherit', 'sonnet', 'opus', 'haiku'];
  const editModelOpts = editModel && editModel !== '' && !baseModelOpts.includes(editModel)
    ? [editModel, ...baseModelOpts] : baseModelOpts;

  if (!everLoaded) return <div className="flex-1 min-h-0 flex items-center justify-center py-12"><RefreshCw size={16} className="animate-spin text-ink-faint" /></div>;
  const agentsNotice = agentsNoticeOf(nativeInfo);

  return (
    <div className="flex-1 min-h-0 h-full flex flex-col">
      <div className="px-4 py-3 border-b border-canvas-deep shrink-0">
        <div className="flex items-center justify-between">
          <span className="text-[length:var(--fs-meta)] leading-[1.2] uppercase tracking-widest text-ink-faint font-body flex items-center gap-1.5">
            <Bot size={14} />Agents · {agents.length}
          </span>
          <div className="flex gap-1">
            <button onClick={() => { const n = !showBuiltin; setShowBuiltin(n); if (n) fetchBuiltin(); }}
              className={`p-1 hover:text-accent ${showBuiltin ? 'text-accent' : 'text-ink-faint'}`} title="安装内置 Agent 预设（explorer/oracle/orchestrator 等）"><Package size={14} /></button>
            <button onClick={() => setCreating(!creating)} className="p-1 text-ink-faint hover:text-accent" title="新建 agent"><Plus size={14} /></button>
            {agents.some((a) => a.editable) && <SelModeToggle selMode={ms.selMode} onToggle={() => (ms.selMode ? ms.exit() : ms.enter())} size={14} />}
            <button onClick={() => fetchAgents(true)} disabled={loading} className="p-1 text-ink-faint hover:text-ink-muted" title="刷新列表(重新从命令行读取)">
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>
        <p className="text-[length:var(--fs-ui)] text-ink-faint mt-1 font-body leading-snug">
          列出命令行在当前工作区加载的子代理及来源。个人子代理保存在 <code className="text-ink-muted">~/.claude/agents</code>,可在此编辑、删除;其他来源只能查看。对话过程中 Claude 会按需调用这些 agent 执行子任务。
        </p>
        {agentsNotice && (
          <div role="status" className="mt-1.5 px-2 py-1 rounded bg-amber-500/10 text-[length:var(--fs-ui)] text-[var(--cg-warn-ink)] font-body leading-snug break-words">
            {agentsNotice}
          </div>
        )}
      </div>

      {creating && (
        <div className="px-4 py-2 border-b border-canvas-deep bg-canvas-warm/40 space-y-1.5 shrink-0">
          <div className="flex gap-1.5 items-center">
            <input value={newName} onChange={(e) => setNewName(e.target.value)}
              placeholder="agent-name"
              className="flex-1 bg-canvas border border-canvas-deep rounded px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-mono" />
            <UiSelect
              data-testid="agent-new-model-select"
              aria-label="新建子代理模型"
              size="sm"
              value={newModel}
              onChange={setNewModel}
              options={baseModelOpts.map((m) => ({ value: m, label: m }))}
              title="这个助手默认用哪个模型"
              className="bg-canvas font-mono max-w-[140px]"
            />
            <button onClick={createNew} className="btn-accent text-[length:var(--fs-ui)] leading-[1.2] px-2 py-1">创建</button>
          </div>
          <p className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
            默认使用当前服务商的默认模型（<code className="text-ink-muted">{defaultModel}</code>）。可单独为该 agent 指定模型，与主对话不同。
          </p>
        </div>
      )}

      {showBuiltin && (
        <div className="px-4 py-2 border-b border-canvas-deep bg-canvas-warm/40 shrink-0">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[length:var(--fs-meta)] leading-[1.2] uppercase tracking-wider text-ink-faint font-body">内置 agent 预设 · 来自 oh-my-opencode-slim</span>
            <button onClick={() => installBuiltin(null, false)} disabled={!!installing}
              className="btn-accent text-[length:var(--fs-ui)] leading-[1.2] px-2 py-0.5 flex items-center gap-1"><Download size={14} />全部安装</button>
          </div>
          <div className="space-y-1">
            {builtin.map((a) => (
              <div key={a.name} className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
                <span className="font-mono text-ink-soft w-[88px] shrink-0 truncate">{a.name}</span>
                <span className="text-ink-faint font-mono shrink-0">{a.model || '继承'}</span>
                <span className="flex-1 text-ink-faint truncate">{a.description}</span>
                {a.installed ? (
                  <button onClick={() => installBuiltin([a.name], true)} disabled={!!installing}
                    className="text-[length:var(--fs-ui)] leading-[1.2] px-1.5 py-0.5 rounded text-ink-faint hover:text-accent shrink-0" title="覆盖重装">已装·覆盖</button>
                ) : (
                  <button onClick={() => installBuiltin([a.name], false)} disabled={!!installing}
                    className="text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded bg-accent/15 text-accent hover:bg-accent/25 shrink-0">安装</button>
                )}
              </div>
            ))}
            {builtin.length === 0 && <p className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">加载中…</p>}
          </div>
          <p className="text-[length:var(--fs-ui)] text-ink-faint mt-1.5 font-body leading-snug">
            安装后即为可编辑的普通 agent。<code className="text-ink-muted">orchestrator</code> 可在输入框旁的 agent 开关中选为主导,自动分配 explorer/oracle/fixer 等执行子任务。
          </p>
        </div>
      )}

      {ms.selMode && <BatchBar count={ms.count} busy={ms.busy} onDelete={onBatchDelete} onExit={ms.exit} noun="个 agent"
        allIds={agents.filter((a) => a.editable).map(agentFileKey)} onSetAll={ms.setAll} selectedSet={ms.selected} />}
      <div className="flex-1 min-h-0 overflow-hidden flex">
        <div className="w-[168px] border-r border-canvas-deep overflow-y-auto shrink-0">
          {agents.length === 0 && (
            <div className="p-3 text-center space-y-2">
              <p className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">无 agent</p>
              <button onClick={() => { setShowBuiltin(true); fetchBuiltin(); }}
                className="btn-accent text-[length:var(--fs-ui)] leading-[1.2] px-2 py-1">从内置预设创建</button>
            </div>
          )}
          {agents.map((a) => {
            // 只有个人子代理(editable)可编辑、可删、可多选;其余点开只能查看
            const key = agentFileKey(a);
            const canSel = ms.selMode && a.editable;
            const active = a.editable ? selected === key : (viewing && agentRowId(viewing) === agentRowId(a));
            const onRow = () => {
              if (canSel) return ms.toggle(key);
              if (ms.selMode) return;
              if (a.editable) return open(key);
              setSelected(null); setContent(''); setFileMtime(null); setConflict(null);
              setViewing(a);
            };
            return (
            <div key={agentRowId(a)} className="group relative flex items-start">
              {canSel && <SelCheckbox checked={ms.selected.has(key)} onClick={() => ms.toggle(key)} size={14} className="ml-1.5 mt-2" />}
              <button onClick={onRow}
                className={`flex-1 min-w-0 sidebar-item text-left px-3 py-1.5 text-[length:var(--fs-ui)] leading-[1.2] font-body ${active ? 'active text-accent' : 'text-ink-soft'} ${ms.selMode && !a.editable ? 'opacity-40' : ''} ${a.editable && !ms.selMode ? 'pr-11' : ''}`}
                title={ms.selMode && !a.editable ? '只有个人子代理可以删除' : (a.description || a.name)}>
                <div className="flex items-center min-w-0">
                  <FileText size={14} className="shrink-0 mr-1 text-ink-faint" />
                  <span className="truncate">{a.name}</span>
                </div>
                <div className="mt-0.5 flex flex-wrap gap-1 text-[length:var(--fs-ui)] leading-tight">
                  <span className="px-1 py-px rounded bg-canvas-deep text-ink-faint">{agentSourceLabel(a)}</span>
                  {a.loaded === false && <span className="px-1 py-px rounded bg-amber-500/15 text-[var(--cg-warn-ink)]">命令行未加载</span>}
                  {a.shadowedBy === 'project' && <span className="px-1 py-px rounded bg-amber-500/15 text-[var(--cg-warn-ink)]">已被工作区同名子代理覆盖</span>}
                </div>
              </button>
              {!ms.selMode && a.editable && (
                <div className="absolute right-1 top-1 flex opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                  <button onClick={() => open(key)} title="编辑该子代理"
                    className="p-1 rounded text-ink-faint hover:text-accent cg-hover"><Pencil size={14} /></button>
                  <button onClick={() => del(a)} title="删除该子代理"
                    className="p-1 rounded text-ink-faint hover:text-red-500 cg-hover"><Trash2 size={14} /></button>
                </div>
              )}
            </div>
            );
          })}
        </div>

        <div className="flex-1 min-w-0 min-h-0 flex flex-col">
          {selected ? (
            <>
              <div className="px-3 py-2 border-b border-canvas-deep flex items-center justify-between gap-2">
                <span className="text-[length:var(--fs-ui)] leading-[1.2] font-mono text-ink-soft truncate">{selected}.md</span>
                <button onClick={() => save()} disabled={saving} className="btn-accent flex items-center gap-1 text-[length:var(--fs-ui)] leading-[1.2] px-2 py-0.5">
                  {saved ? <Check size={14} /> : <Save size={14} />}
                  {saved ? '已存' : saving ? '…' : '保存'}
                </button>
              </div>
              {conflict && (
                <div className="px-3 py-2 border-b border-amber-500/30 bg-amber-500/10 text-[length:var(--fs-ui)] text-[var(--cg-warn-ink)] font-body leading-snug shrink-0 space-y-1">
                  <p>保存已中止:文件在编辑期间被修改(可能是 MCP 自动同步改写了 tools 字段),请查看差异后重试。</p>
                  <div className="flex gap-2">
                    <button onClick={() => { setContent(conflict.content); setFileMtime(conflict.mtimeMs); setConflict(null); }}
                      className="px-1.5 py-0.5 rounded bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] hover:bg-[var(--cg-hover)]"
                      title="用磁盘上的最新内容替换编辑区(丢弃本次未保存的修改)">加载最新</button>
                    <button onClick={() => save(true)}
                      className="px-1.5 py-0.5 rounded bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] hover:bg-[var(--cg-hover)]"
                      title="用编辑区内容覆盖磁盘文件(丢弃外部改动,含 MCP 同步结果)">强制覆盖</button>
                  </div>
                </div>
              )}
              {(editModel !== null || toolTokens) && (
                <div className="px-3 py-1.5 border-b border-canvas-deep bg-canvas-warm/40 flex flex-wrap items-center gap-1 shrink-0">
                  {editModel !== null && (
                    <UiSelect
                      data-testid="agent-edit-model-select"
                      aria-label="编辑子代理模型"
                      size="sm"
                      value={editModel === '' ? 'inherit' : editModel}
                      onChange={(v) => setContent(withModelValue(content, v))}
                      options={editModelOpts.map((m) => ({ value: m, label: m }))}
                      title="该 agent 使用的模型;inherit 表示继承主对话当前模型。自定义模型 id 可在正文 model: 行手输"
                      className="bg-canvas font-mono max-w-[120px] shrink-0"
                    />
                  )}
                  {toolTokens && (
                    <>
                      <span title="tools 字段解析摘要(只读)。MCP 面板增删 MCP 时会自动改写此字段"
                        className="text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded bg-canvas border border-canvas-deep text-ink-muted font-mono">内置工具 ×{builtinToolCount}</span>
                      {[...mcpGroups].map(([server, g]) => (
                        <span key={server} className="text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded bg-accent/10 border border-canvas-deep text-accent font-mono">
                          {server}({g.all ? '全部工具' : `${g.count} 个工具`})
                        </span>
                      ))}
                    </>
                  )}
                </div>
              )}
              {unknownTools.length > 0 && (
                <div className="px-3 py-1.5 border-b border-canvas-deep bg-amber-500/10 text-[length:var(--fs-ui)] text-[var(--cg-warn-ink)] font-body leading-snug shrink-0">
                  以下工具名不在当前 CLI 内置工具集,保存后会被 CLI 静默忽略:<code className="font-mono">{unknownTools.join('、')}</code>。
                  {unknownTools.filter((t) => STALE_TOOL_HINTS[t]).map((t) => `${t} ${STALE_TOOL_HINTS[t]};`).join('')}
                  若为 MCP 工具需写完整前缀 <code className="font-mono">mcp__服务器名__工具名</code>。
                </div>
              )}
              <textarea value={content} onChange={(e) => setContent(e.target.value)} spellCheck={false}
                className="flex-1 min-h-0 bg-canvas-warm border-0 p-3 text-[length:var(--fs-ui)] font-mono text-ink-soft resize-none focus:outline-none leading-relaxed" />
              <div className="px-3 py-2 border-t border-canvas-deep bg-canvas-warm/40 text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug shrink-0">
在 MCP 面板添加/删除 MCP 时,会自动把 <code className="text-ink-muted">mcp__服务器名__*</code> 同步进所有 agent 的 <code className="text-ink-muted">tools</code>,无需手动维护。如需精确控制(只放行单个工具或从某 agent 移除),可在上方手改:<code className="text-ink-muted">mcp__服务器名__*</code> 放行该服务器全部工具,<code className="text-ink-muted">mcp__服务器名__工具名</code> 仅放行单个;删掉对应条目即禁用。<code className="text-ink-muted">tools</code> 字段整行删除则继承全部工具(含所有 MCP)。
              </div>
            </>
          ) : viewing ? (
            <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2 font-body">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-soft break-all">{viewing.name}</span>
                <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-px rounded bg-canvas-deep text-ink-faint">{agentSourceLabel(viewing)}</span>
              </div>
              {(viewing.model || viewing.plugin) && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint space-x-3">
                  {viewing.model && <span>模型 <code className="text-ink-muted">{viewing.model}</code></span>}
                  {viewing.plugin && <span>插件 <code className="text-ink-muted">{viewing.plugin}</code></span>}
                </div>
              )}
              <p className="text-[length:var(--fs-ui)] text-ink-muted leading-relaxed whitespace-pre-wrap break-words">{viewing.description || '命令行没有给出说明。'}</p>
              <p className="text-[length:var(--fs-ui)] text-ink-faint leading-snug break-all">{readOnlyHint(viewing)}</p>
            </div>
          ) : (
            <p className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint p-6 text-center font-body">选择左侧 agent 编辑</p>
          )}
        </div>
      </div>
    </div>
  );
}
