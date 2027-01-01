import React, { useState, useEffect, useCallback, useRef, useId } from 'react';
import {
  GitBranch, GitMerge, Trash2, RefreshCw, Copy, Check,
  AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, X,
  FolderOpen, FileDiff,
} from './Icon.jsx';
import { AnchoredPopover } from './SessionSelectors.jsx';
import { useStore } from '../stores/sessionStore.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { copyText } from '../utils/clipboard.js';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { getWorktreeAutoArchive, basenameFromPath } from '../utils/worktreePrefs.js';

/** r352 M10: 将后端合并指引中的 Git 术语（prunable / detached HEAD）转为直白中文，避免生涩英文外露。 */
function humanizeWorktreeText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .replace(/该工作树目录已被外部删除（处于\s*prunable\s*状态），请先执行安全清理移除残留元数据记录。/gi, '该隔离工作树目录已被外部移除，请先执行安全清理移除残留记录。')
    .replace(/[（(]\s*处于\s*prunable\s*状态\s*[）)]/gi, '')
    .replace(/\bprunable\b/gi, '目录已移除')
    .replace(/分离头指针\s*[（(]\s*detached\s+HEAD\s*[）)]/gi, '游离提交（未挂分支）')
    .replace(/\bdetached\s+HEAD\b/gi, '游离提交（未挂分支）');
}

