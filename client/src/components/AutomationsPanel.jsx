import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Calendar,
  Check,
  CheckCircle2,
  ChevronLeft,
  CircleSlash,
  Clock,
  ExternalLink,
  Folder,
  FolderOpen,
  GitBranch,
  Globe,
  History,
  ListChecks,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Square,
  Trash2,
  X,
  XCircle,
} from './Icon.jsx';
import { useAutomationStore } from '../stores/automationStore.js';
import { useStore } from '../stores/sessionStore.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { isTauri, pickDirectory } from '../utils/pickDirectory.js';

const EMPTY_ARRAY = Object.freeze([]);

export const SCHEDULE_PRESETS = Object.freeze([
  { id: 'weekday_9', label: '工作日 09:00', scheduleType: 'cron', cronExpr: '0 9 * * 1-5' },
  { id: 'daily_9', label: '每天 09:00', scheduleType: 'cron', cronExpr: '0 9 * * *' },
  { id: 'hourly', label: '每小时整点', scheduleType: 'cron', cronExpr: '0 * * * *' },
  { id: 'weekly_mon_9', label: '每周一 09:00', scheduleType: 'cron', cronExpr: '0 9 * * 1' },
  { id: 'custom_cron', label: '自定义 Cron', scheduleType: 'cron', cronExpr: '0 9 * * 1-5' },
  { id: 'once', label: '一次性定时', scheduleType: 'once', cronExpr: null },
]);

const COMMON_TIMEZONES = Object.freeze([
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Kolkata',
  'UTC',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
  'Australia/Sydney',
]);

const PERMISSION_OPTIONS = Object.freeze([
  { value: 'default', label: 'default（默认安全）' },
  { value: 'plan', label: 'plan（只读规划）' },
  { value: 'acceptEdits', label: 'acceptEdits（自动接受编辑）' },
  { value: 'dontAsk', label: 'dontAsk（不打扰自动拒）' },
  { value: 'auto', label: 'auto（自动审批）' },
  { value: 'bypassPermissions', label: 'bypassPermissions（全放行 · 高危）' },
]);

const TRIGGER_LABELS = Object.freeze({
  scheduled: '定时',
  catch_up: '补跑',
  manual: '试跑',
  retry: '重试',
});

export function detectDefaultTimezone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && typeof tz === 'string') return tz;
  } catch {
    // 忽略宿主不支持情况
  }
  return 'Asia/Shanghai';
}

function basenameOfPath(p) {
  if (!p || typeof p !== 'string') return '';
  const cleaned = p.replace(/[/\\]+$/, '');
  if (!cleaned) return p;
  const parts = cleaned.split(/[/\\]/);
  return parts[parts.length - 1] || cleaned;
}

/**
 * r371: 公网受限与鉴权未决态 Fail-Closed 判定（viaTunnel === true 置于 isLocal 之前防御异常快照）。
 */
export function isAutomationDeleteRestricted(remoteAuth) {
  if (remoteAuth?.resolved !== true) return true;
  if (remoteAuth.viaTunnel === true) return remoteAuth.accessProfile !== 'lan-parity';
  return remoteAuth.isLocal !== true && remoteAuth.viaTunnel !== false;
}

const FORCE_CLEAN_WORKTREE_CHECKBOX_LABEL = '同时强制清理隔离工作树并强制删除受管分支（永久丢弃未提交改动与未合入提交）';

/**
 * r371: 依据 409 AUTO_RUN_HAS_RETAINED_WORKTREE 的 reason 构造四分支二次确认弹窗配置。
 */
export function buildRetainedWorktreeDialogSpec(errData) {
  const reason = errData?.reason;
  const dirty = errData?.dirtyFileCount;
  const ahead = errData?.aheadCommitCount;

  if (reason === 'dirty_or_ahead') {
    const message = dirty === null
      ? `工作树目录已不存在，但受管分支有 ${Number.isFinite(ahead) && ahead > 0 ? ahead : 1} 个未合入提交。`
      : `该记录独占的隔离工作树存在 ${Number.isFinite(dirty) ? dirty : 0} 个未提交改动、${Number.isFinite(ahead) ? ahead : 0} 个未合入提交。`;
    return {
      message,
      detail: '默认仅删除此收件箱记录并保留目录与分支；如需一并彻底清除，请勾选下方强制清理选项。',
      checkbox: { label: FORCE_CLEAN_WORKTREE_CHECKBOX_LABEL },
    };
  }
  if (reason === 'auto_clean_failed') {
    return {
      message: '该记录独占的隔离工作树自动安全清理失败，工作树未能移除。',
      detail: '默认仅删除此收件箱记录并保留工作树；如需强制重试清理，请勾选下方强制清理选项。',
      checkbox: { label: FORCE_CLEAN_WORKTREE_CHECKBOX_LABEL },
    };
  }
  if (reason === 'untrusted') {
    return {
      message: '该记录指向的工作树路径不受信任、位于非受管范围或为符号链接，已禁止自动与强制清理。',
      detail: '仅允许删除此收件箱记录并保留磁盘路径不动。',
      checkbox: null,
    };
  }
  return {
    message: '无法核验该记录独占的隔离工作树改动与分支合入状态，已暂停自动清理。',
    detail: '默认仅删除此收件箱记录并保留工作树；如确认不再需要，可勾选下方强制清理选项。',
    checkbox: { label: FORCE_CLEAN_WORKTREE_CHECKBOX_LABEL },
  };
}

export function normalizePathCompare(p) {
  let norm = String(p || '').trim().replace(/\\/g, '/');
  if (/^[a-zA-Z]:\/+$/.test(norm)) return `${norm[0].toLowerCase()}:/`;
  if (norm !== '/') norm = norm.replace(/\/+$/, '');
  return /^[a-zA-Z]:\//.test(norm) ? norm.toLowerCase() : norm;
}

export function formatDurationMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec ? `${min}m ${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin ? `${hr}h ${remMin}m` : `${hr}h`;
}

export function formatPreviewTime(iso, timeZone) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: timeZone || undefined,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    if (map.month && map.day && map.hour && map.minute) {
      return `${map.month}-${map.day} ${map.hour}:${map.minute}`;
    }
  } catch {
    // 回退本地格式
  }
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function getWallPartsInTimeZone(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

function tzOffsetMsAt(ms, timeZone) {
  const p = getWallPartsInTimeZone(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

export function formatDateTimeInTimeZone(iso, timeZone) {
  const date = iso ? new Date(iso) : new Date(Date.now() + 30 * 60_000);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  if (timeZone) {
    try {
      const p = getWallPartsInTimeZone(date.getTime(), timeZone);
      if (Number.isFinite(p.year) && Number.isFinite(p.month) && Number.isFinite(p.day)) {
        return `${String(p.year).padStart(4, '0')}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
      }
    } catch {
      // 非法时区安全回落宿主本地时间
    }
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function zonedWallTimeToIso(localDateTimeStr, timeZone) {
  const raw = String(localDateTimeStr || '').trim();
  if (!raw) return null;
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) {
    const fallback = new Date(raw);
    return Number.isNaN(fallback.getTime()) ? null : fallback.toISOString();
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] ? Number(m[6]) : 0;

  const fallbackLocal = () => {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };
  if (!timeZone) return fallbackLocal();

  try {
    const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
    let guess = wallUtcMs - tzOffsetMsAt(wallUtcMs, timeZone);
    guess = wallUtcMs - tzOffsetMsAt(guess, timeZone);

    // 围绕初估两阶段探测（兼容半小时/45分钟偏移、DST 春季跳时与秋季回拨取首次）
    const hits = new Set();
    for (const delta of [-7200_000, -3600_000, -1800_000, 0, 1800_000, 3600_000, 7200_000]) {
      const cand = wallUtcMs - tzOffsetMsAt(guess + delta, timeZone);
      const p = getWallPartsInTimeZone(cand, timeZone);
      if (
        p.year === year
        && p.month === month
        && p.day === day
        && p.hour === hour
        && p.minute === minute
        && p.second === second
      ) {
        hits.add(cand);
      }
    }
    if (hits.size > 0) {
      const earliest = Math.min(...hits);
      return new Date(earliest).toISOString();
    }
    return new Date(guess).toISOString();
  } catch {
    return fallbackLocal();
  }
}

export function buildAutomationSubmitPayload(formValues, { enabled = false, confirmBypass = false } = {}) {
  const timezone = formValues.timezone || detectDefaultTimezone();
  const payload = {
    name: String(formValues.name || '').trim(),
    cwd: String(formValues.cwd || '').trim(),
    prompt: String(formValues.prompt || '').trim(),
    scheduleType: formValues.scheduleType,
    cronExpr: formValues.scheduleType === 'cron' ? String(formValues.cronExpr || '').trim() : null,
    runAt: formValues.scheduleType === 'once' ? zonedWallTimeToIso(formValues.runAtLocal, timezone) : null,
    timezone,
    permissionMode: formValues.permissionMode,
    denyInsteadOfPrompting: Boolean(formValues.denyInsteadOfPrompting),
    sessionMode: formValues.sessionMode,
    executionEnv: formValues.executionEnv,
    worktreeBaseRef: formValues.executionEnv === 'worktree' && String(formValues.worktreeBaseRef || '').trim()
      ? String(formValues.worktreeBaseRef).trim()
      : null,
    missedPolicy: formValues.missedPolicy,
    timeoutMinutes: Number(formValues.timeoutMinutes) || 15,
    model: String(formValues.model || '').trim() || null,
    enabled,
  };
  // missedPolicy === 'skip' 时宽限字段在 UI 中隐藏，省略该字段避免带入先前遗留的非法值
  if (formValues.missedPolicy !== 'skip') {
    payload.graceWindowMinutes = Number(formValues.graceWindowMinutes) || 1440;
  }
  if (confirmBypass) payload.confirmBypass = true;
  return payload;
}

