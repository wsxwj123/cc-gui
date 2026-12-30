import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  X, Plus, Trash2, RefreshCw, ExternalLink, ArrowLeft, Search, ChevronRight,
  Eye, EyeOff, FolderOpen,
} from './Icon.jsx';
import {
  BUILTIN_MCP_SERVERS,
  findBuiltinMcp,
  classifyMcpRuntime,
  isAbsoluteFsPath,
  isZoteroLocalEnabled,
  applyBuiltinMcpEnvCleanup,
  extractBuiltinArgDirectories,
  isSecretEnvKey,
  validateBuiltinMcpInput,
} from '../utils/builtinMcpServers.js';
import { pickDirectory } from '../utils/pickDirectory.js';
import { openExternalUrl } from '../utils/openExternal.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import { useStore } from '../stores/sessionStore.js';
import { UiSelect } from './UiSelect.jsx';

// r229:编辑现有服务器时的工具清单(GET /api/mcp/:name/tools,接口文件 2.3)。
const TOOL_STATUS_TEXT = {
  'needs-session': '在这个工作区发一条消息后可查看',
  'needs-auth': '这个服务器需要授权(needs-auth):在服务器卡片上点「登录」完成授权后再查看。',
  disabled: '这个服务器在这个工作区已停用,命令行不会启动它;在面板里启用后再查看。',
};
function toolsViewOf(status, d) {
  if (status === 409 && d?.code === 'MCP_NAME_UNSUPPORTED' && typeof d.error === 'string' && d.error) return { kind: 'message', text: d.error };
  if (status !== 200) return { kind: 'error', text: (typeof d?.error === 'string' && d.error) || `读取失败(HTTP ${status})` };
  if (d?.status === 'connected' && Array.isArray(d.tools)) return { kind: 'list', tools: d.tools };
  const sm = typeof d?.serverMessage === 'string' ? d.serverMessage.trim() : '';
  if (d?.status === 'failed') {
    const errText = (typeof d.error === 'string' && d.error.trim()) || '';
    if (errText && sm && !errText.includes(sm)) return { kind: 'error', text: `${errText}\n服务端返回：${sm}` };
    return { kind: 'error', text: errText || sm || '连接失败,命令行没有给出原因' };
  }
  const base = TOOL_STATUS_TEXT[d?.status] || `状态:${String(d?.status || '未知')}`;
  const errExtra = typeof d?.error === 'string' && d.error.trim() && d.status !== 'needs-session' ? `\n${d.error.trim()}` : '';
  const smExtra = sm && d?.status !== 'needs-session' && !errExtra.includes(sm) ? `\n服务端返回：${sm}` : '';
  return { kind: 'message', text: base + errExtra + smExtra };
}
const toolAnnotationTags = (t) => [
  t.readOnly === true && '只读',
  t.destructive === true && '破坏性',
  t.openWorld === true && '访问外部',
].filter(Boolean);

