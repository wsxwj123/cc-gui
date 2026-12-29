// r332: 第三方技能安装前强制静态安全体检报告弹窗。
// - 无障碍焦点陷阱（Tab/Shift+Tab）、关闭还焦、中高/极高危默认聚焦「取消」、aria-live 状态播报
// - 结构破坏类 hardBlocked: true 恒定禁勾选不可绕过；内容类 critical 须勾选二次知情框解锁
// - 支持多技能子集勾选、冲突「覆盖现有 / 另存为新 ID」、IME Esc/Enter 守卫、取消与卸载自动清理暂存
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight,
  Loader2, ShieldAlert, ShieldCheck, ShieldOff, X,
} from './Icon.jsx';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';

const FOCUSABLE_SEL = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const RISK_META = {
  safe: { label: '安全（0 风险）', short: '安全', tone: 'cg-tone-ok', Icon: ShieldCheck },
  low: { label: '低风险', short: '低风险', tone: 'cg-tone-info', Icon: CheckCircle2 },
  medium: { label: '中风险', short: '中风险', tone: 'cg-tone-warn', Icon: AlertTriangle },
  high: { label: '高危风险', short: '高危', tone: 'cg-tone-err', Icon: ShieldAlert },
  critical: { label: '极高危风险', short: '极高危', tone: 'cg-tone-err', Icon: ShieldOff },
};

const CATEGORY_LABELS = {
  dangerous_command: '危险系统命令',
  exfiltration_network: '数据外带与隐蔽网络',
  credential_access: '敏感凭据访问',
  prompt_injection: '提示词注入与隐写',
  package_structure: '包体结构安全',
};

const RISK_RANK = { safe: 0, low: 1, medium: 2, high: 3, critical: 4 };

