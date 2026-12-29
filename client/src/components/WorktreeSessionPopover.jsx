import React, { useState, useEffect, useCallback, useRef, useId } from 'react';
import {
  GitBranch, GitMerge, Trash2, RefreshCw, Copy, Check,
  AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, X,
} from './Icon.jsx';
import { AnchoredPopover } from './SessionSelectors.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { copyText } from '../utils/clipboard.js';
import { isImeReactKeydown } from '../utils/imeGuard.js';

export default function WorktreeSessionPopover({
  cwd = '',
  branchHint = null,
  isStreaming = false,
  onCleaned = null,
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

  const capsuleRef = useRef(null);
  const sessionEpochRef = useRef(0);
  const reqSeqRef = useRef(0);
  const abortRef = useRef(null);
  const rawId = useId();
  const popoverId = `wt-session-popover-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const fetchSummary = useCallback(async () => {
    abortRef.current?.abort();
    const seq = ++reqSeqRef.current;
    if (!cwd) {
      abortRef.current = null;
      setSummary(null);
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
        setError(d.error || `读取 Worktree 状态失败 (HTTP ${r.status})`);
        return;
      }
      setSummary(d);
      if (Array.isArray(d?.dirtyFiles)) {
        setSelectedFiles(new Set(d.dirtyFiles.map((f) => f.file)));
      }
    } catch (err) {
      if (err?.name === 'AbortError' || seq !== reqSeqRef.current || ac.signal.aborted) return;
      setError(err?.message || '读取 Worktree 状态失败');
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    sessionEpochRef.current += 1;
    setOpen(false);
    setSummary(null);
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

  if (!summary?.isWorktree) return null;

  const displayBranch = summary?.branch || branchHint || (summary?.prunable ? '已删 Worktree' : 'detached HEAD');
  const dirtyCount = summary?.dirtyFileCount ?? 0;
  const aheadCount = summary?.aheadCount;
  const behindCount = summary?.behindCount;
  const mg = summary?.mergeGuidance || null;
  const isBusy = Boolean(summary?.hasActiveProcess || isStreaming);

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
    if (submittingCommit || !summary?.worktreePath) return;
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
      `确认将已勾选的 ${files.length} 个文件提交到当前分支 ${summary.branch || '(detached)'}？\n\n提交说明：${message}`,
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
    if (merging || !summary?.root || !summary?.worktreePath || !mg?.canAutoMerge) return;
    const capturedEpoch = sessionEpochRef.current;
    const dirtyWarn = dirtyCount > 0
      ? `\n\n注意：当前 Worktree 仍有 ${dirtyCount} 个未提交改动，本地合并仅包含已提交改动，不包含这些未提交文件。`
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
    if (cleaning || isBusy || !summary) return;
    const capturedCwd = cwd;
    const capturedEpoch = sessionEpochRef.current;
    const dirtyNote = dirtyCount > 0
      ? `\n\n警告：该 Worktree 仍有 ${dirtyCount} 个未提交文件，清理将强制丢弃这些未提交改动且不可恢复！`
      : '\n\n当前工作树无未提交改动。';
    const res = await confirmDialog(
      `确认安全清理该 Worktree 目录？\n${summary.worktreePath || capturedCwd}${dirtyNote}\n\n默认保留本地分支 ${summary.branch || '（无）'}，绝不删除远端分支或执行 git push。`,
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
      setOpen(false);
      onCleaned?.({
        root: summary.root,
        worktreePath: summary.worktreePath || capturedCwd,
        branch: d.branch,
        branchDeleted: d.branchDeleted,
      });
    } catch (err) {
      if (sessionEpochRef.current !== capturedEpoch) return;
      setError(err?.message || '清理 Worktree 失败');
    } finally {
      if (sessionEpochRef.current === capturedEpoch) setCleaning(false);
    }
  };

  return (
    <>
      <button
        ref={capsuleRef}
        type="button"
        data-testid="session-worktree-pill"
        aria-haspopup="dialog"
        aria-controls={popoverId}
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) fetchSummary();
        }}
        title={`独立 Worktree：${displayBranch}`}
        className="inline-flex items-center gap-1 h-7 px-2 rounded-control border border-canvas-deep bg-canvas-warm/80 hover:bg-canvas-warm text-[0.75rem] font-mono text-ink-soft hover:text-ink transition-colors shrink-0 max-w-[120px] min-w-0"
      >
        <GitBranch size={11} className="text-accent shrink-0" />
        <span className="truncate min-w-0 flex-1">{displayBranch}</span>
        {dirtyCount > 0 && (
          <span className="text-[0.75rem] text-[var(--cg-warn-ink)] shrink-0 tabular-nums" title={`${dirtyCount} 个未提交改动`}>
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
        className="w-[340px] max-w-[calc(var(--app-w,100vw)-1.5rem)] max-h-[75vh] overflow-y-auto overflow-x-hidden"
      >
        <div
          id={popoverId}
          role="dialog"
          aria-label="Worktree 会话状态与收尾操作"
          className="p-3 space-y-2.5 text-[12px] font-body min-w-0 max-w-full overflow-x-hidden"
        >
          {/* 标题栏 */}
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <GitBranch size={13} className="text-accent shrink-0" />
              <span className="font-medium text-ink truncate">Worktree 状态与收尾</span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={fetchSummary}
                disabled={loading}
                aria-label="刷新 Worktree 状态"
                className="p-1 rounded hover:bg-canvas-warm text-ink-muted hover:text-ink transition-colors"
              >
                <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
              </button>
              <button
                type="button"
                onClick={() => closePopover(true)}
                aria-label="关闭弹层"
                className="p-1 rounded hover:bg-canvas-warm text-ink-muted hover:text-ink transition-colors"
              >
                <X size={12} />
              </button>
            </div>
          </div>

          {/* 实时状态与错误播报区 */}
          <div aria-live="polite" className="space-y-1 min-w-0">
            {error && (
              <div role="alert" className="rounded border cg-tone-err px-2 py-1.5 text-[0.75rem] break-words">
                {error}
              </div>
            )}
            {notice && (
              <div className="rounded border cg-tone-ok px-2 py-1.5 text-[0.75rem] break-words">
                {notice}
              </div>
            )}
          </div>

          {summary && summary.trusted === false ? (
            <div className="rounded border cg-tone-warn p-2 text-[0.75rem] break-words">
              该 Worktree 或所属主仓尚未通过工作区信任校验，暂不可读取仓库详细状态或执行提交/合并/清理。
            </div>
          ) : summary ? (
            <>
              {/* 分支与对比概览 */}
              <div className="rounded border border-canvas-deep bg-canvas-warm/40 p-2 space-y-1 text-[0.75rem] min-w-0">
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-ink-faint shrink-0">当前分支</span>
                  <span className="font-mono text-ink truncate min-w-0" title={summary.branch || 'detached HEAD'}>
                    {summary.branch || '(detached HEAD)'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-ink-faint shrink-0">主分支</span>
                  <span className="font-mono text-ink truncate min-w-0">
                    {summary.mainBranch || '(detached)'}
                    {summary.mainDirtyCount > 0 ? `（主仓 ${summary.mainDirtyCount} 未提交）` : '（干净）'}
                  </span>
                </div>
                <div className="flex items-center gap-2 flex-wrap pt-0.5 text-[0.75rem] font-mono">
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
                    <span className="px-1.5 py-0.5 rounded border cg-tone-err">目录已删 (prunable)</span>
                  )}
                </div>
              </div>

              {/* 未提交改动快速勾选提交 */}
              {!summary.prunable && dirtyCount > 0 && (
                <div className="rounded border border-canvas-deep bg-canvas p-2 space-y-2 min-w-0">
                  <button
                    type="button"
                    aria-expanded={commitOpen}
                    onClick={() => setCommitOpen((v) => !v)}
                    className="w-full flex items-center justify-between text-[0.75rem] font-medium text-ink"
                  >
                    <span className="inline-flex items-center gap-1 min-w-0 truncate">
                      {commitOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      未提交改动（{dirtyCount} 项）
                    </span>
                    <span className="text-[0.75rem] text-accent shrink-0">{commitOpen ? '收起' : '勾选提交'}</span>
                  </button>
                  {commitOpen && (
                    <div className="space-y-2 min-w-0">
                      <div className="max-h-28 overflow-y-auto space-y-1 pr-0.5">
                        {(summary.dirtyFiles || []).map((f) => (
                          <label key={f.file} className="flex items-center gap-1.5 text-[0.75rem] font-mono cursor-pointer min-w-0">
                            <input
                              type="checkbox"
                              checked={selectedFiles.has(f.file)}
                              onChange={() => toggleDirtyFile(f.file)}
                              className="shrink-0"
                            />
                            <span className="text-[0.75rem] text-ink-faint shrink-0 w-5">{f.status}</span>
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
                        className="w-full rounded border border-canvas-deep bg-canvas-warm/50 px-2 py-1 text-[0.75rem] text-ink font-body focus:outline-none focus:border-accent"
                      />
                      <button
                        type="button"
                        onClick={submitCommit}
                        disabled={submittingCommit || selectedFiles.size === 0 || !commitMsg.trim()}
                        className="w-full px-2.5 py-1 rounded-control btn-accent text-[0.75rem] font-medium disabled:opacity-45"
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
                  <div className="flex items-center gap-1 text-[0.75rem] font-medium text-ink">
                    <GitMerge size={12} className="text-accent shrink-0" />
                    <span>合并指引（纯本地，不自动推送）</span>
                  </div>
                  {mg.warnings?.length > 0 && (
                    <div className="rounded border cg-tone-warn px-2 py-1 text-[0.75rem] flex items-start gap-1 break-words">
                      <AlertTriangle size={11} className="shrink-0 mt-0.5" />
                      <span>
                        {mg.warnings.includes('WORKTREE_DIRTY') ? '存在未提交改动（本地合并仅包含已提交改动）。' : ''}
                        {mg.warnings.includes('WORKTREE_BEHIND_MAIN') ? '当前分支落后主分支，合并时请注意冲突。' : ''}
                      </span>
                    </div>
                  )}
                  <ul className="space-y-1 text-[0.75rem] text-ink-muted list-disc pl-4 break-words">
                    {(mg.steps || []).map((step, i) => (
                      <li key={i} className="break-words">{step}</li>
                    ))}
                  </ul>
                  {Array.isArray(mg.commands) && mg.commands.length > 0 && (
                    <div className="space-y-1 min-w-0">
                      {mg.commands.map((cmd, idx) => (
                        <div key={idx} className="flex items-start gap-1.5 rounded border border-canvas-deep bg-canvas-warm/50 p-1.5 min-w-0">
                          <code className="flex-1 min-w-0 font-mono text-[0.75rem] text-ink break-all whitespace-pre-wrap">
                            {cmd}
                          </code>
                          <button
                            type="button"
                            onClick={() => handleCopyCmd(cmd, idx)}
                            aria-label="复制合并命令"
                            className="p-1 rounded hover:bg-canvas text-ink-muted hover:text-ink shrink-0"
                          >
                            {copiedIdx === idx ? <Check size={11} className="text-success" /> : <Copy size={11} />}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {mg.canAutoMerge && (
                    <button
                      type="button"
                      onClick={handleLocalMerge}
                      disabled={merging || isBusy}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-control btn-accent text-[0.75rem] font-medium disabled:opacity-45"
                    >
                      <CheckCircle2 size={12} />
                      <span>{merging ? '合并中…' : `本地合并到主分支 (${summary.mainBranch})`}</span>
                    </button>
                  )}
                </div>
              )}

              {/* 安全清理 */}
              <div className="pt-0.5 space-y-1 min-w-0">
                <button
                  type="button"
                  onClick={handleSafeCleanup}
                  disabled={cleaning || isBusy}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-control border border-[var(--cg-err-border)] bg-[var(--cg-err-bg)] text-[var(--cg-err-ink)] hover:opacity-90 text-[0.75rem] font-medium transition-opacity disabled:opacity-45"
                >
                  <Trash2 size={12} />
                  <span>{cleaning ? '清理中…' : '安全清理该 Worktree'}</span>
                </button>
                {isBusy && (
                  <div className="text-[0.75rem] text-ink-faint text-center">
                    当前会话仍在运行中，请先停止会话后再清理工作树。
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="text-[0.75rem] text-ink-faint py-3 text-center">
              {loading ? '正在读取 Worktree 状态…' : '暂无状态信息'}
            </div>
          )}
        </div>
      </AnchoredPopover>
    </>
  );
}