// 与 server/routes/mcp.js 严格同构的双引号专用命令行解析/转义（保真空串、单引号与尾部反斜杠）
function parseClientCommandLine(str) {
  const s = String(str ?? '');
  const tokens = [];
  let cur = '';
  let inQuote = false;
  let hasToken = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (!inQuote && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (inQuote) {
      if (ch === '\\') {
        let bs = 0;
        while (i + bs < s.length && s[i + bs] === '\\') bs += 1;
        if (i + bs < s.length && s[i + bs] === '"') {
          cur += '\\'.repeat(Math.floor(bs / 2));
          if (bs % 2 === 1) cur += '"';
          else inQuote = false;
          i += bs;
        } else {
          cur += '\\'.repeat(bs);
          i += bs - 1;
        }
        continue;
      }
      if (ch === '"') {
        inQuote = false;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return { command: tokens[0] || '', args: tokens.slice(1) };
}

function formatClientCommandLine(command, args = []) {
  const raw = [];
  if (command) raw.push(String(command));
  for (const a of (Array.isArray(args) ? args : [])) raw.push(String(a ?? ''));
  return raw.map((tok) => {
    if (tok === '') return '""';
    if (/\s|"/.test(tok)) {
      return `"${tok.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
    }
    return tok;
  }).join(' ');
}

const TRANSPORTS = [
  { v: 'stdio', label: '命令行 (stdio)' },
  { v: 'http', label: 'HTTP 请求 (http)' },
  { v: 'sse', label: 'SSE 请求 (sse, 不推荐)' },
];
const SCOPES = [
  { v: 'user', label: 'user · 所有项目可用' },
  { v: 'project', label: 'project · 仅当前项目(.mcp.json)' },
  { v: 'local', label: 'local · 仅本机当前项目' },
];
const HEADER_KEY_RE = /^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/;

export function McpForm({ editing, seed, onClose, onSaved, isRestricted = false }) {
  const selectIdPrefix = useId();
  const templateSelectId = `${selectIdPrefix}-template`;
  const transportSelectId = `${selectIdPrefix}-transport`;
  const scopeSelectId = `${selectIdPrefix}-scope`;
  const remoteAuth = useStore((s) => s.remoteAuth);
  const effectiveRestricted = Boolean(isRestricted || !remoteAuth?.resolved || remoteAuth?.isLocal !== true);
  const isEdit = !!editing;
  const seedTransport = editing?.transport || 'stdio';
  const seedCmd = editing?.command
    ? formatClientCommandLine(editing.command, editing.args || [])
    : '';

  const [refining, setRefining] = useState(isEdit);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [warn, setWarn] = useState('');

  const [name, setName] = useState(editing?.name || '');
  const [label, setLabel] = useState('');
  const [transport, setTransport] = useState(seedTransport);
  const [commandLine, setCommandLine] = useState(seedTransport === 'stdio' ? seedCmd : '');
  const [url, setUrl] = useState(seedTransport !== 'stdio' ? (editing?.command || '') : '');
  const [scope, setScope] = useState('user');
  const [autoApprove, setAutoApprove] = useState(false);
  const [envRows, setEnvRows] = useState([]); // [{k,v,hint?,required?,secret?}]
  const [headerRows, setHeaderRows] = useState([]); // [{k,v,hint?}]
  const [revealedEnv, setRevealedEnv] = useState(() => new Set());
  const [revealedHeader, setRevealedHeader] = useState(() => new Set());

  // 模板引导与结构化状态（r360）
  const [selectedTemplateId, setSelectedTemplateId] = useState(null);
  const [tplMeta, setTplMeta] = useState(null);
  const [zoteroMode, setZoteroMode] = useState('local'); // 'local' | 'web'
  const [fsDirs, setFsDirs] = useState([]); // Filesystem 允许访问的目录列表
  const [fsManualInput, setFsManualInput] = useState('');
  const [pickingDir, setPickingDir] = useState(false);
  const [allowIncomplete, setAllowIncomplete] = useState(false);
  const [missingFields, setMissingFields] = useState([]);
  // 保存结构化 command/args：编辑未动命令框或 filesystem 使用目录芯片时直传结构化参数保真
  const [structuredCmd, setStructuredCmd] = useState(null);

  const fsInputRef = useRef(null);
  const envInputRefs = useRef(new Map());

  const activeTemplate = selectedTemplateId ? findBuiltinMcp(selectedTemplateId) : null;
  const isFilesystemTemplate = activeTemplate?.argRule?.kind === 'directory-list';
  const isZoteroTemplate = activeTemplate?.id === 'zotero';

  const [toolsState, setToolsState] = useState({ open: false, loading: false, list: null, err: '', note: '' });
  const [toolsBusy, setToolsBusy] = useState('');
  const toolsCwd = useStore((s) => s.selectedProject?.path) || '';
  const toolsSessionId = useStore((s) => {
    const ss = s.selectedSession;
    const sp = s.selectedProject;
    if (!ss?.sessionId || !sp) return '';
    const same = (ss.projectHash && sp.hash && ss.projectHash === sp.hash) || (ss.projectPath && sp.path && ss.projectPath === sp.path);
    return same ? ss.sessionId : '';
  });

  const [uvStatus, setUvStatus] = useState('idle'); // idle|checking|ok|missing|launched
  const checkUv = async () => {
    setUvStatus('checking');
    try {
      const r = await fetch('/api/env-check', { cache: 'no-store' });
      const d = await r.json();
      const installed = Boolean(d?.uv?.installed || d?.toolchain?.uv?.installed);
      setUvStatus(installed ? 'ok' : 'missing');
    } catch { setUvStatus('idle'); }
  };
  const installUv = async () => {
    if (effectiveRestricted) return;
    try {
      const r = await fetch('/api/env-check/install', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'uv' }),
      });
      const d = await r.json();
      if (d.ok) setUvStatus('launched');
    } catch {}
  };

  const dirtyRef = useRef(false);
  const commandLineDirtyManuallyRef = useRef(false);

  useEffect(() => {
    const onEsc = (e) => {
      if (e.key !== 'Escape' || e.repeat || isImeKeydown(e)) return;
      if (document.querySelector('[data-cgui-confirm], [data-cgui-popover-open="1"]')) return;
      e.preventDefault();
      e.stopPropagation();
      onClose?.();
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [onClose]);

  const [regOpen, setRegOpen] = useState(false);
  const [regQuery, setRegQuery] = useState('');
  const [regItems, setRegItems] = useState(null);
  const [regLoading, setRegLoading] = useState(false);
  const [regErr, setRegErr] = useState('');
  useEffect(() => {
    if (!regOpen || !regQuery.trim()) { setRegItems(null); setRegErr(''); setRegLoading(false); return; }
    let alive = true;
    const t = setTimeout(async () => {
      setRegLoading(true); setRegErr('');
      try {
        const r = await fetch(`/api/mcp/registry-search?q=${encodeURIComponent(regQuery.trim())}`);
        const d = await r.json();
        if (!alive) return;
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        setRegItems(d.items || []);
      } catch (e) { if (alive) { setRegErr(e.message); setRegItems(null); } }
      if (alive) setRegLoading(false);
    }, 400);
    return () => { alive = false; clearTimeout(t); };
  }, [regOpen, regQuery]);

  const applyRegistryItem = (it) => {
    setSelectedTemplateId(null);
    setFsDirs([]);
    setStructuredCmd(null);
    commandLineDirtyManuallyRef.current = false;
    setAllowIncomplete(false);
    setMissingFields([]);
    setName(it.id || '');
    setLabel('');
    setTransport(it.transport || 'stdio');
    if (it.transport === 'stdio') { setCommandLine(it.commandLine || ''); setUrl(''); }
    else { setUrl(it.url || ''); setCommandLine(''); }
    setEnvRows((it.env || []).map((e) => ({ k: e.k, v: '', hint: e.hint || '', secret: isSecretEnvKey(e.k) })));
    setHeaderRows((it.headers || []).map((h) => ({ k: h.k, v: '', hint: h.hint || '' })));
    setTplMeta(it.repository ? { note: '来自 MCP 注册表,配置已预填,确认或修改后点「添加」。', repo: it.name, docs: it.repository } : null);
    if (/^uvx?\s/.test(it.commandLine || '')) checkUv(); else setUvStatus('idle');
    dirtyRef.current = true;
    setErr('');
  };

  useEffect(() => { if (!isEdit && seed) applyRegistryItem(seed); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 同步更新 Filesystem 的目录数组到命令框与结构化命令
  const syncFilesystemDirs = (nextDirs) => {
    setFsDirs(nextDirs);
    const tpl = findBuiltinMcp('filesystem');
    const baseParsed = parseClientCommandLine(tpl?.commandLine || 'npx -y @modelcontextprotocol/server-filesystem');
    const nextArgs = [...baseParsed.args, ...nextDirs];
    setStructuredCmd({ command: baseParsed.command, args: nextArgs });
    setCommandLine(formatClientCommandLine(baseParsed.command, nextArgs));
    dirtyRef.current = true;
    setMissingFields((prev) => prev.filter((f) => f !== 'directories'));
    setErr('');
  };

  const handlePickFsDir = async () => {
    if (effectiveRestricted || pickingDir) return;
    setPickingDir(true);
    try {
      const res = await pickDirectory({ prompt: '选择允许 Filesystem MCP 访问的目录' });
      const picked = typeof res?.path === 'string' ? res.path.trim() : '';
      if (picked && !fsDirs.includes(picked)) {
        syncFilesystemDirs([...fsDirs, picked]);
      }
    } catch (e) {
      setErr(`打开目录选择器失败：${e.message || e}，可直接手动输入绝对路径。`);
    } finally {
      setPickingDir(false);
    }
  };

  const addManualFsDir = () => {
    const val = fsManualInput.trim();
    if (!val) return;
    if (!isAbsoluteFsPath(val)) {
      setMissingFields((prev) => (prev.includes('directories') ? prev : [...prev, 'directories']));
      setErr(`目录路径「${val}」不是有效的绝对路径，请输入绝对路径（如 /Users/you/project 或 D:\\Projects，禁止相对路径或 ~/）。`);
      return;
    }
    if (!fsDirs.includes(val)) {
      syncFilesystemDirs([...fsDirs, val]);
    }
    setFsManualInput('');
  };

  const removeFsDir = (idx) => {
    const next = fsDirs.filter((_, i) => i !== idx);
    syncFilesystemDirs(next);
  };

  const applyZoteroMode = (modeId, curRows = null) => {
    const tpl = findBuiltinMcp('zotero');
    const rows = curRows || envRows;
    const map = {};
    for (const r of rows) {
      if (r.k.trim()) map[r.k.trim()] = r.v ?? '';
    }
    setZoteroMode(modeId);
    setMissingFields([]);
    setErr('');
    if (modeId === 'local') {
      const cleaned = applyBuiltinMcpEnvCleanup('zotero', { ...map, ZOTERO_LOCAL: 'true' });
      const localMeta = tpl?.env?.find((e) => e.k === 'ZOTERO_LOCAL');
      const nextRows = [{ k: 'ZOTERO_LOCAL', v: 'true', hint: localMeta?.hint || '', secret: false }];
      for (const [k, v] of Object.entries(cleaned)) {
        if (k === 'ZOTERO_LOCAL') continue;
        nextRows.push({ k, v, secret: isSecretEnvKey(k, tpl) });
      }
      setEnvRows(nextRows);
      return;
    }
    // Web API 模式：清 ZOTERO_LOCAL，展示必填 ZOTERO_API_KEY / ZOTERO_LIBRARY_ID 及可选 ZOTERO_LIBRARY_TYPE
    const cleaned = { ...map };
    delete cleaned.ZOTERO_LOCAL;
    const webKeys = ['ZOTERO_API_KEY', 'ZOTERO_LIBRARY_ID', 'ZOTERO_LIBRARY_TYPE'];
    const nextRows = webKeys.map((k) => {
      const meta = tpl?.env?.find((e) => e.k === k);
      return {
        k,
        v: cleaned[k] ?? (k === 'ZOTERO_LIBRARY_TYPE' ? '' : ''),
        hint: meta?.hint || '',
        required: k === 'ZOTERO_API_KEY' || k === 'ZOTERO_LIBRARY_ID',
        secret: Boolean(meta?.secret || isSecretEnvKey(k, tpl)),
      };
    });
    for (const [k, v] of Object.entries(cleaned)) {
      if (!webKeys.includes(k)) nextRows.push({ k, v, secret: isSecretEnvKey(k, tpl) });
    }
    setEnvRows(nextRows);
  };

  const applyTemplate = (id) => {
    const t = findBuiltinMcp(id);
    if (!t) return;
    setSelectedTemplateId(t.id);
    commandLineDirtyManuallyRef.current = false;
    setAllowIncomplete(false);
    setMissingFields([]);
    setRevealedEnv(new Set());
    setName(t.id);
    setLabel(t.name);
    setTransport(t.transport);
    if (t.transport === 'stdio') {
      const parsed = parseClientCommandLine(t.commandLine || '');
      setCommandLine(t.commandLine || '');
      setStructuredCmd(t.argRule?.kind === 'directory-list' ? parsed : null);
      setUrl('');
    } else {
      setUrl(t.url || '');
      setCommandLine('');
      setStructuredCmd(null);
    }
    setFsDirs([]);
    setFsManualInput('');
    setHeaderRows([]);
    setTplMeta({ note: t.note, setupGuide: t.setupGuide, needsArg: t.needsArg, repo: t.repo, docs: t.docs, authType: t.authType });
    if (t.id === 'zotero') {
      applyZoteroMode('local', []);
    } else {
      setEnvRows((t.env || []).map((e) => ({
        k: e.k,
        v: '',
        hint: e.hint || '',
        required: Boolean(e.required),
        secret: Boolean(e.secret || isSecretEnvKey(e.k, t)),
      })));
    }
    if (t.runtime === 'uvx' || /^uvx?\s/.test(t.commandLine || '')) checkUv();
    else setUvStatus('idle');
    dirtyRef.current = true;
    setErr('');
  };

  useEffect(() => {
    if (!isEdit) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(`/api/mcp/${encodeURIComponent(editing.name)}/config`);
        const d = await r.json();
        if (cancelled) return;
        if (!r.ok) throw new Error(d.error || '读取配置失败');
        setName(d.name || editing.name);
        setLabel(d.label || '');
        setScope(d.scope || 'user');
        setAutoApprove(!!d.autoApprove);
        const maybeTpl = findBuiltinMcp(d.name || editing.name);
        setEnvRows(Object.entries(d.env || {}).map(([k, v]) => ({
          k,
          v: String(v),
          secret: isSecretEnvKey(k, maybeTpl),
        })));
        setHeaderRows(Object.entries(d.headers || {}).map(([k, v]) => ({ k, v: String(v) })));
        if (!dirtyRef.current) {
          setTransport(d.transport || 'stdio');
          setCommandLine(d.commandLine || '');
          setUrl(d.url || '');
          if (d.transport === 'stdio' && typeof d.command === 'string' && Array.isArray(d.args)) {
            setStructuredCmd({ command: d.command, args: d.args });
            // 若是 filesystem 编辑回显，自动兼容 Windows node.exe + npx-cli.js 偏移提取目录
            if (maybeTpl?.argRule?.kind === 'directory-list') {
              setFsDirs(extractBuiltinArgDirectories(maybeTpl, d.command, d.args));
            }
          }
          if (maybeTpl?.id === 'zotero') {
            setZoteroMode(isZoteroLocalEnabled(d.env || {}) ? 'local' : 'web');
          }
        }
      } catch (e) {
        if (!cancelled) setErr(e.message);
      } finally {
        if (!cancelled) setRefining(false);
      }
    })();
    return () => { cancelled = true; };
  }, [isEdit, editing]);

  const setEnv = (i, key, val) => {
    setEnvRows((rows) => rows.map((r, idx) => idx === i ? { ...r, [key]: val } : r));
    if (key === 'v') {
      const envKey = envRows[i]?.k?.trim();
      if (envKey) setMissingFields((prev) => prev.filter((f) => f !== envKey));
      setErr('');
    }
  };
  const addEnv = () => setEnvRows((rows) => [...rows, { k: '', v: '' }]);
  const delEnv = (i) => setEnvRows((rows) => rows.filter((_, idx) => idx !== i));
  const setHeader = (i, key, val) => setHeaderRows((rows) => rows.map((r, idx) => idx === i ? { ...r, [key]: val } : r));
  const addHeader = () => setHeaderRows((rows) => [...rows, { k: '', v: '' }]);
  const delHeader = (i) => setHeaderRows((rows) => rows.filter((_, idx) => idx !== i));

  const toggleRevealEnv = (idx) => {
    setRevealedEnv((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };
  const toggleRevealHeader = (idx) => {
    setRevealedHeader((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const buildCurrentEnvObject = () => {
    const raw = {};
    for (const { k, v } of envRows) {
      if (k.trim()) raw[k.trim()] = v ?? '';
    }
    return selectedTemplateId ? applyBuiltinMcpEnvCleanup(selectedTemplateId, raw) : raw;
  };

  const buildCurrentCommandPayload = () => {
    if (isFilesystemTemplate && structuredCmd && !commandLineDirtyManuallyRef.current) {
      return { command: structuredCmd.command, args: structuredCmd.args };
    }
    if (isEdit && structuredCmd && !dirtyRef.current) {
      return { command: structuredCmd.command, args: structuredCmd.args };
    }
    return parseClientCommandLine(commandLine);
  };

  const loadTools = async (refresh = false) => {
    if (effectiveRestricted) return;
    if (isEdit && !toolsCwd) {
      setToolsState({ open: true, loading: false, list: null, err: '', note: '选择一个工作区后可查看工具' });
      return;
    }
    setToolsState((s) => ({ ...s, open: true, loading: true, err: '', note: '' }));
    try {
      if (isEdit) {
        const params = [`cwd=${encodeURIComponent(toolsCwd)}`];
        if (toolsSessionId) params.push(`sessionId=${encodeURIComponent(toolsSessionId)}`);
        if (refresh) params.push('refresh=1');
        const r = await fetch(`/api/mcp/${encodeURIComponent(editing.name)}/tools?${params.join('&')}`);
        const d = await r.json().catch(() => ({}));
        const v = toolsViewOf(r.status, d);
        setToolsState({ open: true, loading: false, list: v.kind === 'list' ? v.tools : null, err: v.kind === 'error' ? v.text : '', note: v.kind === 'message' ? v.text : '' });
        return;
      }
      const cmdPayload = buildCurrentCommandPayload();
      const envObj = buildCurrentEnvObject();
      const r = await fetch('/api/mcp/preview-tools', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transport,
          command: cmdPayload.command,
          args: cmdPayload.args,
          env: envObj,
        }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || `${r.status}`);
      const mirrorNote = d.viaMirror ? '（已自动通过国内镜像完成首次依赖拉取）' : '';
      setToolsState({ open: true, loading: false, list: d.tools, err: '', note: [d.note, mirrorNote].filter(Boolean).join(' ') });
    } catch (e) {
      setToolsState({ open: true, loading: false, list: null, err: e.message, note: '' });
    }
  };

  useEffect(() => {
    if (isEdit && toolsState.open) loadTools();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, editing?.name, toolsCwd, toolsSessionId]);

  const toggleTool = async (toolName, nextEnabled) => {
    if (effectiveRestricted || toolsBusy) return;
    setToolsBusy(toolName);
    const nextList = toolsState.list.map((t) => t.name === toolName ? { ...t, enabled: nextEnabled } : t);
    const disabled = nextList.filter((t) => !t.enabled).map((t) => t.name);
    try {
      const r = await fetch(`/api/mcp/${encodeURIComponent(editing.name)}/tools`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ disabled }),
      });
      if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || `${r.status}`); }
      setToolsState((s) => ({ ...s, list: nextList }));
    } catch (e) {
      setToolsState((s) => ({ ...s, err: `保存失败:${e.message}` }));
    } finally { setToolsBusy(''); }
  };

  const isStdio = transport === 'stdio';
  const badHeaderKeys = isStdio ? [] : headerRows.map((r) => r.k.trim()).filter((k) => k && !HEADER_KEY_RE.test(k));

  // 实时检查内置模板是否存在未填必填项（驱动「仍要先保存（稍后补填）」提示与占位保存逻辑）
  const liveTemplateValidation = (() => {
    if (!selectedTemplateId) return { ok: true, missingFields: [], message: '' };
    const envObj = buildCurrentEnvObject();
    const cmdPayload = isStdio ? buildCurrentCommandPayload() : { command: '', args: [] };
    return validateBuiltinMcpInput(selectedTemplateId, {
      transport,
      command: cmdPayload.command,
      args: cmdPayload.args,
      env: envObj,
      url,
    });
  })();

  // 当勾选「仍要先保存」后用户又补齐全部必填项时，自动复位 allowIncomplete，确保保存后恢复正常自动探测
  useEffect(() => {
    if (selectedTemplateId && liveTemplateValidation.ok && allowIncomplete) {
      setAllowIncomplete(false);
    }
  }, [selectedTemplateId, liveTemplateValidation.ok, allowIncomplete]);

  const focusFirstMissingField = (fields) => {
    if (!Array.isArray(fields) || fields.length === 0) return;
    const first = fields[0];
    if (first === 'directories') {
      fsInputRef.current?.focus?.();
      return;
    }
    const el = envInputRefs.current.get(first);
    el?.focus?.();
  };

  const save = async () => {
    if (effectiveRestricted) return;
    setErr('');
    setWarn('');
    setMissingFields([]);
    if (!name.trim()) { setErr('ID 不能为空'); return; }
    if (isStdio && !commandLine.trim()) { setErr('命令不能为空'); return; }
    if (!isStdio && !url.trim()) { setErr('URL 不能为空'); return; }

    const env = buildCurrentEnvObject();
    const headers = {};
    if (!isStdio) for (const { k, v } of headerRows) { if (k.trim()) headers[k.trim()] = v; }

    let cmdPayload = null;
    if (isStdio) {
      cmdPayload = buildCurrentCommandPayload();
      if (!cmdPayload.command) { setErr('命令不能为空'); return; }
    }

    // 内置模板前置强校验（勾选「仍要先保存」时放行占位保存）
    let savedAsIncomplete = false;
    if (selectedTemplateId) {
      const v = validateBuiltinMcpInput(selectedTemplateId, {
        transport,
        command: cmdPayload?.command || '',
        args: cmdPayload?.args || [],
        env,
        url,
      });
      if (!v.ok) {
        if (!allowIncomplete) {
          setErr(v.message);
          setMissingFields(v.missingFields || []);
          focusFirstMissingField(v.missingFields);
          return;
        }
        savedAsIncomplete = true;
      }
    }

    const useStructuredSubmit = isStdio && (
      (isFilesystemTemplate && !commandLineDirtyManuallyRef.current)
      || (isEdit && structuredCmd && !dirtyRef.current)
    );
    const body = {
      name: name.trim(),
      transport,
      ...(useStructuredSubmit
        ? { command: cmdPayload.command, args: cmdPayload.args }
        : { commandLine }),
      url,
      scope,
      autoApprove,
      label,
      env,
      headers,
      ...(selectedTemplateId ? { templateId: selectedTemplateId, allowIncomplete: Boolean(allowIncomplete) } : {}),
    };

    setSaving(true);
    try {
      const r = isEdit
        ? await fetch(`/api/mcp/${encodeURIComponent(editing.name)}/config`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
          })
        : await fetch('/api/mcp', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
          });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '保存失败');
      onSaved?.(name.trim(), !isEdit, {
        incomplete: Boolean(savedAsIncomplete),
        templateId: selectedTemplateId,
      });
      if (d.warning || d.hint) { setWarn([d.warning, d.hint].filter(Boolean).join('\n')); return; }
      onClose?.();
    } catch (e) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  const inputCls = 'w-full bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2 text-[length:var(--fs-ui)] text-ink font-body focus:outline-none focus:border-accent/50';
  const errorInputCls = 'w-full bg-canvas-warm border border-error rounded-lg px-3 py-2 text-[length:var(--fs-ui)] text-ink font-body focus:outline-none focus:border-error';
  const labelCls = 'text-[length:var(--fs-ui)] font-medium text-ink font-body';
  const hintCls = 'text-[length:var(--fs-meta)] text-ink-faint font-body';

  return createPortal(
    <div data-cgui-submodal="1" className="fixed inset-0 z-[9500] flex items-center justify-center bg-black/40 backdrop-blur-soft animate-fade-in" onClick={onClose}>
      <div data-cgui-panel className="glass-popover w-[560px] max-w-[calc(var(--app-w,100vw)-1.5rem)] max-h-[calc(var(--app-h,100dvh)-2rem)] flex flex-col overflow-hidden rounded-panel shadow-popover animate-glass-rise"
        onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-canvas-deep flex items-center gap-3 shrink-0 bg-canvas">
          <button type="button" onClick={onClose} className="p-1 -ml-1 text-ink-faint hover:text-ink rounded transition-colors" title="返回"><ArrowLeft size={16} /></button>
          <div className="flex-1 text-[length:var(--fs-prose)] font-medium text-ink font-body">{isEdit ? '编辑 MCP 服务器' : '添加 MCP 服务器'}</div>
          <button type="button" onClick={onClose} className="p-1.5 hover:bg-canvas-warm rounded transition-colors"><X size={14} className="text-ink-faint" /></button>
        </div>

        <div className="px-5 py-4 flex-1 overflow-y-auto min-h-0">
          <fieldset disabled={effectiveRestricted} className={`min-w-0 border-0 p-0 m-0 space-y-4 ${effectiveRestricted ? 'opacity-65' : ''}`}>
            {isEdit && refining && (
              <div className="flex items-center gap-2 text-[length:var(--fs-meta)] text-ink-faint">
                <RefreshCw size={14} className="animate-spin" /> 正在载入完整配置(环境变量等)…
              </div>
            )}

            {/* 快速模板(仅新增态) */}
            {!isEdit && (
              <div className="space-y-1.5">
                <label htmlFor={templateSelectId} className={`${labelCls} block cursor-pointer`}>快速模板 · 可选</label>
                <UiSelect
                  id={templateSelectId}
                  data-testid="mcp-template-select"
                  aria-label="快速模板"
                  value={selectedTemplateId || ''}
                  onChange={(val) => {
                    if (!val) {
                      setSelectedTemplateId(null);
                      setTplMeta(null);
                      setFsDirs([]);
                      setStructuredCmd(null);
                      commandLineDirtyManuallyRef.current = false;
                      setAllowIncomplete(false);
                      setMissingFields([]);
                      return;
                    }
                    applyTemplate(val);
                  }}
                  options={[
                    { value: '', label: '— 选常用 MCP 自动填写 —' },
                    {
                      label: '选了即用(无需配置)',
                      options: BUILTIN_MCP_SERVERS.filter((m) => !m.needsSetup).map((m) => ({ value: m.id, label: m.name })),
                    },
                    {
                      label: '需配置后才能用',
                      options: BUILTIN_MCP_SERVERS.filter((m) => m.needsSetup).map((m) => ({
                        value: m.id,
                        label: `${m.name}${m.setupTag ? ` · ${m.setupTag}` : ''}`,
                      })),
                    },
                  ]}
                  className="w-full"
                />
                {tplMeta && (
                  <div data-testid="mcp-template-guide" className={`${hintCls} leading-snug`}>
                    {[tplMeta.setupGuide || tplMeta.note].filter(Boolean).join(' ')}
                    {tplMeta.repo && (
                      <a
                        href={tplMeta.docs}
                        onClick={(e) => { e.preventDefault(); openExternalUrl(tplMeta.docs); }}
                        title="在浏览器打开该 MCP 的项目仓库或文档"
                        className="text-accent hover:underline inline-flex items-center gap-0.5 cursor-pointer ml-1 align-baseline"
                      >{tplMeta.repo}<ExternalLink size={14} /></a>
                    )}
                  </div>
                )}
                {(uvStatus === 'missing' || uvStatus === 'launched') && (
                  <div data-testid="mcp-uv-missing-banner" className="rounded-lg bg-amber-500/10 border border-amber-500/25 px-3 py-2 text-[length:var(--fs-meta)] text-ink-soft font-body leading-snug">
                    {uvStatus === 'launched' ? (
                      <span className="text-success">已在终端启动 uv 安装,装完回来重选该模板即可。</span>
                    ) : (
                      <div className="flex items-center gap-2">
                        <span className="flex-1">此 MCP 用 <code className="font-mono">uvx</code> 运行,本机未检测到 <code className="font-mono">uv</code>。装上后即可使用(uv 会自动备好 Python)。</span>
                        <button type="button" disabled={effectiveRestricted} onClick={() => { if (!effectiveRestricted) void installUv(); }}
                          className="shrink-0 px-2.5 py-1 rounded text-on-accent bg-accent hover:bg-accent-hover text-[length:var(--fs-meta)] font-medium disabled:opacity-45 disabled:cursor-not-allowed">安装 uv</button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Zotero 双模式引导（默认本地桌面端免密钥 / 可切 Web API） */}
            {isZoteroTemplate && (
              <div data-testid="mcp-zotero-mode-panel" className="rounded-lg border border-canvas-deep bg-canvas-warm/60 p-3 space-y-2">
                <div className={labelCls}>Zotero 连接模式</div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    data-testid="mcp-zotero-mode-local"
                    aria-pressed={zoteroMode === 'local'}
                    onClick={() => applyZoteroMode('local')}
                    className={`text-left px-3 py-2 rounded-lg border text-[length:var(--fs-ui)] font-body transition-colors ${
                      zoteroMode === 'local'
                        ? 'border-accent bg-accent/10 text-ink font-medium'
                        : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink'
                    }`}
                  >
                    本地 Zotero 桌面端（免密钥）
                  </button>
                  <button
                    type="button"
                    data-testid="mcp-zotero-mode-web"
                    aria-pressed={zoteroMode === 'web'}
                    onClick={() => applyZoteroMode('web')}
                    className={`text-left px-3 py-2 rounded-lg border text-[length:var(--fs-ui)] font-body transition-colors ${
                      zoteroMode === 'web'
                        ? 'border-accent bg-accent/10 text-ink font-medium'
                        : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink'
                    }`}
                  >
                    Zotero Web API
                  </button>
                </div>
                <div className={hintCls}>
                  {zoteroMode === 'local'
                    ? '已自动预置 ZOTERO_LOCAL=true（免密钥）。请先打开 Zotero 7 桌面端，并在「设置 → 高级」勾选允许本地 API。'
                    : '通过 zotero.org 云端 API 连接，请在下方环境变量填写 ZOTERO_API_KEY 与 ZOTERO_LIBRARY_ID。'}
                </div>
              </div>
            )}

            {/* Filesystem 允许目录引导（选择目录 + 手动输入绝对路径 + 芯片列表） */}
            {isFilesystemTemplate && (
              <div
                data-testid="mcp-fs-dirs-panel"
                className={`rounded-lg border p-3 space-y-2 ${
                  missingFields.includes('directories')
                    ? 'border-error bg-error/5'
                    : 'border-canvas-deep bg-canvas-warm/60'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={labelCls}>允许访问的目录（必填）</span>
                  <button
                    type="button"
                    data-testid="mcp-pick-dir-btn"
                    disabled={effectiveRestricted || pickingDir}
                    onClick={() => { if (!effectiveRestricted) void handlePickFsDir(); }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-meta)] font-medium hover:bg-accent/90 transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    <FolderOpen size={14} />
                    {pickingDir ? '选择中…' : '选择目录'}
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    ref={fsInputRef}
                    data-testid="mcp-fs-dir-input"
                    value={fsManualInput}
                    onChange={(e) => setFsManualInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        if (isImeReactKeydown(e)) return;
                        e.preventDefault();
                        addManualFsDir();
                      }
                    }}
                    placeholder="输入目录绝对路径（如 /Users/you/project），按 Enter 添加"
                    className={`${missingFields.includes('directories') ? errorInputCls : inputCls} font-mono flex-1`}
                  />
                  <button
                    type="button"
                    data-testid="mcp-fs-dir-add-btn"
                    onClick={addManualFsDir}
                    className="shrink-0 px-2.5 py-2 rounded-lg border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] text-ink hover:bg-canvas-warm transition-colors"
                  >
                    添加路径
                  </button>
                </div>
                {fsDirs.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5" data-testid="mcp-fs-dir-chips">
                    {fsDirs.map((dir, idx) => {
                      const valid = isAbsoluteFsPath(dir);
                      return (
                        <span
                          key={`${dir}-${idx}`}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[length:var(--fs-meta)] font-mono max-w-full ${
                            valid
                              ? 'border-canvas-deep bg-canvas text-ink'
                              : 'border-error bg-error/10 text-error'
                          }`}
                        >
                          <span className="truncate">{dir}</span>
                          <button
                            type="button"
                            onClick={() => removeFsDir(idx)}
                            aria-label={`移除目录 ${dir}`}
                            className="text-ink-faint hover:text-error shrink-0"
                          >
                            <X size={14} />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                ) : (
                  <div className={hintCls}>尚未添加目录。所有目录均须为绝对路径，含空格的路径会自动作为完整参数保存。</div>
                )}
              </div>
            )}

            {/* 注册表搜索(仅新增态) */}
            {!isEdit && (
              <div className="space-y-1.5">
                <button
                  type="button"
                  onClick={() => setRegOpen((v) => !v)}
                  className="w-full flex items-center gap-1.5 text-[length:var(--fs-ui)] font-medium text-ink-faint hover:text-ink transition-colors">
                  <ChevronRight size={13} className={`transition-transform ${regOpen ? 'rotate-90' : ''}`} />
                  <Search size={14} />
                  从 MCP 注册表搜索
                </button>
                {regOpen && (
                  <div className="space-y-2">
                    <div className="relative">
                      <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
                      <input
                        value={regQuery}
                        onChange={(e) => setRegQuery(e.target.value)}
                        placeholder="输入关键词搜索官方注册表,如 github / fetch"
                        className={`${inputCls} pl-8`} />
                    </div>
                    <div className={hintCls}>数据来自 registry.modelcontextprotocol.io。选中条目后配置预填入下方表单,确认或修改后点「添加」。</div>
                    {regErr && <div className="text-[length:var(--fs-meta)] text-error bg-error/10 border border-error/20 rounded px-2 py-1.5 break-all">{regErr}</div>}
                    {regLoading && <div className="flex items-center gap-1.5 text-[length:var(--fs-meta)] text-ink-faint"><RefreshCw size={14} className="animate-spin" />搜索中…</div>}
                    {!regLoading && !regErr && regItems && regItems.length === 0 && (
                      <div className="text-[length:var(--fs-meta)] text-ink-faint py-1">无匹配结果,换个关键词。</div>
                    )}
                    {!regLoading && regItems && regItems.length > 0 && (
                      <div className="max-h-[220px] overflow-y-auto rounded-lg border border-canvas-deep divide-y divide-canvas-deep/60">
                        {regItems.map((it) => (
                          <button type="button" key={it.name} onClick={() => applyRegistryItem(it)}
                            title="选中后将该条目的配置预填入下方表单"
                            className="w-full text-left px-3 py-2 hover:bg-canvas-warm transition-colors">
                            <div className="flex items-center gap-2">
                              <span className="text-[length:var(--fs-ui)] font-medium text-ink font-body truncate">{it.id || it.name}</span>
                              <span className="shrink-0 text-[length:var(--fs-meta)] px-1 py-px bg-canvas-deep text-ink-faint rounded font-mono">
                                {it.kind === 'remote' ? `远程 ${it.transport}` : it.kind}
                              </span>
                              {it.version && <span className="shrink-0 text-[length:var(--fs-meta)] text-ink-ghost font-mono">v{it.version}</span>}
                            </div>
                            {it.description && <div className="text-[length:var(--fs-meta)] text-ink-faint font-body leading-snug mt-0.5 line-clamp-2">{it.description}</div>}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 类型 */}
            <div className="space-y-1.5">
              <label htmlFor={transportSelectId} className={`${labelCls} block cursor-pointer`}>类型</label>
              <UiSelect
                id={transportSelectId}
                data-testid="mcp-transport-select"
                aria-label="MCP 传输类型"
                value={transport}
                onChange={setTransport}
                options={TRANSPORTS.map((t) => ({ value: t.v, label: t.label }))}
                className="w-full"
              />
            </div>

            {/* 名称 + ID */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <div className={labelCls}>名称</div>
                <div className={`${hintCls} truncate`}>便于识别 · 可选</div>
                <input value={label} onChange={(e) => setLabel(e.target.value)} className={inputCls} placeholder="例如 文件管理" />
              </div>
              <div className="space-y-1.5">
                <div className={labelCls}>ID</div>
                <div className={`${hintCls} truncate`} title="模型识别用的唯一 ID, 不可重复">模型识别用 · 唯一</div>
                <input value={name} onChange={(e) => setName(e.target.value)} className={`${inputCls} font-mono`} placeholder="my-mcp-server" />
              </div>
            </div>

            {/* 命令 / URL */}
            <div className="space-y-1.5">
              <div className={labelCls}>{isStdio ? '命令' : 'URL'}</div>
              {isStdio ? (
                <>
                  <textarea
                    value={commandLine}
                    onChange={(e) => {
                      const next = e.target.value;
                      dirtyRef.current = true;
                      commandLineDirtyManuallyRef.current = true;
                      setCommandLine(next);
                      if (isFilesystemTemplate) {
                        const parsed = parseClientCommandLine(next);
                        const tpl = findBuiltinMcp('filesystem');
                        setFsDirs(extractBuiltinArgDirectories(tpl, parsed.command, parsed.args));
                        setStructuredCmd(parsed);
                      }
                    }}
                    rows={2}
                    className={`${inputCls} font-mono resize-y`}
                    placeholder="npx -y mcp-server-xxx --arg1 value1"
                  />
                  <div className={hintCls}>整行命令按双引号规则无损拆成 command + 参数，等价 <code className="font-mono">command</code> / <code className="font-mono">args</code>。</div>
                </>
              ) : (
                <input value={url} onChange={(e) => { dirtyRef.current = true; setUrl(e.target.value); }} className={`${inputCls} font-mono`} placeholder="https://example.com/mcp" />
              )}
            </div>

            {/* scope + 自动执行 */}
            <div className="grid grid-cols-2 gap-3 items-start">
              <div className="space-y-1.5">
                <label htmlFor={scopeSelectId} className={`${labelCls} block cursor-pointer`}>作用域 (scope)</label>
                <UiSelect
                  id={scopeSelectId}
                  data-testid="mcp-scope-select"
                  aria-label="MCP 作用域"
                  value={scope}
                  onChange={setScope}
                  options={SCOPES.map((s) => ({ value: s.v, label: s.label }))}
                  className="w-full"
                />
              </div>
              <label className="flex items-center gap-2 pt-7 cursor-pointer select-none">
                <input type="checkbox" checked={autoApprove} onChange={(e) => setAutoApprove(e.target.checked)} className="accent-accent" />
                <span className="text-[length:var(--fs-ui)] text-ink font-body">自动执行工具</span>
                <span className={hintCls} title="勾选后该服务器的工具调用不再弹权限确认，直接放行">(免确认)</span>
              </label>
            </div>

            {/* 环境变量 */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <span className={labelCls}>环境变量</span>
                <button type="button" onClick={addEnv} className="p-0.5 rounded hover:bg-canvas-warm text-ink-faint hover:text-accent"><Plus size={13} /></button>
              </div>
              {envRows.length === 0 && <div className={hintCls}>无。点 + 添加 KEY=VALUE。</div>}
              {envRows.map((row, i) => {
                const envKey = row.k.trim();
                const isSecret = Boolean(row.secret || isSecretEnvKey(envKey, activeTemplate));
                const isMissing = envKey && missingFields.includes(envKey);
                const revealed = revealedEnv.has(i);
                return (
                  <div key={i} className="flex items-center gap-2">
                    <input
                      value={row.k}
                      onChange={(e) => setEnv(i, 'k', e.target.value)}
                      placeholder="KEY"
                      className={`${inputCls} font-mono flex-1`}
                    />
                    <span className="text-ink-faint">=</span>
                    <div className="relative flex-1 flex items-center">
                      <input
                        ref={(el) => {
                          if (envKey) {
                            if (el) envInputRefs.current.set(envKey, el);
                            else envInputRefs.current.delete(envKey);
                          }
                        }}
                        name={envKey || undefined}
                        aria-label={envKey || '环境变量值'}
                        data-env-key={envKey || undefined}
                        type={isSecret && !revealed ? 'password' : 'text'}
                        autoComplete="off"
                        value={row.v}
                        onChange={(e) => setEnv(i, 'v', e.target.value)}
                        placeholder={row.required && envKey ? `必填：${envKey}` : (envKey || 'value')}
                        className={`${isMissing ? errorInputCls : inputCls} font-mono flex-1 ${isSecret ? 'pr-8' : ''}`}
                      />
                      {isSecret && (
                        <button
                          type="button"
                          onClick={() => toggleRevealEnv(i)}
                          aria-label={revealed ? `隐藏 ${envKey || '密钥'}` : `显示 ${envKey || '密钥'}`}
                          title={revealed ? '隐藏密钥' : '显示密钥'}
                          className="absolute right-2 p-1 text-ink-faint hover:text-ink transition-colors"
                        >
                          {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                      )}
                    </div>
                    <button type="button" onClick={() => delEnv(i)} className="p-1 text-ink-faint hover:text-error shrink-0"><Trash2 size={13} /></button>
                  </div>
                );
              })}
              {envRows.some((r) => r.hint) && (
                <div className="rounded-lg bg-canvas-warm/60 border border-canvas-deep px-3 py-2 text-[length:var(--fs-meta)] text-ink-muted font-body leading-snug space-y-1">
                  {envRows.filter((r) => r.hint).map((r, i) => (
                    <div key={i}><span className="font-mono text-ink-soft">{r.k || 'KEY'}</span>:{r.hint}</div>
                  ))}
                </div>
              )}
            </div>

            {/* 必填缺失时的占位保存开关（allowIncomplete） */}
            {selectedTemplateId && !liveTemplateValidation.ok && (
              <div className="rounded-lg bg-amber-500/10 border border-amber-500/25 px-3 py-2 space-y-1.5 text-[length:var(--fs-meta)] text-amber-700 font-body leading-snug">
                <div>{liveTemplateValidation.message}</div>
                <label className="flex items-center gap-2 cursor-pointer select-none text-ink">
                  <input
                    type="checkbox"
                    data-testid="mcp-allow-incomplete"
                    checked={allowIncomplete}
                    onChange={(e) => {
                      setAllowIncomplete(e.target.checked);
                      if (e.target.checked) {
                        setErr('');
                        setMissingFields([]);
                      }
                    }}
                    className="accent-accent"
                  />
                  <span>仍要先保存（稍后补填）</span>
                </label>
              </div>
            )}

            {/* 请求头(仅 http/sse) */}
            {!isStdio && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className={labelCls}>请求头 (headers)</span>
                  <button type="button" onClick={addHeader} className="p-0.5 rounded hover:bg-canvas-warm text-ink-faint hover:text-accent"><Plus size={13} /></button>
                </div>
                {headerRows.length === 0 && <div className={hintCls}>无。若该 server 需要认证,点 + 添加,如 Authorization = Bearer xxx。</div>}
                {headerRows.map((row, i) => {
                  const revealed = revealedHeader.has(i);
                  return (
                    <div key={i} className="flex items-center gap-2">
                      <input value={row.k} onChange={(e) => setHeader(i, 'k', e.target.value)} placeholder="Header-Name"
                        className={`${row.k.trim() && !HEADER_KEY_RE.test(row.k.trim()) ? errorInputCls : inputCls} font-mono flex-1`} />
                      <span className="text-ink-faint">:</span>
                      <div className="relative flex-1 flex items-center">
                        <input
                          type={revealed ? 'text' : 'password'}
                          autoComplete="off"
                          value={row.v}
                          onChange={(e) => setHeader(i, 'v', e.target.value)}
                          placeholder="value"
                          className={`${inputCls} font-mono flex-1 pr-8`}
                        />
                        <button
                          type="button"
                          onClick={() => toggleRevealHeader(i)}
                          aria-label={revealed ? '隐藏请求头值' : '显示请求头值'}
                          className="absolute right-2 p-1 text-ink-faint hover:text-ink transition-colors"
                        >
                          {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                      </div>
                      <button type="button" onClick={() => delHeader(i)} className="p-1 text-ink-faint hover:text-error shrink-0"><Trash2 size={13} /></button>
                    </div>
                  );
                })}
                {badHeaderKeys.length > 0 && (
                  <div className="text-[length:var(--fs-meta)] text-error font-body leading-snug">
                    键名 {badHeaderKeys.join('、')} 含非法字符(仅允许字母数字与 {'!#$%&\'*+.^_`|~-'}),保存时该请求头将被忽略。
                  </div>
                )}
                {headerRows.some((r) => r.hint) && (
                  <div className="rounded-lg bg-canvas-warm/60 border border-canvas-deep px-3 py-2 text-[length:var(--fs-meta)] text-ink-muted font-body leading-snug space-y-1">
                    {headerRows.filter((r) => r.hint).map((r, i) => (
                      <div key={i}><span className="font-mono text-ink-soft">{r.k || 'Header'}</span>:{r.hint}</div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* 工具管理/预览 */}
            {(isEdit || (isStdio && commandLine.trim())) && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className={labelCls}>工具</span>
                  {!toolsState.open && (
                    <button type="button" disabled={effectiveRestricted} onClick={() => { if (!effectiveRestricted) void loadTools(); }}
                      className="flex items-center gap-1 text-[length:var(--fs-meta)] px-2 py-0.5 rounded text-accent hover:bg-accent/10 disabled:opacity-45 disabled:cursor-not-allowed">
                      <RefreshCw size={14} />{isEdit ? '查看工具（可单独启用/禁用）' : '查看工具（按当前配置连一次预览）'}
                    </button>
                  )}
                  {toolsState.open && !toolsState.loading && (
                    <button type="button" disabled={effectiveRestricted} onClick={() => { if (!effectiveRestricted) void loadTools(true); }} className="p-0.5 rounded hover:bg-canvas-warm text-ink-faint hover:text-accent disabled:opacity-45 disabled:cursor-not-allowed" title="刷新(重新连接读取)">
                      <RefreshCw size={14} />
                    </button>
                  )}
                </div>
                {toolsState.loading && <div className={hintCls}>正在连接 server 拉取工具清单…（约几秒)</div>}
                {toolsState.err && <div className="text-[length:var(--fs-meta)] text-error whitespace-pre-wrap break-all">{toolsState.err}</div>}
                {toolsState.note && <div className={`${hintCls} whitespace-pre-wrap break-all`}>{toolsState.note}</div>}
                {toolsState.open && !toolsState.loading && Array.isArray(toolsState.list) && (
                  <div className="max-h-[220px] overflow-y-auto rounded-lg border border-canvas-deep divide-y divide-canvas-deep/60">
                    {toolsState.list.length === 0 && <div className="px-3 py-2 text-[length:var(--fs-meta)] text-ink-faint">该 server 未暴露工具。</div>}
                    {toolsState.list.map((t) => (
                      <div key={t.name} className="flex items-start gap-2 px-3 py-1.5">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1 min-w-0">
                            <span className={`text-[length:var(--fs-ui)] font-mono truncate ${t.enabled === false ? 'text-ink-faint' : 'text-ink'}`}>{t.name}</span>
                            {toolAnnotationTags(t).map((tag) => (
                              <span key={tag} className="shrink-0 text-[length:var(--fs-meta)] px-1 py-px rounded bg-canvas-deep text-ink-faint font-body">{tag}</span>
                            ))}
                          </div>
                          {t.description && <div className="text-[length:var(--fs-meta)] text-ink-faint leading-snug line-clamp-2">{t.description}</div>}
                        </div>
                        {isEdit && (
                          <button type="button" onClick={() => { if (!effectiveRestricted) void toggleTool(t.name, !t.enabled); }} disabled={effectiveRestricted || toolsBusy === t.name}
                            className={`shrink-0 text-[length:var(--fs-meta)] px-1.5 py-0.5 rounded transition-colors ${
                              t.enabled ? 'text-accent hover:bg-accent/10' : 'text-ink-faint bg-canvas-warm hover:text-ink'
                            } disabled:opacity-40`}>
                            {t.enabled ? '已启用' : '已禁用'}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                <div className={hintCls}>{isEdit ? '禁用的工具模型将看不到（不再误选）。改动下个回合生效。' : '预览仅供查看;添加完成后可在编辑页逐个启用/禁用工具。'}</div>
              </div>
            )}

            {err && <div data-testid="mcp-form-error" className="text-[length:var(--fs-ui)] text-error bg-error/10 border border-error/20 rounded px-3 py-2 whitespace-pre-wrap break-all">{err}</div>}
            {warn && (
              <div className="text-[length:var(--fs-ui)] text-amber-700 bg-amber-500/10 border border-amber-500/25 rounded px-3 py-2 whitespace-pre-wrap break-all">
                已保存,但:{warn}
              </div>
            )}
          </fieldset>
        </div>

        <div className="px-5 py-3 border-t border-canvas-deep flex items-center justify-end gap-2 bg-canvas-warm/40 shrink-0">
          <button type="button" onClick={onClose} className="px-3 py-1.5 text-[length:var(--fs-ui)] text-ink-muted hover:text-ink rounded-md hover:bg-canvas-warm transition-colors">取消</button>
          <button type="button" data-testid="mcp-form-submit" onClick={() => { if (!effectiveRestricted) void save(); }} disabled={effectiveRestricted || saving}
            className="flex items-center gap-1.5 px-3 py-1.5 text-[length:var(--fs-ui)] text-on-accent bg-accent hover:bg-accent/90 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
            {saving && <RefreshCw size={14} className="animate-spin" />}
            {isEdit ? '保存' : '添加'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
