// r373: 会话分叉方式选择弹窗（原位分叉 vs 独立分支 Worktree）与双入口统一调度宿主。
// 遵循零裸 <select>、零原生弹窗、零 Emoji、零裸视口单位、text-[length:var(--fs-*)] 与捕获期 IME-safe Esc 守卫。
import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Info,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import {
  FORK_RUNNING_CONFIRM,
  beginFork,
  endFork,
  forkTitleFor,
  hasValidAbsoluteCwd,
  resolveForkAuthMode,
} from '../utils/forkTitle.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import {
  buildAutoWorktreeName,
  getWorktreeNamePrefix,
  isValidWorktreeNameClient,
} from '../utils/worktreePrefs.js';
import { ensureWorkspaceTrusted } from '../utils/workspaceTrust.js';

const FORK_PROBE_TIMEOUT_MS = 6500;

let hostUpdater = null;
let probeSeq = 0;
let activeProbeCtrl = null;

function abortActiveProbe() {
  if (activeProbeCtrl) {
    try { activeProbeCtrl.abort(); } catch {}
    activeProbeCtrl = null;
  }
}

export async function probeForForkSummary(cwd, { timeoutMs = FORK_PROBE_TIMEOUT_MS, fetchFn = fetch } = {}) {
  abortActiveProbe();
  const ctrl = new AbortController();
  activeProbeCtrl = ctrl;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { ctrl.abort(); } catch {}
  }, timeoutMs);
  try {
    const res = await fetchFn(
      `/api/worktree/session-summary?cwd=${encodeURIComponent(cwd)}&forFork=1`,
      { signal: ctrl.signal },
    );
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data !== 'object') {
      return {
        ok: false,
        aborted: false,
        timedOut: false,
        status: res.status,
        data: null,
        error: data?.error || `检测仓库状态失败 (HTTP ${res.status})`,
      };
    }
    return { ok: true, aborted: false, timedOut: false, status: res.status, data, error: '' };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return {
        ok: false,
        aborted: true,
        timedOut,
        status: 0,
        data: null,
        error: timedOut ? '检测仓库状态超时' : '',
      };
    }
    return {
      ok: false,
      aborted: false,
      timedOut: false,
      status: 0,
      data: null,
      error: '检测仓库状态失败',
    };
  } finally {
    clearTimeout(timer);
    if (activeProbeCtrl === ctrl) activeProbeCtrl = null;
  }
}

function resolveSessionSourceCwd(st, session, project) {
  const candidates = [
    session?.cwd,
    session?.projectPath,
    project?.path,
    st?.projects?.find((p) => p?.hash === session?.projectHash)?.path,
  ];
  for (const c of candidates) {
    if (hasValidAbsoluteCwd(c)) return c.trim();
  }
  return '';
}

async function runInPlaceForkDirect(options) {
  const {
    session,
    anchor = null,
    isRunning = false,
    confirmText = '继续分叉',
    failPrefix = '分叉失败：',
    onForkStart = null,
    onForkEnd = null,
    onInPlaceSuccess = null,
  } = options;
  if (!session?.sessionId || !session?.projectHash) return;
  if (isRunning) {
    const ok = await confirmDialog(FORK_RUNNING_CONFIRM, { confirmText });
    if (!ok) return;
  }
  if (!beginFork(session.sessionId)) return;
  onForkStart?.(session.sessionId);
  try {
    const title = forkTitleFor(useStore.getState(), session);
    const payload = {
      sessionId: session.sessionId,
      projectHash: session.projectHash,
      ...(anchor ? { upToUuid: anchor } : {}),
      title,
    };
    const res = await fetch('/api/fork', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.newSessionId) {
      await confirmDialog(`${failPrefix}${data.error || res.status}`);
      return;
    }
    await onInPlaceSuccess?.({ newSessionId: data.newSessionId, title });
  } catch (err) {
    await confirmDialog(`${failPrefix}${String(err?.message || err)}`);
  } finally {
    endFork(session.sessionId);
    onForkEnd?.();
  }
}

/**
 * 双入口（侧栏「分支会话」与对话区消息「分叉」）统一分叉入口。
 */