export default function WorktreeSessionPopover({
  cwd = '',
  branchHint = null,
  isStreaming = false,
  tabIndex = 0,
  sessionId = null,
  projectHash = null,
  isRestricted = false,
  onOpenChanges = null,
  onSummaryChange = null,
  onCleaned = null,
  compact = false,
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [summary, setSummary] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [copiedIdx, setCopiedIdx] = useState(-1);

  // 未提交改动勾选提交区
  const [commitOpen, setCommitOpen] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState(() => new Set());
  const [commitMsg, setCommitMsg] = useState('');
  const [submittingCommit, setSubmittingCommit] = useState(false);
  const [merging, setMerging] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [revealing, setRevealing] = useState(false);

  const capsuleRef = useRef(null);
  const sessionEpochRef = useRef(0);
  const reqSeqRef = useRef(0);
  const abortRef = useRef(null);
  const onSummaryChangeRef = useRef(onSummaryChange);
  onSummaryChangeRef.current = onSummaryChange;
  const rawId = useId();
  const popoverId = `wt-session-popover-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const fetchSummary = useCallback(async () => {
    abortRef.current?.abort();
    const seq = ++reqSeqRef.current;
    // 公网受限模式可能将 $HOME 下工作区脱敏为 ~/...，非绝对路径不发探测避免 400
    if (!cwd || !/^(?:\/|[A-Za-z]:[\\/])/.test(cwd)) {
      abortRef.current = null;
      setSummary(null);
      onSummaryChangeRef.current?.(null);
      setLoading(false);
      return;
    }
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    setError('');
    try {
      const r = await fetch(`/api/worktree/session-summary?cwd=${encodeURIComponent(cwd)}`, {
        cache: 'no-store',
        signal: ac.signal,
      });
      const d = await r.json().catch(() => ({}));
      if (seq !== reqSeqRef.current || ac.signal.aborted) return;
      if (!r.ok) {
        setSummary(null);
        onSummaryChangeRef.current?.(null);
        setError(d.error || `读取分支状态失败 (HTTP ${r.status})`);
        return;
      }
      setSummary(d);
      onSummaryChangeRef.current?.(d);
      if (Array.isArray(d?.dirtyFiles)) {
        setSelectedFiles(new Set(d.dirtyFiles.map((f) => f.file)));
      }
    } catch (err) {
      if (err?.name === 'AbortError' || seq !== reqSeqRef.current || ac.signal.aborted) return;
      setError(err?.message || '读取分支状态失败');
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    sessionEpochRef.current += 1;
    setOpen(false);
    setSummary(null);
    onSummaryChangeRef.current?.(null);
    setSelectedFiles(new Set());
    setNotice('');
    setError('');
    setCommitMsg('');
    setCommitOpen(false);
    setSubmittingCommit(false);
    setMerging(false);
    setCleaning(false);
    fetchSummary();
    return () => {
      sessionEpochRef.current += 1;
      reqSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [cwd, fetchSummary]);

  // 会话回合结束后刷新一次状态，使领先提交/脏文件/活跃态保持最新
  const prevStreamingRef = useRef(isStreaming);
  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming) {
      fetchSummary();
    }
    prevStreamingRef.current = isStreaming;
  }, [isStreaming, fetchSummary]);

  const closePopover = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => capsuleRef.current?.focus());
    }
  }, []);

  const isWorktree = Boolean(summary?.isWorktree);
  const isNormalGit = Boolean(summary?.isGitRepo && !summary?.isWorktree && summary?.branch);

  if (!isWorktree && !isNormalGit) return null;

  const displayBranch = isWorktree
    ? (summary?.branch || branchHint || (summary?.prunable ? '目录已移除' : '游离提交（未挂分支）'))
    : summary.branch;
  const dirtyCount = summary?.dirtyFileCount ?? 0;
  const aheadCount = summary?.aheadCount;
  const behindCount = summary?.behindCount;
  const mg = summary?.mergeGuidance || null;
  const isBusy = Boolean(summary?.hasActiveProcess || isStreaming);
  const dirShortName = basenameFromPath(summary?.worktreePath || summary?.root || cwd);

  const handleOpenChanges = () => {
    if (typeof tabIndex === 'number' && tabIndex >= 0) {
      useStore.getState().setActiveTabIndex(tabIndex);
    }
    if (typeof onOpenChanges === 'function') {
      onOpenChanges();
    } else {
      window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'changes', forceOpen: true } }));
    }
    setOpen(false);
  };

  const handleRevealDir = async () => {
    if (isRestricted || revealing) return;
    setRevealing(true);
    setError('');
    try {
      let r;
      if (isWorktree) {
        r = await fetch('/api/worktree/reveal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: summary?.root || cwd, path: summary?.worktreePath || cwd }),
        });
      } else {
        r = await fetch('/api/reveal-path', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: cwd || summary?.root }),
        });
      }
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        setError(d.error || `打开文件夹失败 (HTTP ${r.status})`);
      }
    } catch (err) {
      setError(err?.message || '打开文件夹失败');
    } finally {
      setRevealing(false);
    }
  };

  const handleCopyCmd = async (cmd, idx) => {
    try {
      await copyText(cmd);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx((cur) => (cur === idx ? -1 : cur)), 1500);
    } catch {}
  };

  const toggleDirtyFile = (file) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(file)) next.delete(file);
      else next.add(file);
      return next;
    });
  };

  const submitCommit = async () => {
    if (isRestricted || submittingCommit || !summary?.worktreePath) return;
    const capturedCwd = cwd;
    const capturedEpoch = sessionEpochRef.current;
    const files = Array.from(selectedFiles);
    const message = commitMsg.trim();
    if (files.length === 0) {
      setError('请至少勾选一个未提交文件。');
      return;
    }
    if (!message) {
      setError('请填写提交说明。');
      return;
    }
    const confirmed = await confirmDialog(
      `确认将已勾选的 ${files.length} 个文件提交到当前分支 ${summary.branch || '（游离提交）'}？\n\n提交说明：${message}`,
      { confirmText: '确认提交', cancelText: '取消' },
    );
    if (!confirmed || sessionEpochRef.current !== capturedEpoch) return;

    setSubmittingCommit(true);
    setError('');
    setNotice('');
    try {
      const r = await fetch('/api/worktree/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cwd: summary.root || capturedCwd,
          path: summary.worktreePath,
          files,
          message,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (sessionEpochRef.current !== capturedEpoch) return;
      if (!r.ok) {
        setError(d.error || `本地提交失败 (HTTP ${r.status})`);
        return;
      }
      setCommitMsg('');
      setCommitOpen(false);
      setNotice(`已本地提交 ${d.committed ?? files.length} 个文件（${String(d.sha || '').slice(0, 7)}）。`);
      await fetchSummary();
    } catch (err) {
      if (sessionEpochRef.current !== capturedEpoch) return;
      setError(err?.message || '本地提交失败');
    } finally {
      if (sessionEpochRef.current === capturedEpoch) setSubmittingCommit(false);
    }
  };

  const handleLocalMerge = async () => {
    if (isRestricted || merging || !summary?.root || !summary?.worktreePath || !mg?.canAutoMerge) return;
    const capturedEpoch = sessionEpochRef.current;
    const dirtyWarn = dirtyCount > 0
      ? `\n\n注意：当前隔离工作树仍有 ${dirtyCount} 个未提交改动，本地合并仅包含已提交改动，不包含这些未提交文件。`
      : '';
    const confirmed = await confirmDialog(
      `确认将本地分支 ${summary.branch} 合并到主分支 ${summary.mainBranch}？\n\n仅执行纯本地合并（绝不自动 git push）；若发生冲突将自动回滚并列出冲突文件。${dirtyWarn}`,
      { confirmText: '确认本地合并', cancelText: '取消' },
    );
    if (!confirmed || sessionEpochRef.current !== capturedEpoch) return;

    setMerging(true);
    setError('');
    setNotice('');
    try {
      const r = await fetch('/api/worktree/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: summary.root, path: summary.worktreePath }),
      });
      const d = await r.json().catch(() => ({}));
      if (sessionEpochRef.current !== capturedEpoch) return;
      if (!r.ok || !d.ok) {
        const conflictInfo = Array.isArray(d.conflicts) && d.conflicts.length > 0
          ? `冲突文件：${d.conflicts.join('、')}`
          : '';
        setError([d.error || `合并失败 (HTTP ${r.status})`, conflictInfo].filter(Boolean).join('；'));
        return;
      }
      setNotice(`已合并 ${d.mergedCommits ?? 0} 个提交至 ${d.targetBranch}${d.warning ? `（${d.warning}）` : ''}。`);
      await fetchSummary();
    } catch (err) {
      if (sessionEpochRef.current !== capturedEpoch) return;
      setError(err?.message || '本地合并失败');
    } finally {
      if (sessionEpochRef.current === capturedEpoch) setMerging(false);
    }
  };

  const handleSafeCleanup = async () => {
    if (isRestricted || cleaning || isBusy || !summary) return;
    const capturedCwd = cwd;
    const capturedEpoch = sessionEpochRef.current;
    const dirtyNote = dirtyCount > 0
      ? `\n\n警告：该隔离工作树仍有 ${dirtyCount} 个未提交文件，清理将强制丢弃这些未提交改动且不可恢复！`
      : '\n\n当前工作树无未提交改动。';
    const res = await confirmDialog(
      `确认安全清理该隔离工作树目录？\n${summary.worktreePath || capturedCwd}${dirtyNote}\n\n默认保留本地分支 ${summary.branch || '（无）'}，绝不删除远端分支或执行 git push。`,
      {
        danger: true,
        confirmText: '确认清理',
        cancelText: '取消',
        checkbox: summary.branch && summary.branch !== summary.mainBranch
          ? { label: `同时删除本地分支 ${summary.branch}（默认保留）` }
          : null,
      },
    );
    const confirmed = typeof res === 'object' && res !== null ? res.confirmed : Boolean(res);
    const deleteBranch = typeof res === 'object' && res !== null ? Boolean(res.checked) : false;
    if (!confirmed || sessionEpochRef.current !== capturedEpoch) return;

    setCleaning(true);
    setError('');
    setNotice('');
    try {
      const r = await fetch('/api/worktree', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cwd: summary.root || capturedCwd,
          path: summary.worktreePath || capturedCwd,
          force: dirtyCount > 0,
          deleteBranch,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (sessionEpochRef.current !== capturedEpoch) return;
      if (!r.ok) {
        if (d.code === 'WORKTREE_PATH_BUSY') {
          setError(d.error || '工作树目录正被外部程序（如终端、编辑器或文件管理器）占用，请关闭占用窗口后重试。');
        } else {
          setError(d.error || `清理失败 (HTTP ${r.status})`);
        }
        return;
      }
      // 清理成功后按偏好自动归档对应会话，并失效该会话的纯内存历史缓存与滚位记忆
      if (sessionId) {
        useStore.getState().invalidateSessionHistoryCache?.(sessionId, projectHash || null);
      }
      if (getWorktreeAutoArchive() && sessionId && projectHash) {
        try {
          await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/archive`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectHash, archived: true }),
          });
        } catch {}
      }
      setOpen(false);
      onCleaned?.({
        root: summary.root,
        worktreePath: summary.worktreePath || capturedCwd,
        branch: d.branch,
        branchDeleted: d.branchDeleted,
      });
    } catch (err) {
      if (sessionEpochRef.current !== capturedEpoch) return;
      setError(err?.message || '清理隔离工作树失败');
    } finally {
      if (sessionEpochRef.current === capturedEpoch) setCleaning(false);
    }
  };

  return (
    <>
      <button
        ref={capsuleRef}
        type="button"
        data-cgui="session-branch-pill"
        data-testid={isWorktree ? 'session-worktree-pill' : 'session-git-branch-pill'}
        aria-haspopup="dialog"
        aria-controls={popoverId}
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) fetchSummary();
        }}
        title={isWorktree ? `独立分支：${displayBranch}` : `当前 Git 分支：${displayBranch}`}
        aria-label={isWorktree ? `独立分支：${displayBranch}${dirtyCount > 0 ? `，${dirtyCount} 个未提交改动` : ''}` : `当前 Git 分支：${displayBranch}`}
        className={`inline-flex items-center gap-1 h-7 rounded-control border text-[length:var(--fs-meta)] font-mono transition-colors shrink-0 min-w-0 ${
          compact ? 'px-1.5' : 'px-2 max-w-[140px]'
        } ${
          isWorktree
            ? 'border-accent/45 bg-accent/10 text-accent hover:bg-accent/15'
            : 'border-canvas-deep bg-canvas-warm/70 hover:bg-canvas-warm text-ink-soft hover:text-ink'
        }`}
      >
        <GitBranch size={14} className={isWorktree ? 'text-accent shrink-0' : 'text-ink-muted shrink-0'} />
        {!compact && <span className="truncate min-w-0 flex-1">{displayBranch}</span>}
        {isWorktree && dirtyCount > 0 && (
          <span className="text-[length:var(--fs-meta)] text-[var(--cg-warn-ink)] shrink-0 tabular-nums" title={`${dirtyCount} 个未提交改动`}>
            *{dirtyCount}
          </span>
        )}
      </button>

      <AnchoredPopover
        anchorRef={capsuleRef}
        open={open}
        onRequestClose={(reason) => closePopover(reason === 'escape')}
        drop="down"
        align="right"
        gap={6}
        ignoreOutsideSelector="[data-cgui-confirm='1']"
        className="w-[340px] max-w-[calc(var(--app-w,100%)-1.5rem)] max-h-[calc(var(--app-h,100%)*0.75)] overflow-y-auto overflow-x-hidden"
      >
        <div
          id={popoverId}
          role="dialog"
          aria-label={isWorktree ? '独立分支状态与收尾' : '当前 Git 分支状态'}
          className="p-3 space-y-2.5 text-[length:var(--fs-meta)] font-body min-w-0 max-w-full overflow-x-hidden"
        >
          {/* 标题栏 */}
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <GitBranch size={14} className="text-accent shrink-0" />
              <span className="text-[length:var(--fs-ui)] font-medium text-ink truncate">
                {isWorktree ? '独立分支状态与收尾' : '当前 Git 分支'}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={fetchSummary}
                disabled={loading}
                aria-label="刷新分支状态"
                className="p-1 rounded hover:bg-canvas-warm text-ink-muted hover:text-ink transition-colors"
              >
                <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
              </button>
              <button
                type="button"
                onClick={() => closePopover(true)}
                aria-label="关闭弹层"
                className="p-1 rounded hover:bg-canvas-warm text-ink-muted hover:text-ink transition-colors"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          {/* 实时状态与错误播报区 */}
          <div aria-live="polite" className="space-y-1 min-w-0">
            {error && (
              <div role="alert" className="rounded border cg-tone-err px-2 py-1.5 text-[length:var(--fs-meta)] break-words">
                {humanizeWorktreeText(error)}
              </div>
            )}
            {notice && (
              <div className="rounded border cg-tone-ok px-2 py-1.5 text-[length:var(--fs-meta)] break-words">
                {humanizeWorktreeText(notice)}
              </div>
            )}
          </div>

          {!isWorktree ? (
            <div className="space-y-2.5 min-w-0">
              <div className="rounded border border-canvas-deep bg-canvas-warm/40 p-2 space-y-1 text-[length:var(--fs-meta)] min-w-0">
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-ink-faint shrink-0">当前分支</span>
                  <span className="font-mono text-ink truncate min-w-0" title={summary.branch}>
                    {summary.branch}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-ink-faint shrink-0">目录</span>
                  <span className="font-mono text-ink-soft truncate min-w-0" title={isRestricted ? (dirShortName || '当前目录') : (summary.root || cwd)}>
                    {dirShortName || (isRestricted ? '当前目录' : (summary.root || cwd))}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="wt-popover-open-changes"
                  onClick={handleOpenChanges}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-control border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink text-[length:var(--fs-meta)] font-medium transition-colors"
                >
                  <FileDiff size={14} className="shrink-0 text-accent" />
                  <span>查看改动</span>
                </button>
                {!isRestricted && (
                  <button
                    type="button"
                    data-testid="wt-popover-reveal-dir"
                    onClick={handleRevealDir}
                    disabled={revealing}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-control border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink text-[length:var(--fs-meta)] font-medium transition-colors disabled:opacity-45"
                  >
                    <FolderOpen size={14} className="shrink-0 text-ink-muted" />
                    <span>打开文件夹</span>
                  </button>
                )}
              </div>
            </div>
          ) : summary && summary.trusted === false ? (
            <div className="rounded border cg-tone-warn p-2 text-[length:var(--fs-meta)] break-words">
              该隔离工作树或所属主仓尚未通过工作区信任校验，暂不可读取仓库详细状态或执行提交、合并与清理。
            </div>
          ) : summary ? (
            <>
              {/* 分支与对比概览 */}
              <div className="rounded border border-canvas-deep bg-canvas-warm/40 p-2 space-y-1 text-[length:var(--fs-meta)] min-w-0">
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-ink-faint shrink-0">当前分支</span>
                  <span className="font-mono text-ink truncate min-w-0" title={summary.branch || '游离提交（未挂分支）'}>
                    {summary.branch || '游离提交（未挂分支）'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-ink-faint shrink-0">主分支</span>
                  <span className="font-mono text-ink truncate min-w-0">
                    {summary.mainBranch || '游离提交（未挂分支）'}
                    {summary.mainDirtyCount > 0 ? `（主仓 ${summary.mainDirtyCount} 未提交）` : '（干净）'}
                  </span>
                </div>
                <div className="flex items-center gap-2 flex-wrap pt-0.5 text-[length:var(--fs-meta)] font-mono">
                  <span className="px-1.5 py-0.5 rounded bg-canvas border border-canvas-deep text-ink">
                    领先 {aheadCount === null || aheadCount === undefined ? '—' : aheadCount}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-canvas border border-canvas-deep text-ink">
                    落后 {behindCount === null || behindCount === undefined ? '—' : behindCount}
                  </span>
                  <span className={`px-1.5 py-0.5 rounded border ${dirtyCount > 0 ? 'cg-tone-warn' : 'bg-canvas border-canvas-deep text-ink-muted'}`}>
                    未提交 {dirtyCount}
                  </span>
                  {summary.prunable && (
                    <span className="px-1.5 py-0.5 rounded border cg-tone-err">目录已移除</span>
                  )}
                </div>
              </div>

              {/* 双直达快捷按钮 */}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="wt-popover-open-changes"
                  onClick={handleOpenChanges}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-control border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink text-[length:var(--fs-meta)] font-medium transition-colors"
                >
                  <FileDiff size={14} className="shrink-0 text-accent" />
                  <span>查看改动</span>
                </button>
                {!isRestricted && !summary.prunable && (
                  <button
                    type="button"
                    data-testid="wt-popover-reveal-dir"
                    onClick={handleRevealDir}
                    disabled={revealing}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-control border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink text-[length:var(--fs-meta)] font-medium transition-colors disabled:opacity-45"
                  >
                    <FolderOpen size={14} className="shrink-0 text-ink-muted" />
                    <span>打开文件夹</span>
                  </button>
                )}
              </div>

              {isRestricted && (
                <div className="rounded border cg-tone-warn px-2 py-1.5 text-[length:var(--fs-meta)]">
                  公网受限模式仅支持只读查看，本地提交、合并、清理与打开文件夹已禁用。
                </div>
              )}

              {/* 未提交改动快速勾选提交 */}
              {!isRestricted && !summary.prunable && dirtyCount > 0 && (
                <div className="rounded border border-canvas-deep bg-canvas p-2 space-y-2 min-w-0">
                  <button
                    type="button"
                    aria-expanded={commitOpen}
                    onClick={() => setCommitOpen((v) => !v)}
                    className="w-full flex items-center justify-between text-[length:var(--fs-meta)] font-medium text-ink"
                  >
                    <span className="inline-flex items-center gap-1 min-w-0 truncate">
                      {commitOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      未提交改动（{dirtyCount} 项）
                    </span>
                    <span className="text-[length:var(--fs-meta)] text-accent shrink-0">{commitOpen ? '收起' : '勾选提交'}</span>
                  </button>
                  {commitOpen && (
                    <div className="space-y-2 min-w-0">
                      <div className="max-h-28 overflow-y-auto space-y-1 pr-0.5">
                        {(summary.dirtyFiles || []).map((f) => (
                          <label key={f.file} className="flex items-center gap-1.5 text-[length:var(--fs-meta)] font-mono cursor-pointer min-w-0">
                            <input
                              type="checkbox"
                              checked={selectedFiles.has(f.file)}
                              onChange={() => toggleDirtyFile(f.file)}
                              className="shrink-0"
                            />
                            <span className="text-[length:var(--fs-meta)] text-ink-faint shrink-0 w-5">{f.status}</span>
                            <span className="truncate min-w-0 text-ink" title={f.file}>{f.file}</span>
                          </label>
                        ))}
                      </div>
                      <input
                        type="text"
                        data-testid="wt-session-commit-input"
                        value={commitMsg}
                        onChange={(e) => setCommitMsg(e.target.value)}
                        onKeyDown={(e) => {
                          if (isImeReactKeydown(e)) return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            submitCommit();
                          }
                        }}
                        placeholder="填写本地提交说明（Enter 提交）"
                        aria-label="本地提交说明"
                        className="w-full rounded border border-canvas-deep bg-canvas-warm/50 px-2 py-1 text-[length:var(--fs-meta)] text-ink font-body focus:outline-none focus:border-accent"
                      />
                      <button
                        type="button"
                        onClick={submitCommit}
                        disabled={submittingCommit || selectedFiles.size === 0 || !commitMsg.trim()}
                        className="w-full px-2.5 py-1 rounded-control btn-accent text-[length:var(--fs-meta)] font-medium disabled:opacity-45"
                      >
                        {submittingCommit ? '提交中…' : `本地提交已选（${selectedFiles.size}）`}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* 本地合并指引 */}
              {mg && (
                <div className="rounded border border-canvas-deep bg-canvas p-2 space-y-1.5 min-w-0">
                  <div className="flex items-center gap-1 text-[length:var(--fs-meta)] font-medium text-ink">
                    <GitMerge size={14} className="text-accent shrink-0" />
                    <span>合并指引（纯本地，不自动推送）</span>
                  </div>
                  {mg.warnings?.length > 0 && (
                    <div className="rounded border cg-tone-warn px-2 py-1 text-[length:var(--fs-meta)] flex items-start gap-1 break-words">
                      <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                      <span>
                        {mg.warnings.includes('WORKTREE_DIRTY') ? '存在未提交改动（本地合并仅包含已提交改动）。' : ''}
                        {mg.warnings.includes('WORKTREE_BEHIND_MAIN') ? '当前分支落后主分支，合并时请注意冲突。' : ''}
                      </span>
                    </div>
                  )}
                  <ul className="space-y-1 text-[length:var(--fs-meta)] text-ink-muted list-disc pl-4 break-words">
                    {(mg.steps || []).map((step, i) => (
                      <li key={i} className="break-words">{humanizeWorktreeText(step)}</li>
                    ))}
                  </ul>
                  {Array.isArray(mg.commands) && mg.commands.length > 0 && (
                    <div className="space-y-1 min-w-0">
                      {mg.commands.map((cmd, idx) => (
                        <div key={idx} className="flex items-start gap-1.5 rounded border border-canvas-deep bg-canvas-warm/50 p-1.5 min-w-0">
                          <code className="flex-1 min-w-0 font-mono text-[length:var(--fs-meta)] text-ink break-all whitespace-pre-wrap">
                            {cmd}
                          </code>
                          <button
                            type="button"
                            onClick={() => handleCopyCmd(cmd, idx)}
                            aria-label="复制合并命令"
                            className="p-1 rounded hover:bg-canvas text-ink-muted hover:text-ink shrink-0"
                          >
                            {copiedIdx === idx ? <Check size={14} className="text-success" /> : <Copy size={14} />}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {!isRestricted && mg.canAutoMerge && (
                    <button
                      type="button"
                      onClick={handleLocalMerge}
                      disabled={merging || isBusy}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-control btn-accent text-[length:var(--fs-meta)] font-medium disabled:opacity-45"
                    >
                      <CheckCircle2 size={14} />
                      <span>{merging ? '合并中…' : `本地合并到主分支 (${summary.mainBranch})`}</span>
                    </button>
                  )}
                </div>
              )}

              {/* 安全清理 */}
              {!isRestricted && (
                <div className="pt-0.5 space-y-1 min-w-0">
                  <button
                    type="button"
                    onClick={handleSafeCleanup}
                    disabled={cleaning || isBusy}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-control border border-[var(--cg-err-border)] bg-[var(--cg-err-bg)] text-[var(--cg-err-ink)] hover:opacity-90 text-[length:var(--fs-meta)] font-medium transition-opacity disabled:opacity-45"
                  >
                    <Trash2 size={14} />
                    <span>{cleaning ? '清理中…' : '安全清理该隔离工作树'}</span>
                  </button>
                  {isBusy && (
                    <div className="text-[length:var(--fs-meta)] text-ink-faint text-center">
                      当前会话仍在运行中，请先停止会话后再清理工作树。
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="text-[length:var(--fs-meta)] text-ink-faint py-3 text-center">
              {loading ? '正在读取独立分支状态…' : '暂无状态信息'}
            </div>
          )}
        </div>
      </AnchoredPopover>
    </>
  );
}