function inferPresetFromTask(task) {
  if (!task) return 'weekday_9';
  if (task.scheduleType === 'once') return 'once';
  const expr = String(task.cronExpr || '').trim();
  const matched = SCHEDULE_PRESETS.find((p) => p.id !== 'custom_cron' && p.scheduleType === 'cron' && p.cronExpr === expr);
  return matched ? matched.id : 'custom_cron';
}

export function needsBypassConfirmation({ permissionMode, isEdit, initialTask, cwd, prompt }) {
  if (permissionMode !== 'bypassPermissions') return false;
  if (!isEdit || !initialTask) return true;
  if (initialTask.permissionMode !== 'bypassPermissions') return true;
  const cwdChanged = normalizePathCompare(cwd) !== normalizePathCompare(initialTask.cwd);
  const promptChanged = String(prompt || '').trim() !== String(initialTask.prompt || '').trim();
  return cwdChanged || promptChanged;
}

export function validateAutomationForm(form) {
  const name = String(form?.name || '').trim();
  if (!name) return '请填写任务名称';
  if ([...name].length > 120) return '任务名称不能超过 120 个字符';
  const cwd = String(form?.cwd || '').trim();
  if (!cwd) return '请选择或填写工作区路径';
  const prompt = String(form?.prompt || '').trim();
  if (!prompt) return '请填写任务提示词';
  if ([...prompt].length > 32768) return '提示词不能超过 32768 个字符';
  if (form?.scheduleType === 'cron') {
    const expr = String(form?.cronExpr || '').trim();
    if (!expr) return '请填写 5 段 Cron 表达式';
  } else if (form?.scheduleType === 'once') {
    if (!form?.runAtLocal) return '请选择一次性执行时间';
    const iso = zonedWallTimeToIso(form.runAtLocal, form.timezone || detectDefaultTimezone());
    const ts = iso ? Date.parse(iso) : Number.NaN;
    if (!Number.isFinite(ts) || ts <= Date.now()) return '一次性任务时间必须晚于当前时间';
  }
  const timeout = Number(form?.timeoutMinutes);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60) {
    return '超时时长必须为 1 到 60 之间的整数分钟';
  }
  const grace = Number(form?.graceWindowMinutes);
  if (form?.missedPolicy === 'catch_up_once' && (!Number.isInteger(grace) || grace < 5 || grace > 10080)) {
    return '补跑宽限窗必须为 5 到 10080 之间的整数分钟';
  }
  const model = String(form?.model || '').trim();
  if (model && model.startsWith('-')) return '模型标识不能以连字符开头';
  const baseRef = String(form?.worktreeBaseRef || '').trim();
  if (baseRef && baseRef.startsWith('-')) return '基线分支不能以连字符开头';
  return null;
}

function buildInitialForm(task, defaultCwd) {
  const defaultTz = detectDefaultTimezone();
  if (!task) {
    return {
      name: '',
      cwd: defaultCwd || '',
      prompt: '',
      preset: 'weekday_9',
      scheduleType: 'cron',
      cronExpr: '0 9 * * 1-5',
      runAtLocal: formatDateTimeInTimeZone(null, defaultTz),
      timezone: defaultTz,
      permissionMode: 'default',
      denyInsteadOfPrompting: true,
      sessionMode: 'new',
      executionEnv: 'local',
      worktreeBaseRef: '',
      missedPolicy: 'catch_up_once',
      graceWindowMinutes: 1440,
      timeoutMinutes: 15,
      model: '',
    };
  }
  const preset = inferPresetFromTask(task);
  const taskTz = task.timezone || defaultTz;
  return {
    name: task.name || '',
    cwd: task.cwd || defaultCwd || '',
    prompt: task.prompt || '',
    preset,
    scheduleType: task.scheduleType === 'once' ? 'once' : 'cron',
    cronExpr: task.cronExpr || '0 9 * * 1-5',
    runAtLocal: formatDateTimeInTimeZone(task.runAt, taskTz),
    timezone: taskTz,
    permissionMode: task.permissionMode || 'default',
    denyInsteadOfPrompting: task.denyInsteadOfPrompting !== false,
    sessionMode: task.sessionMode || 'new',
    executionEnv: task.executionEnv || 'local',
    worktreeBaseRef: task.worktreeBaseRef || '',
    missedPolicy: task.missedPolicy || 'catch_up_once',
    graceWindowMinutes: Number.isInteger(task.graceWindowMinutes) ? task.graceWindowMinutes : 1440,
    timeoutMinutes: Number.isInteger(task.timeoutMinutes) ? task.timeoutMinutes : 15,
    model: task.model || '',
  };
}

function RunStatusPill({ status, phase }) {
  if (status === 'running') {
    if (phase === 'queued') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body bg-warning/15 text-warning shrink-0">
          <Clock size={14} />
          排队中
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body bg-success/15 text-success shrink-0">
        <Loader2 size={14} className="animate-spin" />
        执行中
      </span>
    );
  }
  if (status === 'succeeded') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body bg-success/15 text-success shrink-0">
        <CheckCircle2 size={14} />
        已完成
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body bg-error-subtle text-error shrink-0">
        <XCircle size={14} />
        失败
      </span>
    );
  }
  if (status === 'timed_out') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body bg-warning/15 text-warning shrink-0">
        <AlertTriangle size={14} />
        超时
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body bg-canvas-deep/70 text-ink-muted shrink-0">
      <CircleSlash size={14} />
      已中止
    </span>
  );
}