export function SkillSecurityAuditModal({
  stageData,
  defaultOverwrite = false,
  onCommitted,
  onCancel,
}) {
  const titleId = useId();
  const criticalHintId = useId();
  const dialogRef = useRef(null);
  const cancelBtnRef = useRef(null);
  const confirmBtnRef = useRef(null);
  const composingRef = useRef(false);
  const renameComposingRef = useRef(false);
  const committedRef = useRef(false);
  const cleanedRef = useRef(false);

  const items = useMemo(() => (Array.isArray(stageData?.items) ? stageData.items : []), [stageData]);
  const [selectedSet, setSelectedSet] = useState(() => new Set(
    items.filter((it) => it.canCommit && !it.hardBlocked).map((it) => it.id),
  ));
  // 冲突处理策略：更新场景默认 'overwrite'，其余冲突场景默认 'rename'（另存为新 ID，避免误覆盖）
  const [conflictMode, setConflictMode] = useState(() => {
    const init = {};
    for (const it of items) {
      if (it.conflict) init[it.id] = defaultOverwrite ? 'overwrite' : 'rename';
    }
    return init;
  });
  const [renameValues, setRenameValues] = useState(() => {
    const init = {};
    for (const it of items) {
      if (it.conflict) init[it.id] = `${it.id}-copy`;
    }
    return init;
  });
  const [ackHigh, setAckHigh] = useState(false);
  const [ackCritical, setAckCritical] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitErr, setSubmitErr] = useState('');
  const [expandedItems, setExpandedItems] = useState(() => new Set(items.map((it) => it.id)));

  const selectedItems = useMemo(
    () => items.filter((it) => selectedSet.has(it.id) && it.canCommit && !it.hardBlocked),
    [items, selectedSet],
  );

  const hasAnyHardBlocked = useMemo(() => items.some((it) => it.hardBlocked), [items]);
  const allHardBlocked = useMemo(() => items.length > 0 && items.every((it) => it.hardBlocked || !it.canCommit), [items]);
  const selectedNeedsCriticalAck = useMemo(
    () => selectedItems.some((it) => it.requiresCriticalAck || (!it.hardBlocked && it.report?.overallRisk === 'critical')),
    [selectedItems],
  );
  const selectedNeedsHighAck = useMemo(
    () => !selectedNeedsCriticalAck && selectedItems.some((it) => it.report?.overallRisk === 'high'),
    [selectedItems, selectedNeedsCriticalAck],
  );

  const overallRisk = stageData?.overallRisk || 'safe';
  const isElevatedRisk = (RISK_RANK[overallRisk] || 0) >= RISK_RANK.medium || hasAnyHardBlocked;

  const cleanupStage = useCallback((useKeepalive = false) => {
    if (committedRef.current || cleanedRef.current || !stageData?.stageId) return;
    cleanedRef.current = true;
    fetch(`/api/skills/stage/${encodeURIComponent(stageData.stageId)}`, {
      method: 'DELETE',
      ...(useKeepalive ? { keepalive: true } : {}),
    }).catch(() => {});
  }, [stageData?.stageId]);

  const handleCancel = useCallback(() => {
    if (submitting) return;
    cleanupStage(false);
    onCancel?.();
  }, [submitting, cleanupStage, onCancel]);

  const handleCancelRef = useRef(handleCancel);
  useEffect(() => { handleCancelRef.current = handleCancel; }, [handleCancel]);

  // 卸载时若尚未提交成功，带 keepalive 清理暂存目录
  useEffect(() => () => { cleanupStage(true); }, [cleanupStage]);

  // 焦点初始化与关闭还焦：中高/极高危或硬阻断默认聚焦「取消」，安全/低危聚焦「确认安装」
  useEffect(() => {
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (isElevatedRisk || allHardBlocked) {
      cancelBtnRef.current?.focus();
    } else if (confirmBtnRef.current && !confirmBtnRef.current.disabled) {
      confirmBtnRef.current.focus();
    } else {
      cancelBtnRef.current?.focus();
    }
    return () => {
      if (prevFocused && prevFocused.isConnected) {
        try { prevFocused.focus(); } catch { /* ignore */ }
      }
    };
  }, [isElevatedRisk, allHardBlocked]);

  // 焦点陷阱与 IME Esc 守卫
  useEffect(() => {
    const onCompStart = () => { composingRef.current = true; };
    const onCompEnd = () => { composingRef.current = false; };
    const onEsc = (e) => {
      if (e.key === 'Tab') {
        const root = dialogRef.current;
        if (!root) return;
        const nodes = [...root.querySelectorAll(FOCUSABLE_SEL)].filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (!nodes.length) {
          e.preventDefault();
          root.focus();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (!root.contains(document.activeElement)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      if (e.key !== 'Escape') return;
      if (isImeKeydown(e) || composingRef.current) {
        e.stopPropagation();
        return;
      }
      if (document.querySelector('[data-cgui-confirm="1"]')) return;
      e.preventDefault();
      e.stopPropagation();
      handleCancelRef.current?.();
    };
    // 挂在 window 捕获相位（早于 App.jsx 的 document 捕获面板关闭监听），确保弹窗优先吃掉 Esc 且不越级关闭右侧面板
    window.addEventListener('compositionstart', onCompStart, true);
    window.addEventListener('compositionend', onCompEnd, true);
    window.addEventListener('keydown', onEsc, true);
    return () => {
      window.removeEventListener('compositionstart', onCompStart, true);
      window.removeEventListener('compositionend', onCompEnd, true);
      window.removeEventListener('keydown', onEsc, true);
    };
  }, []);

  const canSubmit = useMemo(() => {
    if (submitting || allHardBlocked || selectedItems.length === 0) return false;
    if (selectedNeedsCriticalAck && !ackCritical) return false;
    if (selectedNeedsHighAck && !ackHigh) return false;
    for (const it of selectedItems) {
      if (it.conflict && conflictMode[it.id] === 'rename') {
        const v = String(renameValues[it.id] || '').trim();
        if (!v) return false;
      }
    }
    return true;
  }, [submitting, allHardBlocked, selectedItems, selectedNeedsCriticalAck, ackCritical, selectedNeedsHighAck, ackHigh, conflictMode, renameValues]);

  const handleCommit = async () => {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setSubmitErr('');
    try {
      const selectedIds = selectedItems.map((it) => it.id);
      const renameMap = {};
      let needOverwrite = false;
      for (const it of selectedItems) {
        if (it.conflict) {
          if (conflictMode[it.id] === 'rename') {
            renameMap[it.id] = String(renameValues[it.id] || '').trim();
          } else {
            needOverwrite = true;
          }
        }
      }
      // 更新模式但暂存项未触发常规冲突标记时仍保留覆盖语义，前提是未被改名
      if (!needOverwrite && defaultOverwrite && Object.keys(renameMap).length === 0) {
        needOverwrite = true;
      }

      const payload = {
        stageId: stageData.stageId,
        confirmToken: stageData.confirmToken,
        selectedIds,
        overwrite: needOverwrite,
        ...(Object.keys(renameMap).length ? { renameMap } : {}),
        acknowledgedHighRisk: Boolean(ackHigh || ackCritical),
        acknowledgeCritical: Boolean(ackCritical),
      };

      const res = await fetch('/api/skills/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSubmitErr(data.error || `提交安装失败 (${res.status})`);
        setSubmitting(false);
        return;
      }
      committedRef.current = true;
      setSubmitting(false);
      onCommitted?.(data);
    } catch (err) {
      setSubmitErr(err?.message || '网络错误，请稍后重试');
      setSubmitting(false);
    }
  };

  const toggleItem = (id) => {
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleExpand = (id) => {
    setExpandedItems((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const topMeta = RISK_META[overallRisk] || RISK_META.safe;
  const TopIcon = topMeta.Icon;

  return createPortal(
    <div
      data-cgui-submodal="1"
      className="fixed inset-0 z-[9500] flex items-center justify-center bg-black/40 px-4 py-6 animate-fade-in"
      onClick={handleCancel}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="skill-security-audit-modal"
        className="w-[min(680px,calc(var(--app-w,100vw)-2rem))] max-h-[calc(var(--app-h,100dvh)*0.86)] flex flex-col rounded-panel bg-canvas border border-canvas-deep shadow-popover animate-glass-rise overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
      >
        {/* 头部总览 */}
        <div className="shrink-0 flex items-start gap-3 px-4 py-3 border-b border-canvas-deep bg-canvas-warm">
          <div className={`shrink-0 p-2 rounded-lg border ${topMeta.tone}`}>
            <TopIcon size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <h3 id={titleId} className="text-[14px] font-medium text-ink font-body">
              安装前安全体检报告
            </h3>
            <div className="flex flex-wrap items-center gap-2 mt-1 text-[12px] font-body">
              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${topMeta.tone}`}>
                {topMeta.label}
              </span>
              <span className="text-ink-muted">
                共检测 {items.length} 个技能{stageData?.sourceType ? ` · 来源 ${stageData.sourceType}` : ''}
              </span>
              {allHardBlocked && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border cg-tone-err font-medium">
                  结构硬阻断 · 禁止安装
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            disabled={submitting}
            aria-label="关闭体检弹窗"
            className="shrink-0 p-1.5 rounded-md text-ink-muted hover:text-ink hover:bg-canvas-deep transition-colors disabled:opacity-40"
          >
            <X size={16} />
          </button>
        </div>

        {/* 主体技能列表与告警详情 */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3">
          {stageData?.fakeIpDetected && (
            <div className="rounded-lg border cg-tone-warn px-3 py-2 text-[12px] font-body">
              提示：当前域名解析落在代理 Fake-IP 网段（198.18.0.0/15），请核实代理路由可信。
            </div>
          )}

          {allHardBlocked && (
            <div className="rounded-lg border cg-tone-err px-3 py-2.5 text-[13px] font-body flex items-start gap-2">
              <ShieldOff size={16} className="shrink-0 mt-0.5" />
              <div>
                <div className="font-medium">检测到结构破坏类高危项（已硬性阻断，禁止安装）</div>
                <div className="text-[12px] opacity-90 mt-0.5">
                  含原生可执行二进制、符号链接逃逸、路径穿越、NUL 伪装或体积超限的技能包不可绕过安装，请关闭并清理暂存。
                </div>
              </div>
            </div>
          )}

          {items.map((item) => {
            const r = item.report || {};
            const meta = RISK_META[r.overallRisk] || RISK_META.safe;
            const ItemIcon = meta.Icon;
            const isChecked = selectedSet.has(item.id) && !item.hardBlocked && item.canCommit;
            const isOpen = expandedItems.has(item.id);
            const findings = Array.isArray(r.findings) ? r.findings : [];

            return (
              <div
                key={item.id}
                data-testid="skill-audit-item"
                className="rounded-lg border border-canvas-deep bg-canvas-warm overflow-hidden"
              >
                <div className="flex items-start gap-2.5 px-3 py-2.5">
                  {items.length > 1 && (
                    <input
                      type="checkbox"
                      checked={isChecked}
                      disabled={item.hardBlocked || !item.canCommit || submitting}
                      onChange={() => toggleItem(item.id)}
                      aria-label={`选择安装 ${item.name || item.id}`}
                      className="mt-1 shrink-0"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => toggleExpand(item.id)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      {isOpen ? <ChevronDown size={14} className="text-ink-faint shrink-0" /> : <ChevronRight size={14} className="text-ink-faint shrink-0" />}
                      <span className="text-[13px] font-medium text-ink font-body break-all">{item.name || item.id}</span>
                      <span className="text-[12px] text-ink-faint font-mono">({item.id})</span>
                      <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[12px] font-body ${meta.tone}`}>
                        <ItemIcon size={12} />{meta.short}
                      </span>
                      {item.hardBlocked && (
                        <span className="px-1.5 py-0.5 rounded border cg-tone-err text-[12px] font-medium">
                          结构硬阻断
                        </span>
                      )}
                      {item.metaMissing && (
                        <span className="px-1.5 py-0.5 rounded border cg-tone-warn text-[12px]">
                          元数据缺失
                        </span>
                      )}
                    </div>
                    <div className="text-[12px] text-ink-muted font-body mt-1">
                      {r.summary || '已完成静态扫描'} · {r.stats?.totalFiles || 0} 个文件 · {r.totalFindingsCount || 0} 项发现
                    </div>
                  </button>
                </div>

                {/* 同名冲突处理 */}
                {item.conflict && !item.hardBlocked && (
                  <div className="px-3 py-2 border-t border-canvas-deep bg-canvas space-y-2">
                    <div className="text-[12px] font-body text-ink flex items-center gap-1.5">
                      <AlertTriangle size={13} className="text-warning shrink-0" />
                      <span>本机已存在同名技能「{item.conflictWith || item.id}」，请选择处理方式：</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-[12px] font-body">
                      <label className="inline-flex items-center gap-1.5 cursor-pointer text-ink">
                        <input
                          type="radio"
                          name={`conflict-${item.id}`}
                          checked={conflictMode[item.id] !== 'rename'}
                          onChange={() => setConflictMode((p) => ({ ...p, [item.id]: 'overwrite' }))}
                          disabled={submitting}
                        />
                        <span>覆盖现有</span>
                      </label>
                      <label className="inline-flex items-center gap-1.5 cursor-pointer text-ink">
                        <input
                          type="radio"
                          name={`conflict-${item.id}`}
                          checked={conflictMode[item.id] === 'rename'}
                          onChange={() => setConflictMode((p) => ({ ...p, [item.id]: 'rename' }))}
                          disabled={submitting}
                        />
                        <span>另存为新 ID</span>
                      </label>
                    </div>
                    {conflictMode[item.id] === 'rename' && (
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          data-testid="skill-audit-rename-input"
                          value={renameValues[item.id] || ''}
                          onChange={(e) => setRenameValues((p) => ({ ...p, [item.id]: e.target.value }))}
                          onCompositionStart={() => { renameComposingRef.current = true; }}
                          onCompositionEnd={() => { renameComposingRef.current = false; }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              if (isImeReactKeydown(e) || renameComposingRef.current) return;
                              e.preventDefault();
                              handleCommit();
                            }
                          }}
                          placeholder="输入新的技能 ID（仅字母、数字、._-）"
                          disabled={submitting}
                          className="flex-1 min-w-0 bg-canvas-warm border border-canvas-deep rounded-md px-2.5 py-1.5 text-[12px] font-mono text-ink placeholder-ink-ghost focus:outline-none focus:border-accent"
                        />
                      </div>
                    )}
                  </div>
                )}

                {/* 告警详情列表 */}
                {isOpen && findings.length > 0 && (
                  <div className="px-3 py-2.5 border-t border-canvas-deep bg-canvas space-y-2">
                    {findings.map((f) => {
                      const fMeta = RISK_META[f.severity] || RISK_META.low;
                      return (
                        <div key={f.id} className="rounded-md border border-canvas-deep bg-canvas-warm p-2.5 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5 text-[12px] font-body">
                            <span className={`px-1.5 py-0.5 rounded border ${fMeta.tone}`}>{fMeta.short}</span>
                            <span className="font-medium text-ink">{f.title}</span>
                            <span className="text-ink-faint">· {CATEGORY_LABELS[f.category] || f.category}</span>
                            <span className="font-mono text-ink-faint ml-auto">{f.ruleId}</span>
                          </div>
                          <div className="text-[12px] text-ink-muted font-body">{f.description}</div>
                          {(f.file || f.excerpt) && (
                            <div className="text-[12px] font-mono text-ink bg-canvas border border-canvas-deep rounded px-2 py-1 break-all">
                              {f.file ? `${f.file}${f.line ? `:${f.line}` : ''}  ` : ''}{f.excerpt || ''}
                            </div>
                          )}
                          {f.suggestion && (
                            <div className="text-[12px] text-ink-faint font-body">建议：{f.suggestion}</div>
                          )}
                        </div>
                      );
                    })}
                    {r.findingsTruncated && (
                      <div className="text-[12px] text-ink-faint font-body">
                        仅展示按严重度排序的前 {findings.length} 条告警（总计 {r.totalFindingsCount} 条）。
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {Array.isArray(stageData?.failed) && stageData.failed.length > 0 && (
            <div className="rounded-lg border cg-tone-warn px-3 py-2 text-[12px] font-body space-y-1">
              <div className="font-medium">部分技能拉取失败：</div>
              {stageData.failed.map((f, idx) => (
                <div key={`${f.id}-${idx}`} className="font-mono break-all">· {f.id}: {f.error}</div>
              ))}
            </div>
          )}
        </div>

        {/* 底部风控二次知情确认区 + 操作按钮 */}
        <div className="shrink-0 px-4 py-3 border-t border-canvas-deep bg-canvas-warm space-y-2.5">
          {selectedNeedsCriticalAck && !allHardBlocked && (
            <div className="rounded-lg border cg-tone-err p-2.5 space-y-1.5">
              <div id={criticalHintId} className="text-[12px] font-body flex items-start gap-1.5">
                <AlertCircle size={14} className="shrink-0 mt-0.5" />
                <span>所选技能包含极高危风险（可能执行破坏性命令、窃取凭据或注入恶意指令），默认禁止安装。</span>
              </div>
              <label className="flex items-start gap-2 cursor-pointer text-[12px] font-body font-medium select-none">
                <input
                  type="checkbox"
                  data-testid="skill-audit-critical-ack"
                  checked={ackCritical}
                  onChange={(e) => setAckCritical(e.target.checked)}
                  aria-describedby={criticalHintId}
                  disabled={submitting}
                  className="mt-0.5 shrink-0"
                />
                <span>我已逐条核对极高危风险并自行承担后果</span>
              </label>
            </div>
          )}

          {selectedNeedsHighAck && !allHardBlocked && (
            <label className="flex items-start gap-2 cursor-pointer text-[12px] font-body rounded-lg border cg-tone-warn p-2.5 select-none">
              <input
                type="checkbox"
                data-testid="skill-audit-high-ack"
                checked={ackHigh}
                onChange={(e) => setAckHigh(e.target.checked)}
                disabled={submitting}
                className="mt-0.5 shrink-0"
              />
              <span>我已查看高危告警并确认该来源可信，继续安装</span>
            </label>
          )}

          <div aria-live="polite" className="min-h-0">
            {submitErr && (
              <div className="rounded-md border cg-tone-err px-2.5 py-1.5 text-[12px] font-body break-words">
                {submitErr}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              ref={cancelBtnRef}
              type="button"
              onClick={handleCancel}
              disabled={submitting}
              className="px-3.5 py-1.5 rounded-md border border-canvas-deep text-[13px] text-ink-muted hover:text-ink hover:bg-canvas-deep font-body transition-colors disabled:opacity-40"
            >
              {allHardBlocked ? '关闭并清理暂存' : '取消'}
            </button>
            <button
              ref={confirmBtnRef}
              type="button"
              onClick={handleCommit}
              disabled={!canSubmit}
              data-testid="skill-audit-confirm-btn"
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-[13px] font-medium font-body transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                selectedNeedsCriticalAck
                  ? 'bg-error text-white hover:bg-error/90'
                  : 'bg-accent text-on-accent hover:bg-accent/90'
              }`}
            >
              {submitting && <Loader2 size={13} className="animate-spin" />}
              {selectedNeedsCriticalAck
                ? '仍然安装（极高危）'
                : (selectedItems.length > 1 ? `确认安装 (${selectedItems.length})` : '确认安装')}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