export async function triggerForkFlow(options) {
  const st = useStore.getState();
  const authMode = resolveForkAuthMode(st.remoteAuth);
  if (authMode === 'disabled') return;

  const { session, project = null } = options || {};
  if (!session?.sessionId || !session?.projectHash) return;

  const sourceCwd = resolveSessionSourceCwd(st, session, project);
  if (authMode === 'in-place-only' || !sourceCwd) {
    abortActiveProbe();
    probeSeq += 1;
    await runInPlaceForkDirect(options);
    return;
  }

  // 本机访问且有有效绝对目录：发起带代际号与独立 AbortController 的轻量探测
  const mySeq = ++probeSeq;
  const probe = await probeForForkSummary(sourceCwd);

  // 过期或被新点击取消的探测静默丢弃，不弹窗不报错
  if (mySeq !== probeSeq || (probe.aborted && !probe.timedOut)) {
    return;
  }

  // 二次核对当前鉴权态，防止等待探测期间已切换至公网受限态
  const latestAuthMode = resolveForkAuthMode(useStore.getState().remoteAuth);
  if (latestAuthMode === 'disabled') return;
  if (latestAuthMode === 'in-place-only') {
    await runInPlaceForkDirect(options);
    return;
  }

  // 明确非 Git 目录：免弹窗直接走原位分叉（保留既有运行中确认框）
  if (probe.ok && probe.data?.ok === true && probe.data.isGitRepo === false) {
    await runInPlaceForkDirect(options);
    return;
  }

  const isReadyGit = probe.ok && probe.data?.ok === true && probe.data.isGitRepo === true;
  if (!hostUpdater) {
    // 宿主未挂载时的兜底（如独立渲染环境）
    await runInPlaceForkDirect(options);
    return;
  }

  hostUpdater({
    seq: mySeq,
    cwd: sourceCwd,
    options,
    probeStatus: isReadyGit ? 'ready' : 'error',
    probeError: probe.timedOut
      ? '检测仓库状态超时，你仍可选择原位分叉或点击重新检测。'
      : (probe.error || '检测仓库状态失败，你仍可选择原位分叉或点击重新检测。'),
    summary: isReadyGit ? probe.data : null,
    reprobing: false,
    submitting: false,
    submitError: '',
  });
}

function validateCustomBranchInput(raw) {
  if (raw === '') return '';
  if (!raw.trim()) return '分支名称不能为空白字符。';
  if (!isValidWorktreeNameClient(raw)) {
    return '仅允许字母、数字、点（.）、下划线（_）与连字符（-），须以字母或数字开头，禁止 ..、尾点、.lock 与 Windows 系统保留名。';
  }
  return '';
}

function disabledReasonCopy(summary) {
  const reason = summary?.forkWorktreeDisabledReason;
  if (reason === 'no_head') {
    return '当前 Git 仓库尚无任何提交记录，请先创建至少一个提交后再使用独立分支分叉。';
  }
  if (reason === 'prunable') {
    return '源工作树目录已被外部移除，无法基于其创建独立分支，请切回主仓库或清理残留记录。';
  }
  if (reason === 'restricted') {
    return '当前公网受限模式不支持创建独立分支工作树。';
  }
  if (reason === 'untrusted') {
    if (summary?.canTrustInPlace === true && summary?.untrustedTarget) {
      return '该仓库尚未信任，完成信任后即可创建独立分支。';
    }
    return '此外部工作树目录尚未直接信任，请先将其添加为工作区并完成信任，或切换到所属主仓库后再创建独立分支。';
  }
  return '当前目录暂不可创建独立分支工作树。';
}