export function AutomationsPanel({ onOpenSession = null }) {
  const tasks = useAutomationStore((s) => s.tasks);
  const runs = useAutomationStore((s) => s.runs);
  const runsFilter = useAutomationStore((s) => s.runsFilter);
  const summary = useAutomationStore((s) => s.summary);
  const maxConcurrentRuns = useAutomationStore((s) => s.settings.maxConcurrentRuns);
  const loadingTasks = useAutomationStore((s) => s.loadingTasks);
  const loadingRuns = useAutomationStore((s) => s.loadingRuns);

  const projects = useStore((s) => s.projects) || EMPTY_ARRAY;
  const selectedProject = useStore((s) => s.selectedProject);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const deleteRestricted = isAutomationDeleteRestricted(remoteAuth);
  // 清理工作树按钮在已解析的公网受限态隐藏（保留 resolved=false 下的 SSR 兼容以不破坏既定 check-r300-automations-ui.mjs）
  const cleanWorktreeRestricted = remoteAuth?.resolved === true && deleteRestricted;

  const [activeTab, setActiveTab] = useState('inbox'); // 'inbox' | 'tasks'
  const [formState, setFormState] = useState(null); // null | { mode: 'create'|'edit', taskId?: string, initialTask?: object }
  const [formValues, setFormValues] = useState(null);
  const [customCwdInput, setCustomCwdInput] = useState(false);
  const [previewState, setPreviewState] = useState({ loading: false, data: null, error: null });
  const [bypassModal, setBypassModal] = useState(null); // null | { targetEnabled: boolean }
  const [submitting, setSubmitting] = useState(false);
  const [loadingEditId, setLoadingEditId] = useState(null);
  const [busyIds, setBusyIds] = useState({});
  const [notice, setNotice] = useState(null); // { kind: 'error'|'info', text: string }

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const workspaceProjects = useMemo(
    () => projects.filter((p) => p && p.path && !p.isWorktree),
    [projects],
  );

  const defaultCwd = useMemo(() => {
    if (selectedProject?.path && !selectedProject.isWorktree) return selectedProject.path;
    return workspaceProjects[0]?.path || '';
  }, [selectedProject, workspaceProjects]);

  const timezoneOptions = useMemo(() => {
    const set = new Set(COMMON_TIMEZONES);
    const localTz = detectDefaultTimezone();
    if (localTz) set.add(localTz);
    if (formValues?.timezone) set.add(formValues.timezone);
    return [...set];
  }, [formValues?.timezone]);

  const setBusy = useCallback((key, val) => {
    setBusyIds((prev) => {
      if (val) return { ...prev, [key]: true };
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  // bypassModal 打开时拦截 Escape 只关弹窗、不关闭底下面板
  useEffect(() => {
    if (!bypassModal) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape' || submitting) return;
      e.stopPropagation();
      e.preventDefault();
      setBypassModal(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [bypassModal, submitting]);

  // 面板挂载拉取任务与当前筛选收件箱
  useEffect(() => {
    const store = useAutomationStore.getState();
    void store.fetchTasks();
    void store.fetchRuns(store.runsFilter);
  }, []);

  // 表单日程实时预览（防抖调用后端单一真源 POST /api/automations/preview-schedule）
  useEffect(() => {
    if (!formState || !formValues) return undefined;
    const payload = {
      scheduleType: formValues.scheduleType,
      timezone: formValues.timezone || detectDefaultTimezone(),
    };
    if (formValues.scheduleType === 'cron') {
      const expr = String(formValues.cronExpr || '').trim();
      if (!expr) {
        setPreviewState({ loading: false, data: null, error: '请输入 5 段 Cron 表达式' });
        return undefined;
      }
      payload.cronExpr = expr;
    } else {
      if (!formValues.runAtLocal) {
        setPreviewState({ loading: false, data: null, error: '请选择执行时间' });
        return undefined;
      }
      const runAtIso = zonedWallTimeToIso(formValues.runAtLocal, payload.timezone);
      if (!runAtIso) {
        setPreviewState({ loading: false, data: null, error: '时间格式无效' });
        return undefined;
      }
      payload.runAt = runAtIso;
    }

    const ctrl = new AbortController();
    setPreviewState((prev) => ({ ...prev, loading: true, error: null }));
    const timer = setTimeout(async () => {
      const r = await useAutomationStore.getState().previewSchedule(payload, ctrl.signal);
      if (ctrl.signal.aborted || !mountedRef.current) return;
      if (r.ok && r.data) {
        setPreviewState({ loading: false, data: r.data, error: null });
      } else if (!r.aborted) {
        setPreviewState({ loading: false, data: null, error: r.error || '日程规则无效' });
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [
    formState,
    formValues?.scheduleType,
    formValues?.cronExpr,
    formValues?.runAtLocal,
    formValues?.timezone,
  ]);

  const handleFilterChange = (nextFilter) => {
    setNotice(null);
    void useAutomationStore.getState().fetchRuns(nextFilter);
  };

  const handleRefresh = () => {
    setNotice(null);
    const store = useAutomationStore.getState();
    void store.fetchTasks();
    void store.fetchRuns(store.runsFilter);
  };

  const handleConcurrencyChange = async (e) => {
    const val = Number(e.target.value);
    if (!Number.isInteger(val) || val < 1 || val > 5) return;
    setNotice(null);
    const r = await useAutomationStore.getState().updateSettings(val);
    if (!r.ok && mountedRef.current) {
      setNotice({ kind: 'error', text: r.error || '更新并发上限失败' });
    }
  };

  const handleOpenCreate = () => {
    setNotice(null);
    setBypassModal(null);
    setPreviewState({ loading: false, data: null, error: null });
    setCustomCwdInput(workspaceProjects.length === 0);
    setFormValues(buildInitialForm(null, defaultCwd));
    setFormState({ mode: 'create', taskId: null, initialTask: null });
  };

  const handleOpenEdit = async (task) => {
    if (!task?.id) return;
    setNotice(null);
    setBypassModal(null);
    setLoadingEditId(task.id);
    const detail = await useAutomationStore.getState().fetchTaskDetail(task.id);
    if (!mountedRef.current) return;
    setLoadingEditId(null);
    const fullTask = detail.ok && detail.data?.task ? detail.data.task : task;
    const inWorkspaceList = workspaceProjects.some(
      (p) => normalizePathCompare(p.path) === normalizePathCompare(fullTask.cwd),
    );
    setCustomCwdInput(workspaceProjects.length === 0 && !inWorkspaceList);
    setPreviewState({ loading: false, data: null, error: null });
    setFormValues(buildInitialForm(fullTask, defaultCwd));
    setFormState({ mode: 'edit', taskId: fullTask.id, initialTask: fullTask });
  };

  const handleCloseForm = () => {
    setBypassModal(null);
    setFormState(null);
    setFormValues(null);
    setPreviewState({ loading: false, data: null, error: null });
  };

  const handlePresetChange = (presetId) => {
    const preset = SCHEDULE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setFormValues((prev) => {
      if (!prev) return prev;
      if (preset.scheduleType === 'once') {
        return {
          ...prev,
          preset: 'once',
          scheduleType: 'once',
          runAtLocal: prev.runAtLocal || formatDateTimeInTimeZone(null, prev.timezone || detectDefaultTimezone()),
        };
      }
      return {
        ...prev,
        preset: preset.id,
        scheduleType: 'cron',
        cronExpr: preset.id === 'custom_cron' ? (prev.cronExpr || '0 9 * * 1-5') : preset.cronExpr,
      };
    });
  };

  const handlePickCwd = async () => {
    const picked = await pickDirectory();
    if (!picked || !mountedRef.current) return;
    setFormValues((prev) => (prev ? { ...prev, cwd: picked } : prev));
    const matchesSelect = workspaceProjects.some(
      (p) => normalizePathCompare(p.path) === normalizePathCompare(picked),
    );
    if (!matchesSelect) setCustomCwdInput(true);
  };

  const submitForm = async (targetEnabled, confirmBypass = false) => {
    if (!formState || !formValues) return;
    const errText = validateAutomationForm(formValues);
    if (errText) {
      setNotice({ kind: 'error', text: errText });
      return;
    }

    const isEdit = formState.mode === 'edit';
    const requireBypass = needsBypassConfirmation({
      permissionMode: formValues.permissionMode,
      isEdit,
      initialTask: formState.initialTask,
      cwd: formValues.cwd,
      prompt: formValues.prompt,
    });
    if (requireBypass && !confirmBypass) {
      setBypassModal({ targetEnabled });
      return;
    }

    const payload = buildAutomationSubmitPayload(formValues, {
      enabled: targetEnabled,
      confirmBypass,
    });

    setSubmitting(true);
    setNotice(null);
    const store = useAutomationStore.getState();
    const res = isEdit
      ? await store.updateTask(formState.taskId, payload)
      : await store.createTask(payload);
    if (!mountedRef.current) return;
    setSubmitting(false);

    if (!res.ok) {
      if (res.code === 'AUTO_BYPASS_CONFIRM_REQUIRED') {
        setBypassModal({ targetEnabled });
        return;
      }
      setNotice({ kind: 'error', text: res.error || '保存自动化任务失败' });
      return;
    }

    setBypassModal(null);
    setFormState(null);
    setFormValues(null);
    setActiveTab('tasks');
    if (res.data?.retainedWorktreePath) {
      setNotice({
        kind: 'info',
        text: `任务已更新；旧托管工作树含未提交改动已保留：${basenameOfPath(res.data.retainedWorktreePath)}`,
      });
    }
  };

  const handleToggleTask = async (task) => {
    if (!task?.id) return;
    const key = `toggle:${task.id}`;
    setBusy(key, true);
    setNotice(null);
    const r = await useAutomationStore.getState().updateTask(task.id, { enabled: !task.enabled });
    if (!mountedRef.current) return;
    setBusy(key, false);
    if (!r.ok) {
      setNotice({ kind: 'error', text: r.error || '切换任务启停失败' });
    }
  };

  const handleRunTaskNow = async (task) => {
    if (!task?.id) return;
    const key = `run:${task.id}`;
    setBusy(key, true);
    setNotice(null);
    const r = await useAutomationStore.getState().runTaskNow(task.id);
    if (!mountedRef.current) return;
    setBusy(key, false);
    if (!r.ok) {
      setNotice({ kind: 'error', text: r.error || '立即试跑失败' });
      return;
    }
    setNotice({
      kind: 'info',
      text: r.data?.queued ? `「${task.name}」已加入并发排队` : `「${task.name}」已开始试跑`,
    });
  };

  const handleDeleteTask = async (task) => {
    if (!task?.id || deleteRestricted) return;
    const ok = await confirmDialog(
      `确定删除自动化任务「${task.name}」？`,
      {
        detail: '历史运行记录将保留在收件箱（可随时在收件箱手动删除），无改动的旧托管工作树会自动清理。',
        danger: true,
        confirmText: '删除任务',
      },
    );
    if (!ok || !mountedRef.current) return;

    const key = `del:${task.id}`;
    setBusy(key, true);
    setNotice(null);
    let r = await useAutomationStore.getState().deleteTask(task.id, { force: false });
    if (!mountedRef.current) return;
    if (!r.ok && r.code === 'AUTO_TASK_RUNNING') {
      const forceOk = await confirmDialog(
        `任务「${task.name}」正在运行中，是否强制中止当前运行并删除该任务？`,
        { danger: true, confirmText: '强制中止并删除' },
      );
      if (forceOk && mountedRef.current) {
        r = await useAutomationStore.getState().deleteTask(task.id, { force: true });
      } else {
        setBusy(key, false);
        return;
      }
    }
    if (!mountedRef.current) return;
    setBusy(key, false);
    if (!r.ok) {
      setNotice({ kind: 'error', text: r.error || '删除任务失败' });
    } else if (r.data?.retainedWorktreePath) {
      setNotice({
        kind: 'info',
        text: `已删除任务；旧工作树有改动已保留：${basenameOfPath(r.data.retainedWorktreePath)}`,
      });
    }
  };

  const handleOpenRunSession = async (run) => {
    if (!run?.sessionId) return;
    setNotice(null);
    if (run.status !== 'running' && !run.read && !run.archived) {
      void useAutomationStore.getState().patchRun(run.id, { read: true });
    }
    if (typeof onOpenSession === 'function') {
      onOpenSession(run);
    } else if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('cgui:open-automation-session', { detail: { run } }));
    }
  };

  const handleToggleRunRead = async (run) => {
    if (!run?.id || run.status === 'running') return;
    const key = `read:${run.id}`;
    setBusy(key, true);
    setNotice(null);
    // 已归档记录标未读需同时取消归档（遵守 INTERFACE §2.2 #11）
    const patch = run.archived
      ? { archived: false, read: false }
      : { read: !run.read };
    const r = await useAutomationStore.getState().patchRun(run.id, patch);
    if (!mountedRef.current) return;
    setBusy(key, false);
    if (!r.ok) setNotice({ kind: 'error', text: r.error || '更新已读状态失败' });
  };

  const handleToggleRunArchive = async (run) => {
    if (!run?.id || run.status === 'running') return;
    const key = `arch:${run.id}`;
    setBusy(key, true);
    setNotice(null);
    const r = await useAutomationStore.getState().patchRun(run.id, { archived: !run.archived });
    if (!mountedRef.current) return;
    setBusy(key, false);
    if (!r.ok) setNotice({ kind: 'error', text: r.error || '归档操作失败' });
  };

  const handleCancelRun = async (run) => {
    if (!run?.id || run.status !== 'running') return;
    const key = `cancel:${run.id}`;
    setBusy(key, true);
    setNotice(null);
    const r = await useAutomationStore.getState().cancelRun(run.id);
    if (!mountedRef.current) return;
    setBusy(key, false);
    if (!r.ok) setNotice({ kind: 'error', text: r.error || '中止运行失败' });
  };

  const handleRetryRun = async (run) => {
    if (!run?.id) return;
    const key = `retry:${run.id}`;
    setBusy(key, true);
    setNotice(null);
    const r = await useAutomationStore.getState().retryRun(run.id);
    if (!mountedRef.current) return;
    setBusy(key, false);
    if (!r.ok) {
      setNotice({ kind: 'error', text: r.error || '重试运行失败' });
    } else {
      setNotice({ kind: 'info', text: r.data?.queued ? '重试已入队等待空闲槽位' : '已重新发起运行' });
    }
  };

  const handleCleanWorktree = async (run) => {
    if (!run?.id || cleanWorktreeRestricted) return;
    const key = `wt:${run.id}`;
    setBusy(key, true);
    setNotice(null);
    let r = await useAutomationStore.getState().cleanWorktree(run.id, { force: false });
    if (!mountedRef.current) return;
    if (!r.ok && r.code === 'AUTO_WORKTREE_DIRTY') {
      const dirtyCount = r.data?.dirtyFileCount ?? run.worktree?.dirtyFileCount ?? 0;
      const forceOk = await confirmDialog(
        `工作树包含 ${dirtyCount} 处未提交改动，强制清理将永久丢弃这些改动，确认继续？`,
        { danger: true, confirmText: '强制清理' },
      );
      if (forceOk && mountedRef.current) {
        r = await useAutomationStore.getState().cleanWorktree(run.id, { force: true });
      } else {
        setBusy(key, false);
        return;
      }
    }
    if (!mountedRef.current) return;
    setBusy(key, false);
    if (!r.ok) {
      setNotice({ kind: 'error', text: r.error || '清理工作树失败' });
    } else {
      setNotice({ kind: 'info', text: '托管工作树已清理' });
    }
  };

  const handleMarkAllRead = async () => {
    if (summary.unreadCount <= 0) return;
    setBusy('markAll', true);
    setNotice(null);
    const r = await useAutomationStore.getState().markAllRead();
    if (!mountedRef.current) return;
    setBusy('markAll', false);
    if (!r.ok) setNotice({ kind: 'error', text: r.error || '全部标已读失败' });
  };

  const handleDeleteRun = async (run) => {
    if (!run?.id || run.status === 'running' || deleteRestricted) return;
    const key = `delRun:${run.id}`;
    if (busyIds[key]) return;

    const ok = await confirmDialog(
      `确定删除运行记录「${run.taskName || '自动化任务'}」？`,
      {
        detail: '仅删除此收件箱记录，不会删除关联对话会话；若无改动且分支已合入的独占工作树将自动安全清理。',
        danger: true,
        confirmText: '删除记录',
        testId: 'automation-run-delete-dialog',
      },
    );
    if (!ok || !mountedRef.current) return;

    setBusy(key, true);
    setNotice(null);
    let r;
    let attemptedForceClean = false;
    try {
      r = await useAutomationStore.getState().deleteRun(run.id, { worktreePolicy: 'block' });
      if (!mountedRef.current) return;

      if (!r.ok && r.status === 409 && r.code === 'AUTO_RUN_HAS_RETAINED_WORKTREE') {
        const spec = buildRetainedWorktreeDialogSpec(r.data);
        const wtRes = await confirmDialog(spec.message, {
          detail: spec.detail,
          danger: true,
          confirmText: '确认删除记录',
          checkbox: spec.checkbox,
          testId: 'automation-run-delete-wt-dialog',
        });
        if (!mountedRef.current) return;
        const confirmed = spec.checkbox ? Boolean(wtRes?.confirmed) : Boolean(wtRes);
        if (!confirmed) return;
        const wantsForceClean = Boolean(spec.checkbox && wtRes?.checked);
        attemptedForceClean = wantsForceClean;
        r = await useAutomationStore.getState().deleteRun(
          run.id,
          wantsForceClean
            ? { worktreePolicy: 'force_clean', deleteBranch: true }
            : { worktreePolicy: 'keep' },
        );
        if (!mountedRef.current) return;
      }

      if (!r.ok) {
        if (attemptedForceClean && (r.status === 403 || r.status === 409 || r.status >= 500)) {
          setNotice({
            kind: 'error',
            text: `${r.error || '强制清理工作树失败'}。如需仅删除收件箱记录，请再次点击删除且不勾选强制清理以保留目录。`,
          });
        } else {
          setNotice({ kind: 'error', text: r.error || '删除运行记录失败' });
        }
        return;
      }

      const disp = r.data?.worktreeDisposition;
      if (disp === 'auto_cleaned') {
        setNotice({ kind: 'info', text: '已删除运行记录，并自动清理无改动工作树' });
      } else if (disp === 'cleaned') {
        setNotice({ kind: 'info', text: '已删除运行记录并强制清理隔离工作树' });
      } else if (disp === 'kept' && r.data?.retainedWorktreePath) {
        setNotice({ kind: 'info', text: `已删除运行记录，工作树目录已保留：${basenameOfPath(r.data.retainedWorktreePath)}` });
      } else {
        setNotice({ kind: 'info', text: '已删除运行记录' });
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({ kind: 'error', text: err?.message || '删除运行记录失败' });
      }
    } finally {
      if (mountedRef.current) setBusy(key, false);
    }
  };

  const handleClearArchived = async () => {
    if (deleteRestricted || runs.length === 0 || busyIds.clearArchived) return;
    const res = await confirmDialog(
      '确定清空全部已归档的自动化运行记录？',
      {
        detail: '仅删除已归档记录，不影响未归档记录、运行中任务及关联对话会话；默认自动清理无改动且分支已合入的独占工作树，有改动或不可核验的路径将保留最新 1 条记录。',
        danger: true,
        confirmText: '清空已归档',
        checkbox: { label: '保留全部隔离工作树目录（仅删除收件箱记录，不执行工作树清理）' },
        testId: 'automation-clear-archived-dialog',
      },
    );
    if (!res?.confirmed || !mountedRef.current) return;

    setBusy('clearArchived', true);
    setNotice(null);
    try {
      const r = await useAutomationStore.getState().clearArchivedRuns({ keepWorktrees: Boolean(res.checked) });
      if (!mountedRef.current) return;

      if (!r.ok) {
        setNotice({ kind: 'error', text: r.error || '清空已归档记录失败' });
        return;
      }

      const deletedCount = r.data?.deletedCount ?? 0;
      const skippedCount = r.data?.skippedCount ?? 0;
      const autoCleaned = r.data?.autoCleanedWorktreeCount ?? 0;
      const retainedCount = Array.isArray(r.data?.retainedWorktreePaths) ? r.data.retainedWorktreePaths.length : 0;

      if (skippedCount > 0) {
        setNotice({
          kind: 'info',
          text: `已清空 ${deletedCount} 条已归档记录，跳过 ${skippedCount} 条（含未提交改动、未合入分支、运行中或清理失败的记录），可在列表中逐条点击删除处理。`,
        });
      } else if (deletedCount > 0 && autoCleaned > 0) {
        setNotice({ kind: 'info', text: `已清空 ${deletedCount} 条已归档记录，并自动清理 ${autoCleaned} 个无改动工作树` });
      } else if (deletedCount > 0 && retainedCount > 0) {
        setNotice({ kind: 'info', text: `已清空 ${deletedCount} 条已归档记录，已保留 ${retainedCount} 个隔离工作树目录` });
      } else if (deletedCount > 0) {
        setNotice({ kind: 'info', text: `已清空 ${deletedCount} 条已归档记录` });
      } else {
        setNotice({ kind: 'info', text: '暂无可清空的已归档记录' });
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({ kind: 'error', text: err?.message || '清空已归档记录失败' });
      }
    } finally {
      if (mountedRef.current) setBusy('clearArchived', false);
    }
  };

  // ── 表单子视图（新建 / 编辑） ──
  if (formState && formValues) {
    const isEdit = formState.mode === 'edit';
    const selectCwdOptions = (() => {
      const opts = workspaceProjects.map((p) => ({ value: p.path, label: p.name || basenameOfPath(p.path) || p.path }));
      if (
        formValues.cwd
        && !opts.some((o) => normalizePathCompare(o.value) === normalizePathCompare(formValues.cwd))
      ) {
        opts.unshift({ value: formValues.cwd, label: `${basenameOfPath(formValues.cwd)} (${formValues.cwd})` });
      }
      return opts;
    })();

    return (
      <div
        data-testid="automations-panel"
        className="h-full flex flex-col overflow-hidden bg-canvas text-ink font-body"
      >
        <div
          data-testid="automation-form"
          className="h-full flex flex-col overflow-hidden"
        >
          {/* 顶部栏（固定不随正文滚动） */}
          <div className="shrink-0 px-3 py-2 border-b border-canvas-deep flex items-center justify-between gap-2 bg-canvas-warm/40">
            <button
              type="button"
              onClick={handleCloseForm}
              className="inline-flex items-center gap-1 text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink transition-colors"
            >
              <ChevronLeft size={14} />
              返回
            </button>
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink truncate">
              {isEdit ? '编辑自动化任务' : '新建自动化任务'}
            </span>
            <span className="w-8" aria-hidden="true" />
          </div>

          {/* 表单滚动正文 */}
          <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-3">
            {notice && (
              <div
                className={`px-2.5 py-2 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] flex items-start justify-between gap-2 border ${
                  notice.kind === 'error'
                    ? 'bg-error-subtle text-error border-error/25'
                    : 'bg-canvas-warm text-ink-soft border-canvas-deep'
                }`}
              >
                <span className="leading-snug">{notice.text}</span>
                <button type="button" onClick={() => setNotice(null)} aria-label="关闭提示" className="shrink-0 opacity-70 hover:opacity-100">
                  <X size={14} />
                </button>
              </div>
            )}

            {/* 任务名称 */}
            <label className="block space-y-1">
              <span className="text-[length:var(--fs-ui)] leading-[1.2] font-medium text-ink-soft">任务名称</span>
              <input
                type="text"
                data-testid="automation-input-name"
                value={formValues.name}
                onChange={(e) => setFormValues((v) => ({ ...v, name: e.target.value }))}
                maxLength={120}
                placeholder="例如：工作日依赖与安全巡检"
                className="w-full px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas-warm border border-canvas-deep text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
              />
            </label>

            {/* 目标工作区 */}
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[length:var(--fs-ui)] leading-[1.2] font-medium text-ink-soft">目标工作区（须已信任）</span>
                <div className="flex items-center gap-1.5">
                  {isTauri() && (
                    <button
                      type="button"
                      onClick={handlePickCwd}
                      className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink inline-flex items-center gap-0.5"
                    >
                      <FolderOpen size={14} />
                      选择目录
                    </button>
                  )}
                  {workspaceProjects.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setCustomCwdInput((v) => !v)}
                      className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink"
                    >
                      {customCwdInput ? '从列表选' : '手填路径'}
                    </button>
                  )}
                </div>
              </div>
              {customCwdInput || selectCwdOptions.length === 0 ? (
                <input
                  type="text"
                  data-testid="automation-select-cwd"
                  value={formValues.cwd}
                  onChange={(e) => setFormValues((v) => ({ ...v, cwd: e.target.value }))}
                  placeholder="/path/to/workspace"
                  className="w-full px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono bg-canvas-warm border border-canvas-deep text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
                />
              ) : (
                <select
                  data-testid="automation-select-cwd"
                  value={formValues.cwd}
                  onChange={(e) => setFormValues((v) => ({ ...v, cwd: e.target.value }))}
                  className="w-full px-2 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas-warm border border-canvas-deep text-ink focus:outline-none focus:border-accent"
                >
                  {selectCwdOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              )}
              {formValues.cwd && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono truncate" title={formValues.cwd}>
                  {formValues.cwd}
                </div>
              )}
            </div>

            {/* 提示词 */}
            <label className="block space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink-soft">任务提示词（Prompt）</span>
                <span className="text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-faint tabular-nums">
                  {[...formValues.prompt].length} / 32768
                </span>
              </div>
              <textarea
                data-testid="automation-input-prompt"
                rows={4}
                value={formValues.prompt}
                onChange={(e) => setFormValues((v) => ({ ...v, prompt: e.target.value }))}
                placeholder="描述要自动执行的检查、汇总或代码整理步骤..."
                className="w-full px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] bg-canvas-warm border border-canvas-deep text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent resize-y leading-relaxed"
              />
            </label>

            {/* 调度计划 */}
            <div className="rounded-lg border border-canvas-deep bg-canvas-warm/50 p-2.5 space-y-2.5">
              <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink-soft">
                <Calendar size={14} className="text-ink-muted" />
                日程与时区
              </div>

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">执行频率</span>
                  <select
                    data-testid="automation-schedule-preset"
                    value={formValues.preset}
                    onChange={(e) => handlePresetChange(e.target.value)}
                    className="w-full px-2 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas border border-canvas-deep text-ink focus:outline-none focus:border-accent"
                  >
                    {SCHEDULE_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">时区（IANA）</span>
                  <select
                    data-testid="automation-select-tz"
                    value={formValues.timezone}
                    onChange={(e) => setFormValues((v) => ({ ...v, timezone: e.target.value }))}
                    className="w-full px-2 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas border border-canvas-deep text-ink focus:outline-none focus:border-accent"
                  >
                    {timezoneOptions.map((tz) => (
                      <option key={tz} value={tz}>{tz}</option>
                    ))}
                  </select>
                </label>
              </div>

              {formValues.scheduleType === 'cron' ? (
                <label className="block space-y-1">
                  <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">5 段 Cron 表达式（分 时 日 月 周）</span>
                  <input
                    type="text"
                    value={formValues.cronExpr}
                    onChange={(e) => setFormValues((v) => ({ ...v, cronExpr: e.target.value, preset: 'custom_cron' }))}
                    placeholder="0 9 * * 1-5"
                    className="w-full px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono bg-canvas border border-canvas-deep text-ink focus:outline-none focus:border-accent"
                  />
                </label>
              ) : (
                <label className="block space-y-1">
                  <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">触发日期时间</span>
                  <input
                    type="datetime-local"
                    value={formValues.runAtLocal}
                    onChange={(e) => setFormValues((v) => ({ ...v, runAtLocal: e.target.value }))}
                    className="w-full px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono bg-canvas border border-canvas-deep text-ink focus:outline-none focus:border-accent"
                  />
                </label>
              )}

              {/* 实时日程预览 */}
              <div
                data-testid="automation-schedule-preview"
                className="rounded-md border border-canvas-deep/80 bg-canvas px-2.5 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] space-y-1"
              >
                {previewState.loading ? (
                  <div className="flex items-center gap-1.5 text-ink-faint">
                    <Loader2 size={14} className="animate-spin" />
                    正在校验日程…
                  </div>
                ) : previewState.error ? (
                  <div className="text-error flex items-start gap-1.5">
                    <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                    <span>{previewState.error}</span>
                  </div>
                ) : previewState.data ? (
                  <>
                    <div className="flex items-center justify-between gap-2 text-ink font-medium">
                      <span className="truncate">{previewState.data.scheduleText}</span>
                      <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint shrink-0">{previewState.data.timezone}</span>
                    </div>
                    {Array.isArray(previewState.data.nextRuns) && previewState.data.nextRuns.length > 0 && (
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted space-y-0.5">
                        <div className="text-ink-faint">未来触发时间：</div>
                        <div className="flex flex-wrap gap-1.5 font-mono tabular-nums">
                          {previewState.data.nextRuns.slice(0, 3).map((iso) => (
                            <span
                              key={iso}
                              className="px-1.5 py-0.5 rounded bg-canvas-warm border border-canvas-deep/70 text-ink-soft"
                            >
                              {formatPreviewTime(iso, previewState.data.timezone)}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="text-ink-faint">配置日程后将在此预览中文摘要与未来 3 次触发时间</div>
                )}
              </div>
            </div>

            {/* 权限与执行环境 */}
            <div className="rounded-lg border border-canvas-deep bg-canvas-warm/50 p-2.5 space-y-2.5">
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">权限模式</span>
                  <select
                    data-testid="automation-select-perm"
                    value={formValues.permissionMode}
                    onChange={(e) => setFormValues((v) => ({ ...v, permissionMode: e.target.value }))}
                    className="w-full px-2 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas border border-canvas-deep text-ink focus:outline-none focus:border-accent"
                  >
                    {PERMISSION_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">会话模式</span>
                  <select
                    data-testid="automation-select-session-mode"
                    value={formValues.sessionMode}
                    onChange={(e) => setFormValues((v) => ({ ...v, sessionMode: e.target.value }))}
                    className="w-full px-2 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas border border-canvas-deep text-ink focus:outline-none focus:border-accent"
                  >
                    <option value="new">每次新开独立会话</option>
                    <option value="reuse">复用上次会话</option>
                  </select>
                </label>
              </div>

              {formValues.permissionMode === 'bypassPermissions' && (
                <div className="rounded-md border border-error/30 bg-error-subtle px-2.5 py-2 text-[length:var(--fs-ui)] text-error flex items-start gap-1.5 leading-snug">
                  <ShieldAlert size={14} className="shrink-0 mt-0.5" />
                  <span>全放行模式会在后台无人值守时跳过命令与文件写入审批，保存前须完成显式二次确认。</span>
                </div>
              )}

              <label className="flex items-start gap-2 rounded-md border border-canvas-deep bg-canvas px-2.5 py-2 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="automation-deny-instead-of-prompting"
                  checked={Boolean(formValues.denyInsteadOfPrompting)}
                  onChange={(e) => setFormValues((v) => ({ ...v, denyInsteadOfPrompting: e.target.checked }))}
                  className="mt-0.5 accent-accent shrink-0"
                />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-[length:var(--fs-ui)] text-ink font-medium leading-snug">
                    遇需人工确认时静默拒绝（denyInsteadOfPrompting）
                  </div>
                  <div className="text-[length:var(--fs-ui)] text-ink-faint leading-snug">
                    默认开启，定时任务遇到需人工确认的操作时直接静默拒绝，不阻塞等待；取消勾选后改由无头默认策略拦截。
                  </div>
                </div>
              </label>

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">执行环境</span>
                  <select
                    data-testid="automation-select-env"
                    value={formValues.executionEnv}
                    onChange={(e) => setFormValues((v) => ({ ...v, executionEnv: e.target.value }))}
                    className="w-full px-2 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas border border-canvas-deep text-ink focus:outline-none focus:border-accent"
                  >
                    <option value="local">本地工作区</option>
                    <option value="worktree">Git Worktree 隔离</option>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">错过窗口策略</span>
                  <select
                    data-testid="automation-select-missed-policy"
                    value={formValues.missedPolicy}
                    onChange={(e) => setFormValues((v) => ({ ...v, missedPolicy: e.target.value }))}
                    className="w-full px-2 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas border border-canvas-deep text-ink focus:outline-none focus:border-accent"
                  >
                    <option value="catch_up_once">宽限内至多补跑 1 次</option>
                    <option value="skip">直接跳过</option>
                  </select>
                </label>
              </div>

              {formValues.executionEnv === 'worktree' && (
                <label className="block space-y-1">
                  <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">Worktree 基线分支/提交（可选，默认 HEAD）</span>
                  <input
                    type="text"
                    value={formValues.worktreeBaseRef}
                    onChange={(e) => setFormValues((v) => ({ ...v, worktreeBaseRef: e.target.value }))}
                    placeholder="例如：main（留空使用当前 HEAD）"
                    className="w-full px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono bg-canvas border border-canvas-deep text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
                  />
                </label>
              )}

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">超时熔断（1–60 分钟）</span>
                  <input
                    type="number"
                    data-testid="automation-input-timeout"
                    min={1}
                    max={60}
                    step={1}
                    value={formValues.timeoutMinutes}
                    onChange={(e) => setFormValues((v) => ({ ...v, timeoutMinutes: e.target.value === '' ? '' : Number(e.target.value) }))}
                    className="w-full px-2.5 py-1.5 rounded-md text-[length:var(--fs-meta)] leading-[1.2] font-mono tabular-nums bg-canvas border border-canvas-deep text-ink focus:outline-none focus:border-accent"
                  />
                </label>

                {formValues.missedPolicy === 'catch_up_once' ? (
                  <label className="space-y-1">
                    <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">补跑宽限（分钟）</span>
                    <input
                      type="number"
                      min={5}
                      max={10080}
                      step={5}
                      value={formValues.graceWindowMinutes}
                      onChange={(e) => setFormValues((v) => ({ ...v, graceWindowMinutes: e.target.value === '' ? '' : Number(e.target.value) }))}
                      className="w-full px-2.5 py-1.5 rounded-md text-[length:var(--fs-meta)] leading-[1.2] font-mono tabular-nums bg-canvas border border-canvas-deep text-ink focus:outline-none focus:border-accent"
                    />
                  </label>
                ) : (
                  <label className="space-y-1">
                    <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">指定模型（可选）</span>
                    <input
                      type="text"
                      value={formValues.model}
                      onChange={(e) => setFormValues((v) => ({ ...v, model: e.target.value }))}
                      placeholder="留空跟随全局"
                      className="w-full px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono bg-canvas border border-canvas-deep text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
                    />
                  </label>
                )}
              </div>

              {formValues.missedPolicy === 'catch_up_once' && (
                <label className="block space-y-1">
                  <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted">指定模型（可选，留空跟随全局当前模型）</span>
                  <input
                    type="text"
                    value={formValues.model}
                    onChange={(e) => setFormValues((v) => ({ ...v, model: e.target.value }))}
                    placeholder="留空跟随全局"
                    className="w-full px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono bg-canvas border border-canvas-deep text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
                  />
                </label>
              )}
            </div>

            {!isEdit && (
              <div className="text-[length:var(--fs-ui)] text-ink-faint leading-snug px-0.5">
                新建任务默认保存为暂停状态，建议先点「立即试跑」确认效果，再开启定时调度。
              </div>
            )}
          </div>

          {/* 底部提交栏（固定） */}
          <div className="shrink-0 px-3 py-2 border-t border-canvas-deep bg-canvas-warm/40 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={handleCloseForm}
              disabled={submitting}
              className="px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink hover:bg-canvas-warm transition-colors disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="automation-save-paused"
              disabled={submitting}
              onClick={() => submitForm(isEdit ? Boolean(formState.initialTask?.enabled) : false, false)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink transition-colors disabled:opacity-50"
            >
              {submitting ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
              {isEdit ? '保存修改' : '保存（暂停）'}
            </button>
            {(!isEdit || !formState.initialTask?.enabled) && (
              <button
                type="button"
                data-testid="automation-save-enable"
                disabled={submitting}
                onClick={() => submitForm(true, false)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-accent hover:bg-accent-hover text-on-accent transition-colors disabled:opacity-50"
              >
                {submitting ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
                保存并启用
              </button>
            )}
          </div>

          {/* bypassPermissions 高危显式二次确认弹窗（Portal 到 body，避免移动端 transform 面板困住 fixed 遮罩） */}
          {(() => {
            if (!bypassModal) return null;
            const modal = (
              <div
                data-cgui-confirm="1"
                data-cgui-submodal="1"
                className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/45 px-4"
                onClick={() => !submitting && setBypassModal(null)}
              >
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label="全放行权限模式二次确认"
                  className="w-[min(400px,calc(var(--app-w,100vw)-2rem))] rounded-panel bg-canvas border border-canvas-deep shadow-popover p-4 space-y-3"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-start gap-2.5">
                    <ShieldAlert size={18} className="text-error shrink-0 mt-0.5" />
                    <div className="space-y-1 min-w-0">
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink">
                        确认启用全放行模式（bypassPermissions）
                      </div>
                      <p className="text-[length:var(--fs-ui)] text-ink-soft leading-relaxed">
                        后台无人值守执行时将自动放行工作区内的文件修改与命令执行，请确认任务提示词与目标工作区可控。
                      </p>
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-muted bg-canvas-warm border border-canvas-deep rounded px-2 py-1 truncate">
                        {formValues.cwd}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => setBypassModal(null)}
                      className="px-3 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted hover:text-ink hover:bg-canvas-warm transition-colors"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="automation-bypass-confirm"
                      disabled={submitting}
                      onClick={() => submitForm(bypassModal.targetEnabled, true)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-red-600 hover:bg-red-500 text-white transition-colors disabled:opacity-50"
                    >
                      {submitting ? <Loader2 size={14} className="animate-spin" /> : <ShieldAlert size={14} />}
                      确认风险并保存
                    </button>
                  </div>
                </div>
              </div>
            );
            return typeof document !== 'undefined' && document.body
              ? createPortal(modal, document.body)
              : modal;
          })()}
        </div>
      </div>
    );
  }

  // ── 主面板双视图（收件箱 / 任务列表） ──
  return (
    <div
      data-testid="automations-panel"
      className="h-full flex flex-col overflow-hidden bg-canvas text-ink font-body"
    >
      {/* 顶部工具栏：双视图切换 + 并发设置 + 新建按钮 */}
      <div className="shrink-0 px-3 py-2 border-b border-canvas-deep flex items-center justify-between gap-2 bg-canvas-warm/40">
        <div className="inline-flex items-center rounded-md bg-canvas-warm border border-canvas-deep/80 p-0.5 shrink-0">
          <button
            type="button"
            data-testid="automations-tab-inbox"
            onClick={() => setActiveTab('inbox')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[1.2] transition-colors ${
              activeTab === 'inbox'
                ? 'bg-canvas text-ink font-medium shadow-xs'
                : 'text-ink-muted hover:text-ink'
            }`}
          >
            <History size={14} />
            <span>收件箱</span>
            {summary.unreadCount > 0 && (
              <span className="px-1 min-w-[16px] min-h-[18px] rounded-full bg-red-500 text-white text-[length:var(--fs-meta)] leading-[1.2] font-mono inline-flex items-center justify-center tabular-nums">
                {summary.unreadCount > 99 ? '99+' : summary.unreadCount}
              </span>
            )}
          </button>
          <button
            type="button"
            data-testid="automations-tab-tasks"
            onClick={() => setActiveTab('tasks')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[1.2] transition-colors ${
              activeTab === 'tasks'
                ? 'bg-canvas text-ink font-medium shadow-xs'
                : 'text-ink-muted hover:text-ink'
            }`}
          >
            <ListChecks size={14} />
            <span>任务</span>
            <span className="text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-faint tabular-nums">{summary.totalTasks}</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <label className="inline-flex items-center gap-1 text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted" title="全局最大并发运行数（1–5）">
            <span>并发</span>
            <select
              data-testid="automations-concurrency-select"
              aria-label="全局最大并发运行数"
              value={maxConcurrentRuns}
              onChange={handleConcurrencyChange}
              className="h-6 px-1 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] font-mono tabular-nums text-ink focus:outline-none focus:border-accent"
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </label>

          <button
            type="button"
            data-testid="automations-new-btn"
            onClick={handleOpenCreate}
            className="h-6 px-2 rounded-md text-[length:var(--fs-ui)] leading-[1.2] inline-flex items-center gap-1 bg-accent hover:bg-accent-hover text-on-accent transition-colors"
          >
            <Plus size={14} />
            <span>新建</span>
          </button>
        </div>
      </div>

      {/* 通知/错误横幅 */}
      {notice && (
        <div
          className={`shrink-0 mx-3 mt-2 px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] flex items-start justify-between gap-2 border ${
            notice.kind === 'error'
              ? 'bg-error-subtle text-error border-error/25'
              : 'bg-canvas-warm text-ink-soft border-canvas-deep'
          }`}
        >
          <span className="leading-snug">{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="关闭提示" className="shrink-0 opacity-70 hover:opacity-100">
            <X size={14} />
          </button>
        </div>
      )}

      {/* 收件箱视图 */}
      {activeTab === 'inbox' ? (
        <>
          <div className="shrink-0 px-3 py-2 border-b border-canvas-deep/60 flex items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1">
              {[
                { id: 'unread', label: '未读', testId: 'inbox-filter-unread' },
                { id: 'all', label: '全部', testId: 'inbox-filter-all' },
                { id: 'archived', label: '已归档', testId: 'inbox-filter-archived' },
              ].map((f) => (
                <button
                  key={f.id}
                  type="button"
                  data-testid={f.testId}
                  onClick={() => handleFilterChange(f.id)}
                  className={`px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] transition-colors ${
                    runsFilter === f.id
                      ? 'bg-accent-subtle text-accent font-medium'
                      : 'text-ink-muted hover:text-ink hover:bg-canvas-warm'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1">
              {runsFilter === 'archived' && !deleteRestricted && (
                <button
                  type="button"
                  data-testid="inbox-clear-archived"
                  disabled={runs.length === 0 || Boolean(busyIds.clearArchived)}
                  onClick={handleClearArchived}
                  className="px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error hover:bg-error-subtle transition-colors disabled:opacity-40 disabled:pointer-events-none"
                >
                  {busyIds.clearArchived ? '清空中…' : '清空已归档'}
                </button>
              )}
              <button
                type="button"
                data-testid="inbox-mark-all-read"
                disabled={summary.unreadCount <= 0 || Boolean(busyIds.markAll)}
                onClick={handleMarkAllRead}
                className="px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted hover:text-ink hover:bg-canvas-warm transition-colors disabled:opacity-40 disabled:pointer-events-none"
              >
                全部已读
              </button>
              <button
                type="button"
                onClick={handleRefresh}
                aria-label="刷新自动化列表"
                title="刷新"
                className="w-6 h-6 rounded inline-flex items-center justify-center text-ink-faint hover:text-ink hover:bg-canvas-warm transition-colors"
              >
                <RefreshCw size={14} className={loadingRuns || loadingTasks ? 'animate-spin' : ''} />
              </button>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2.5 space-y-2">
            {loadingRuns && runs.length === 0 ? (
              <div className="py-10 flex items-center justify-center text-ink-faint">
                <Loader2 size={15} className="animate-spin" />
              </div>
            ) : runs.length === 0 ? (
              <div className="py-10 text-center space-y-1.5">
                <Clock size={20} className="mx-auto text-ink-ghost" />
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted">
                  {runsFilter === 'unread'
                    ? '暂无未读运行结果'
                    : runsFilter === 'archived'
                    ? '暂无已归档记录'
                    : '暂无自动化运行记录'}
                </div>
                {summary.totalTasks === 0 && (
                  <button
                    type="button"
                    onClick={handleOpenCreate}
                    className="mt-1 inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[length:var(--fs-ui)] leading-[1.2] bg-canvas-warm border border-canvas-deep text-ink-soft hover:text-ink"
                  >
                    <Plus size={14} />
                    创建首个定时任务
                  </button>
                )}
              </div>
            ) : (
              runs.map((run) => {
                const isRunning = run.status === 'running';
                const isUnread = !isRunning && !run.read && !run.archived;
                const canRetry = run.status === 'failed' || run.status === 'timed_out' || run.status === 'cancelled';
                const hasRetainedWt = !isRunning && run.worktree?.status === 'retained';
                const durationText = formatDurationMs(run.durationMs);

                return (
                  <article
                    key={run.id}
                    data-testid={`automation-run-item-${run.id}`}
                    className={`rounded-lg border p-2.5 space-y-2 transition-colors ${
                      isUnread
                        ? 'bg-canvas border-accent/35'
                        : 'bg-canvas-warm/50 border-canvas-deep'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {isUnread && (
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-red-500 shrink-0"
                            title="未读"
                            aria-hidden="true"
                          />
                        )}
                        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink truncate" title={run.taskName}>
                          {run.taskName || '自动化任务'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <span className="px-1.5 py-0.5 rounded bg-canvas-warm border border-canvas-deep/70 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">
                          {TRIGGER_LABELS[run.trigger] || run.trigger}
                        </span>
                        <RunStatusPill status={run.status} phase={run.phase} />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono">
                      <span>{formatPreviewTime(run.startedAt)}</span>
                      {durationText && <span>耗时 {durationText}</span>}
                      {run.cwd && (
                        <span className="inline-flex items-center gap-0.5 truncate max-w-[160px]" title={run.effectiveCwd || run.cwd}>
                          <Folder size={14} className="shrink-0" />
                          <span className="truncate">{basenameOfPath(run.cwd)}</span>
                        </span>
                      )}
                      {run.permissionMode && run.permissionMode !== 'default' && (
                        <span className={run.permissionMode === 'bypassPermissions' ? 'text-error' : 'text-warning'}>
                          {run.permissionMode}
                        </span>
                      )}
                    </div>

                    {run.executionEnv === 'worktree' && run.worktree && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted bg-canvas border border-canvas-deep/70 rounded px-2 py-1">
                        <GitBranch size={14} className="shrink-0 text-ink-faint" />
                        <span className="font-mono truncate max-w-[160px]" title={run.worktree.branch || run.worktree.path}>
                          {run.worktree.branch || basenameOfPath(run.worktree.path)}
                        </span>
                        {run.worktree.status === 'retained' && (
                          <span className="text-warning font-mono tabular-nums">
                            保留 · {run.worktree.dirtyFileCount || 0} 未提交 / {run.worktree.aheadCommitCount || 0} 提交
                          </span>
                        )}
                        {run.worktree.status === 'auto_cleaned' && (
                          <span className="text-ink-faint">无改动已自动清理</span>
                        )}
                        {run.worktree.status === 'cleaned' && (
                          <span className="text-ink-faint">已清理</span>
                        )}
                        {run.worktree.status === 'active' && (
                          <span className="text-success">隔离工作树运行中</span>
                        )}
                      </div>
                    )}

                    {run.headlessDenyCount > 0 && (
                      <div className="flex items-center gap-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-warning">
                        <ShieldAlert size={14} className="shrink-0" />
                        <span>无人值守模式已自动拦截 {run.headlessDenyCount} 次需人工确认的操作</span>
                      </div>
                    )}

                    {run.sessionFallback && (
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted">
                        {run.sessionFallback === 'worktree_recreated'
                          ? '原工作树丢失，已重建工作树并新开会话'
                          : '上次会话已删除，已自动新开会话'}
                      </div>
                    )}

                    {run.summary && (
                      <div className="text-[length:var(--fs-ui)] text-ink-soft leading-relaxed whitespace-pre-wrap break-words bg-canvas border border-canvas-deep/70 rounded px-2 py-1.5">
                        {run.summary}
                      </div>
                    )}

                    {run.error && (
                      <div className="text-[length:var(--fs-ui)] text-error bg-error-subtle border border-error/20 rounded px-2 py-1.5 break-words leading-snug">
                        {run.error}
                        {run.errorCode ? <span className="ml-1 font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] opacity-80">({run.errorCode})</span> : null}
                      </div>
                    )}

                    {/* 操作按钮行 */}
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {run.sessionId && (
                        <button
                          type="button"
                          data-testid={`run-open-session-${run.id}`}
                          onClick={() => handleOpenRunSession(run)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-accent-subtle text-accent hover:bg-accent/15 transition-colors"
                        >
                          <ExternalLink size={14} />
                          打开会话
                        </button>
                      )}

                      {isRunning ? (
                        <button
                          type="button"
                          data-testid={`run-cancel-${run.id}`}
                          disabled={Boolean(busyIds[`cancel:${run.id}`])}
                          onClick={() => handleCancelRun(run)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-error-subtle text-error hover:opacity-90 border border-error/25 transition-opacity disabled:opacity-50"
                        >
                          {busyIds[`cancel:${run.id}`] ? <Loader2 size={14} className="animate-spin" /> : <Square size={14} />}
                          中止
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            data-testid={`run-toggle-read-${run.id}`}
                            disabled={Boolean(busyIds[`read:${run.id}`])}
                            onClick={() => handleToggleRunRead(run)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft transition-colors disabled:opacity-50"
                          >
                            <Check size={14} />
                            {run.archived || run.read ? '标未读' : '标已读'}
                          </button>

                          <button
                            type="button"
                            data-testid={`run-archive-${run.id}`}
                            disabled={Boolean(busyIds[`arch:${run.id}`])}
                            onClick={() => handleToggleRunArchive(run)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft transition-colors disabled:opacity-50"
                          >
                            {run.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
                            {run.archived ? '取消归档' : '归档'}
                          </button>

                          {canRetry && (
                            <button
                              type="button"
                              data-testid={`run-retry-${run.id}`}
                              disabled={Boolean(busyIds[`retry:${run.id}`])}
                              onClick={() => handleRetryRun(run)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft transition-colors disabled:opacity-50"
                            >
                              {busyIds[`retry:${run.id}`] ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}
                              重试
                            </button>
                          )}

                          {hasRetainedWt && !cleanWorktreeRestricted && (
                            <button
                              type="button"
                              data-testid={`run-clean-worktree-${run.id}`}
                              disabled={Boolean(busyIds[`wt:${run.id}`])}
                              onClick={() => handleCleanWorktree(run)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] border border-warning/35 bg-warning/10 text-warning hover:bg-warning/15 transition-colors disabled:opacity-50"
                            >
                              {busyIds[`wt:${run.id}`] ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                              清理工作树
                            </button>
                          )}

                          {!deleteRestricted && (
                            <button
                              type="button"
                              data-testid={`run-delete-${run.id}`}
                              disabled={Boolean(busyIds[`delRun:${run.id}`])}
                              onClick={() => handleDeleteRun(run)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] border border-canvas-deep bg-canvas hover:bg-error-subtle hover:text-error hover:border-error/25 text-ink-muted transition-colors disabled:opacity-50 ml-auto"
                            >
                              {busyIds[`delRun:${run.id}`] ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                              删除
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </>
      ) : (
        /* 任务列表视图 */
        <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2.5 space-y-2">
          {summary.retainedWorktreeCount > 0 && (
            <div className="px-2.5 py-1.5 rounded-md bg-canvas-warm border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5">
                <GitBranch size={14} />
                当前保留托管工作树：{summary.retainedWorktreeCount} / 20
              </span>
              <button
                type="button"
                onClick={() => setActiveTab('inbox')}
                className="text-accent hover:underline"
              >
                去收件箱管理
              </button>
            </div>
          )}

          {loadingTasks && tasks.length === 0 ? (
            <div className="py-10 flex items-center justify-center text-ink-faint">
              <Loader2 size={15} className="animate-spin" />
            </div>
          ) : tasks.length === 0 ? (
            <div className="py-10 text-center space-y-2">
              <ListChecks size={20} className="mx-auto text-ink-ghost" />
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted">尚未创建任何自动化任务</div>
              <p className="text-[length:var(--fs-ui)] text-ink-faint max-w-[240px] mx-auto leading-relaxed">
                配置定时或一次性后台任务，结果自动汇总至收件箱，无启用任务时零后台占用。
              </p>
              <button
                type="button"
                onClick={handleOpenCreate}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[1.2] bg-accent hover:bg-accent-hover text-on-accent transition-colors"
              >
                <Plus size={14} />
                新建自动化任务
              </button>
            </div>
          ) : (
            tasks.map((task) => {
              const toggleBusy = Boolean(busyIds[`toggle:${task.id}`]);
              const runBusy = Boolean(busyIds[`run:${task.id}`]);
              const delBusy = Boolean(busyIds[`del:${task.id}`]);
              const editBusy = loadingEditId === task.id;
              const previewText = task.promptPreview || (task.prompt ? task.prompt.replace(/\s+/g, ' ').slice(0, 120) : '');

              return (
                <article
                  key={task.id}
                  data-testid={`automation-task-item-${task.id}`}
                  className="rounded-lg border border-canvas-deep bg-canvas-warm/50 p-2.5 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink truncate" title={task.name}>
                        {task.name}
                      </div>
                      <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted mt-0.5">
                        <Clock size={14} className="shrink-0 text-ink-faint" />
                        <span className="truncate">{task.scheduleText || task.cronExpr || '一次性任务'}</span>
                        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint shrink-0 flex items-center gap-0.5">
                          <Globe size={14} />
                          {task.timezone}
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(task.enabled)}
                      aria-label={task.enabled ? `暂停任务 ${task.name}` : `启用任务 ${task.name}`}
                      data-testid={`task-toggle-${task.id}`}
                      disabled={toggleBusy}
                      onClick={() => handleToggleTask(task)}
                      className={`shrink-0 px-2 py-0.5 rounded-full text-[length:var(--fs-ui)] leading-[1.2] border transition-colors disabled:opacity-50 ${
                        task.enabled
                          ? 'bg-success/15 text-success border-success/30'
                          : 'bg-canvas text-ink-muted border-canvas-deep hover:text-ink'
                      }`}
                    >
                      {task.enabled ? '已启用' : '已暂停'}
                    </button>
                  </div>

                  {previewText && (
                    <div className="text-[length:var(--fs-ui)] text-ink-soft line-clamp-2 bg-canvas border border-canvas-deep/60 rounded px-2 py-1 leading-snug">
                      {previewText}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono">
                    <span className="inline-flex items-center gap-0.5 truncate max-w-[160px]" title={task.cwd}>
                      <Folder size={14} className="shrink-0" />
                      <span className="truncate">{basenameOfPath(task.cwd)}</span>
                    </span>
                    <span>{task.executionEnv === 'worktree' ? 'Worktree' : '本地'}</span>
                    <span>{task.sessionMode === 'reuse' ? '复用会话' : '新会话'}</span>
                    <span>{task.timeoutMinutes}m 超时</span>
                    {task.permissionMode && task.permissionMode !== 'default' && (
                      <span className={task.permissionMode === 'bypassPermissions' ? 'text-error' : 'text-warning'}>
                        {task.permissionMode}
                      </span>
                    )}
                  </div>

                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted flex flex-wrap items-center justify-between gap-1">
                    <span>
                      {task.enabled && task.nextRunAt
                        ? `下次触发：${formatPreviewTime(task.nextRunAt, task.timezone)}`
                        : '定时调度已暂停'}
                    </span>
                    {task.lastRunAt && (
                      <span className="font-mono text-ink-faint">
                        上次：{formatPreviewTime(task.lastRunAt, task.timezone)}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <button
                      type="button"
                      data-testid={`task-run-now-${task.id}`}
                      disabled={runBusy}
                      onClick={() => handleRunTaskNow(task)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-accent-subtle text-accent hover:bg-accent/15 transition-colors disabled:opacity-50"
                    >
                      {runBusy ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                      立即试跑
                    </button>

                    <button
                      type="button"
                      data-testid={`task-edit-${task.id}`}
                      disabled={editBusy}
                      onClick={() => handleOpenEdit(task)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft transition-colors disabled:opacity-50"
                    >
                      {editBusy ? <Loader2 size={14} className="animate-spin" /> : <Pencil size={14} />}
                      编辑
                    </button>

                    {!deleteRestricted && (
                      <button
                        type="button"
                        data-testid={`task-delete-${task.id}`}
                        disabled={delBusy}
                        onClick={() => handleDeleteTask(task)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] border border-canvas-deep bg-canvas hover:bg-error-subtle hover:text-error hover:border-error/25 text-ink-muted transition-colors disabled:opacity-50 ml-auto"
                      >
                        {delBusy ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                        删除
                      </button>
                    )}
                  </div>
                </article>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