export default function ForkChoiceModal({
  open,
  seq = 0,
  onClose,
  isRunning = false,
  probeStatus = 'ready',
  probeError = '',
  summary = null,
  reprobing = false,
  onReprobe = null,
  onSubmit = null,
  submitting = false,
  submitError = '',
}) {
  const [mode, setMode] = useState('in-place');
  const [customOpen, setCustomOpen] = useState(false);
  const [customName, setCustomName] = useState('');
  const [trusting, setTrusting] = useState(false);
  const [trustError, setTrustError] = useState('');

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const trustingRef = useRef(trusting);
  trustingRef.current = trusting;

  useEffect(() => {
    if (open) {
      setMode('in-place');
      setCustomOpen(false);
      setCustomName('');
      setTrusting(false);
      setTrustError('');
    }
  }, [open, seq]);

  const canWorktree = probeStatus === 'ready' && summary?.canForkWorktree === true;
  useEffect(() => {
    if (!canWorktree && mode === 'worktree') {
      setMode('in-place');
    }
  }, [canWorktree, mode]);

  // 捕获期 Esc 监听：避让输入法合成与嵌套确认框/信任框，且 stopPropagation 绝不中止正在生成的会话
  useEffect(() => {
    if (!open) return undefined;
    const onEsc = (e) => {
      if (e.key !== 'Escape') return;
      if (isImeKeydown(e)) return;
      if (document.querySelector('[data-cgui-confirm], [data-cgui-trust-dialog="1"]')) return;
      e.preventDefault();
      e.stopPropagation();
      if (!submittingRef.current && !trustingRef.current) {
        onCloseRef.current?.();
      }
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [open]);

  if (!open) return null;

  const namePrefix = getWorktreeNamePrefix();
  const autoPreview = namePrefix ? `gui/${namePrefix}-<自动后缀>` : 'gui/wt-<自动后缀>';
  const customNameError = mode === 'worktree' && customOpen ? validateCustomBranchInput(customName) : '';
  const canSubmit = !submitting && !reprobing && !trusting && (mode === 'in-place' || (canWorktree && !customNameError));
  const dirtyCount = typeof summary?.dirtyFileCount === 'number' && summary.dirtyFileCount > 0
    ? summary.dirtyFileCount
    : 0;
  const showInPlaceTrust = probeStatus === 'ready'
    && summary?.forkWorktreeDisabledReason === 'untrusted'
    && summary?.canTrustInPlace === true
    && Boolean(summary?.untrustedTarget);

  const submitChoice = () => {
    if (!canSubmit) return;
    onSubmit?.({
      mode,
      customName: mode === 'worktree' && customOpen ? customName : '',
    });
  };

  const handleTrustInPlace = async () => {
    if (trusting || reprobing || submitting || !summary?.untrustedTarget) return;
    setTrusting(true);
    setTrustError('');
    try {
      const ok = await ensureWorkspaceTrusted(summary.untrustedTarget);
      if (ok) {
        await onReprobe?.();
      }
    } catch {
      setTrustError('完成工作区信任时出现异常，请重试。');
    } finally {
      setTrusting(false);
    }
  };

  return (
    <div
      data-cgui-submodal="1"
      data-testid="fork-choice-backdrop"
      className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting && !trusting) {
          onClose?.();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="cgui-fork-choice-title"
        data-testid="fork-choice-modal"
        className="w-[min(520px,calc(var(--app-w,100%)-24px))] max-w-full rounded-panel bg-canvas border border-canvas-deep shadow-popover font-body text-ink overflow-hidden"
      >
        <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-canvas-deep/70">
          <div className="flex items-center gap-2 min-w-0">
            <GitBranch size={16} className="text-accent shrink-0" />
            <h2
              id="cgui-fork-choice-title"
              className="text-[length:var(--fs-title)] leading-[var(--lh-title)] font-semibold text-ink truncate"
            >
              选择分叉方式
            </h2>
          </div>
          <button
            type="button"
            aria-label="关闭分叉弹窗"
            disabled={submitting || trusting}
            onClick={() => onClose?.()}
            className="inline-flex items-center justify-center w-7 h-7 rounded-md text-ink-muted hover:text-ink hover:bg-canvas-warm disabled:opacity-40 transition-colors shrink-0"
          >
            <X size={16} />
          </button>
        </div>

        <div className="px-5 py-4 space-y-3 max-h-[calc(var(--app-h,800px)*0.72)] overflow-y-auto">
          {isRunning && (
            <div
              data-testid="fork-choice-running-notice"
              className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink"
            >
              <AlertTriangle size={15} className="text-amber-600 shrink-0 mt-0.5" />
              <span>
                该会话正在运行中：分叉只复制当前已落盘的对话内容，正在进行的回合与子代理不会带入新会话，原会话也不会停止。
              </span>
            </div>
          )}

          <div role="radiogroup" aria-label="分叉模式选择" className="space-y-2.5">
            {/* 选项 1：原位分叉（默认选中） */}
            <div
              className={`rounded-lg border transition-colors ${
                mode === 'in-place'
                  ? 'border-accent bg-accent/5'
                  : 'border-canvas-deep bg-canvas hover:bg-canvas-warm/50'
              }`}
            >
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'in-place'}
                data-testid="fork-choice-option-in-place"
                disabled={submitting}
                onClick={() => setMode('in-place')}
                className="w-full text-left px-3.5 py-3 flex items-start gap-3 focus:outline-none"
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 inline-flex items-center justify-center w-4 h-4 rounded-full border shrink-0 ${
                    mode === 'in-place' ? 'border-accent bg-accent text-on-accent' : 'border-ink-faint'
                  }`}
                >
                  {mode === 'in-place' && <Check size={11} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink">
                    原位分叉
                  </span>
                  <span className="block mt-0.5 text-[length:var(--fs-meta)] leading-[1.45] text-ink-muted">
                    在当前工作目录创建新会话，保留上下文历史，不新建工作树或切换本地分支。
                  </span>
                </span>
              </button>
            </div>

            {/* 选项 2：分叉到独立分支（Worktree） */}
            <div
              className={`rounded-lg border transition-colors ${
                !canWorktree
                  ? 'border-canvas-deep/70 bg-canvas-warm/40'
                  : mode === 'worktree'
                    ? 'border-accent bg-accent/5'
                    : 'border-canvas-deep bg-canvas hover:bg-canvas-warm/50'
              }`}
            >
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'worktree'}
                aria-disabled={!canWorktree || undefined}
                disabled={!canWorktree || submitting}
                data-testid="fork-choice-option-worktree"
                onClick={() => {
                  if (canWorktree) setMode('worktree');
                }}
                className="w-full text-left px-3.5 py-3 flex items-start gap-3 focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed"
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 inline-flex items-center justify-center w-4 h-4 rounded-full border shrink-0 ${
                    mode === 'worktree' && canWorktree ? 'border-accent bg-accent text-on-accent' : 'border-ink-faint'
                  }`}
                >
                  {mode === 'worktree' && canWorktree && <Check size={11} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink">
                    分叉到独立分支（Worktree）
                  </span>
                  <span className="block mt-0.5 text-[length:var(--fs-meta)] leading-[1.45] text-ink-muted">
                    基于当前最新提交（HEAD）创建隔离工作树与独立本地分支，代码修改与原目录互不干扰。
                  </span>
                </span>
              </button>

              {/* 探测失败/超时降级与重新检测 */}
              {probeStatus === 'error' && (
                <div
                  data-testid="fork-choice-probe-error"
                  className="px-3.5 pb-3 pt-0.5 ml-7 space-y-2"
                >
                  <p className="text-[length:var(--fs-meta)] leading-[1.45] text-amber-700 dark:text-amber-400">
                    {probeError || '检测仓库状态失败，你仍可选择原位分叉或重新检测。'}
                  </p>
                  <button
                    type="button"
                    data-testid="fork-choice-reprobe-btn"
                    disabled={reprobing || submitting}
                    onClick={() => onReprobe?.()}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] text-ink hover:bg-canvas-warm disabled:opacity-50 transition-colors"
                  >
                    {reprobing ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                    <span>{reprobing ? '重新检测中…' : '重新检测'}</span>
                  </button>
                </div>
              )}

              {/* 不可用原因（no_head / prunable / untrusted / restricted） */}
              {probeStatus === 'ready' && !canWorktree && (
                <div
                  data-testid="fork-choice-disabled-reason"
                  className="px-3.5 pb-3 pt-0.5 ml-7 space-y-2"
                >
                  <p className="text-[length:var(--fs-meta)] leading-[1.45] text-ink-soft">
                    {disabledReasonCopy(summary)}
                  </p>
                  {showInPlaceTrust && (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid="fork-choice-trust-btn"
                        disabled={trusting || reprobing || submitting}
                        onClick={handleTrustInPlace}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-meta)] leading-[1.2] hover:bg-accent/90 disabled:opacity-50 transition-colors"
                      >
                        {trusting ? <Loader2 size={13} className="animate-spin" /> : <ShieldCheck size={13} />}
                        <span>{trusting ? '等待确认…' : '信任此工作区'}</span>
                      </button>
                    </div>
                  )}
                  {trustError && (
                    <p className="text-[length:var(--fs-meta)] leading-[1.4] text-error">{trustError}</p>
                  )}
                </div>
              )}

              {/* 源目录未提交改动透明告知 */}
              {canWorktree && dirtyCount > 0 && (
                <div
                  data-testid="fork-choice-dirty-notice"
                  className="mx-3.5 mb-3 ml-10 flex items-start gap-2 rounded-md border border-canvas-deep bg-canvas-warm/70 px-2.5 py-2 text-[length:var(--fs-meta)] leading-[1.45] text-ink-soft"
                >
                  <Info size={14} className="text-accent shrink-0 mt-0.5" />
                  <span>
                    源目录当前有 {dirtyCount} 处未提交改动，不会自动带入新分支，原目录文件与暂存区保持不变。
                  </span>
                </div>
              )}

              {/* 选中独立分支后的分支名预览与可折叠自定义命名 */}
              {canWorktree && mode === 'worktree' && (
                <div className="px-3.5 pb-3.5 pt-0.5 ml-7 space-y-2 border-t border-canvas-deep/50 mt-1 pt-2.5">
                  <div className="flex items-center justify-between gap-2 text-[length:var(--fs-meta)] leading-[1.4] text-ink-muted">
                    <span>
                      自动分支名预览：<code className="font-mono text-ink">{autoPreview}</code>
                    </span>
                    <button
                      type="button"
                      data-testid="fork-worktree-custom-toggle"
                      onClick={() => setCustomOpen((v) => !v)}
                      className="inline-flex items-center gap-1 text-accent hover:underline shrink-0"
                    >
                      {customOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <span>自定义名称</span>
                    </button>
                  </div>
                  {customOpen && (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[length:var(--fs-meta)] font-mono text-ink-muted shrink-0">gui/</span>
                        <input
                          type="text"
                          data-testid="fork-worktree-name-input"
                          value={customName}
                          disabled={submitting}
                          maxLength={64}
                          placeholder="留空自动生成，如 feat-auth"
                          onChange={(e) => setCustomName(e.target.value)}
                          onKeyDown={(e) => {
                            if (isImeReactKeydown(e)) return;
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              submitChoice();
                            }
                          }}
                          className="flex-1 min-w-0 rounded-md border border-canvas-deep bg-canvas px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink placeholder-ink-ghost focus:outline-none focus:border-accent"
                        />
                      </div>
                      {customNameError && (
                        <p data-testid="fork-worktree-name-error" className="text-[length:var(--fs-meta)] leading-[1.4] text-error">
                          {customNameError}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {submitError && (
            <div
              data-testid="fork-choice-submit-error"
              role="alert"
              className="rounded-lg border border-error/35 bg-error-subtle/60 px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error"
            >
              {submitError}
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-canvas-deep/70 bg-canvas-warm/40 flex items-center justify-end gap-2">
          <button
            type="button"
            data-testid="fork-choice-cancel-btn"
            disabled={submitting || trusting}
            onClick={() => onClose?.()}
            className="px-3.5 py-1.5 rounded-md border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft hover:bg-canvas-warm disabled:opacity-40 transition-colors"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="fork-choice-confirm-btn"
            disabled={!canSubmit}
            onClick={submitChoice}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] font-medium hover:bg-accent/90 disabled:opacity-40 transition-colors"
          >
            {submitting && <Loader2 size={14} className="animate-spin" />}
            <span>{submitting ? '分叉中…' : '确认分叉'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 全局唯一挂载宿主：关闭时返回 null（零 DOM 占用），负责托管重新检测防连点、鉴权降级自动收口与提交请求闭环。
 */
export function ForkChoiceModalHost() {
  const [state, setState] = useState(null);
  const stateRef = useRef(null);
  stateRef.current = state;
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isOpen = Boolean(state);

  const applyState = (next) => {
    stateRef.current = next;
    setState(next);
  };

  useEffect(() => {
    const updater = (next) => {
      stateRef.current = next;
      setState(next);
    };
    hostUpdater = updater;
    return () => {
      if (hostUpdater === updater) hostUpdater = null;
      abortActiveProbe();
    };
  }, []);

  // R1 安全-重要 4：响应式监听 remoteAuth，进入未解析或公网受限态时立即中止在途探测并关闭弹窗
  useEffect(() => {
    if (isOpen && resolveForkAuthMode(remoteAuth) === 'disabled') {
      abortActiveProbe();
      probeSeq += 1;
      stateRef.current = null;
      setState(null);
    }
  }, [isOpen, remoteAuth]);

  const handleClose = () => {
    abortActiveProbe();
    probeSeq += 1;
    applyState(null);
  };

  const handleReprobe = async () => {
    if (resolveForkAuthMode(useStore.getState().remoteAuth) === 'disabled') {
      handleClose();
      return;
    }
    const cur = stateRef.current;
    if (!cur || cur.reprobing || cur.submitting) return;
    const nextSeq = ++probeSeq;
    // R1 安全-重要 3：同步写入 stateRef.current，防同帧连点重入与快速返回导致 seq 失配卡死
    const nextState = { ...cur, seq: nextSeq, reprobing: true, submitError: '' };
    applyState(nextState);

    const probe = await probeForForkSummary(cur.cwd);

    if (resolveForkAuthMode(useStore.getState().remoteAuth) === 'disabled') {
      handleClose();
      return;
    }

    // 校验弹窗仍打开且代际号一致，静默丢弃过期或取消回调
    const latest = stateRef.current;
    if (!latest || latest.seq !== nextSeq || (probe.aborted && !probe.timedOut)) {
      return;
    }

    // 重探确认为非 Git 目录：复核鉴权后自动关闭弹窗并按原位分叉流程继续
    if (probe.ok && probe.data?.ok === true && probe.data.isGitRepo === false) {
      const savedOptions = latest.options;
      applyState(null);
      if (resolveForkAuthMode(useStore.getState().remoteAuth) === 'disabled') return;
      await runInPlaceForkDirect(savedOptions);
      return;
    }

    const isReadyGit = probe.ok && probe.data?.ok === true && probe.data.isGitRepo === true;
    applyState({
      ...latest,
      reprobing: false,
      probeStatus: isReadyGit ? 'ready' : 'error',
      probeError: probe.timedOut
        ? '检测仓库状态超时，你仍可选择原位分叉或点击重新检测。'
        : (probe.error || '检测仓库状态失败，你仍可选择原位分叉或点击重新检测。'),
      summary: isReadyGit ? probe.data : null,
    });
  };

  const handleSubmit = async ({ mode, customName }) => {
    if (resolveForkAuthMode(useStore.getState().remoteAuth) === 'disabled') {
      handleClose();
      return;
    }
    const cur = stateRef.current;
    if (!cur || cur.submitting) return;
    const submitSeq = cur.seq;
    const {
      session,
      anchor = null,
      onForkStart = null,
      onForkEnd = null,
      onInPlaceSuccess = null,
      onWorktreeSuccess = null,
    } = cur.options || {};
    if (!session?.sessionId || !session?.projectHash) return;

    if (!beginFork(session.sessionId)) return;
    onForkStart?.(session.sessionId);
    // R1 安全-重要 3：同步写入 stateRef.current，杜绝同帧二次提交
    applyState({ ...cur, submitting: true, submitError: '' });

    try {
      const title = forkTitleFor(useStore.getState(), session);
      const payload = {
        sessionId: session.sessionId,
        projectHash: session.projectHash,
        ...(anchor ? { upToUuid: anchor } : {}),
        title,
      };
      if (mode === 'worktree') {
        payload.mode = 'worktree';
        const trimmedCustom = typeof customName === 'string' ? customName.trim() : '';
        if (trimmedCustom) {
          payload.worktree = { name: trimmedCustom };
        } else {
          const prefix = getWorktreeNamePrefix();
          const autoName = prefix ? buildAutoWorktreeName(prefix) : '';
          if (autoName) payload.worktree = { name: autoName };
        }
      }

      const res = await fetch('/api/fork', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));

      if (resolveForkAuthMode(useStore.getState().remoteAuth) === 'disabled') {
        if (stateRef.current?.seq === submitSeq) applyState(null);
        return;
      }

      if (!res.ok || !data.newSessionId) {
        if (stateRef.current?.seq === submitSeq) {
          applyState({
            ...stateRef.current,
            submitting: false,
            submitError: data.error || `分叉失败 (HTTP ${res.status})`,
          });
        }
        return;
      }

      if (stateRef.current?.seq === submitSeq) {
        applyState(null);
      }
      if (mode === 'worktree') {
        await onWorktreeSuccess?.({
          newSessionId: data.newSessionId,
          title,
          projectHash: data.projectHash,
          projectPath: data.projectPath || data.worktree?.path || '',
          worktree: data.worktree || null,
        });
      } else {
        await onInPlaceSuccess?.({ newSessionId: data.newSessionId, title });
      }
    } catch (err) {
      if (stateRef.current?.seq === submitSeq) {
        applyState({
          ...stateRef.current,
          submitting: false,
          submitError: `分叉失败：${String(err?.message || '网络异常')}`,
        });
      }
    } finally {
      endFork(session.sessionId);
      onForkEnd?.();
    }
  };

  if (!state) return null;

  return (
    <ForkChoiceModal
      open
      seq={state.seq}
      onClose={handleClose}
      isRunning={Boolean(state.options?.isRunning)}
      probeStatus={state.probeStatus}
      probeError={state.probeError}
      summary={state.summary}
      reprobing={state.reprobing}
      onReprobe={handleReprobe}
      onSubmit={handleSubmit}
      submitting={state.submitting}
      submitError={state.submitError}
    />
  );
}
