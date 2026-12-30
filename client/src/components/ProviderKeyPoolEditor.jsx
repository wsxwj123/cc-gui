import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Plus, RotateCcw, Trash2 } from './Icon.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';

const MAX_BACKUP_KEYS = 19;

const STATUS_META = {
  active: { label: '可用', cls: 'text-success border-success/30 bg-success/10' },
  cooling: { label: '冷却中', cls: 'text-warning border-warning/30 bg-warning/10' },
  invalid: { label: '已失效', cls: 'text-error border-error/30 bg-error/10' },
  disabled: { label: '已停用', cls: 'text-ink-faint border-canvas-deep bg-canvas-warm' },
};

function makeSlotId() {
  return `k_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// r328: 独立多 API Key 池编辑与健康态展示组件（默认折叠，适配 280px 窄窗，不触碰 SettingsPanel.jsx）。
export function ProviderKeyPoolEditor({
  providerId,
  providerType,
  isEdit,
  strategy,
  onStrategyChange,
  providerKind,
  onProviderKindChange,
  backupKeys,
  onBackupKeysChange,
  primarySnapshot,
  hasPrimaryInput = false,
  onPoolReset,
  inputCls,
}) {
  const [expanded, setExpanded] = useState(false);
  const [resettingId, setResettingId] = useState('');

  const items = Array.isArray(backupKeys) ? backupKeys : [];
  const hasPrimary = isEdit ? Boolean(primarySnapshot?.hasKey || hasPrimaryInput) : Boolean(hasPrimaryInput);
  const enabledCount = items.filter((k) => k.enabled !== false && (k.isExisting ? k.hasKey : Boolean(k.key?.trim()))).length + (hasPrimary ? 1 : 0);
  const hasFault = [primarySnapshot, ...items].some((k) => k && (k.status === 'cooling' || k.status === 'invalid'));

  const addBackup = () => {
    if (items.length >= MAX_BACKUP_KEYS) return;
    onBackupKeysChange([
      ...items,
      {
        id: makeSlotId(),
        label: '',
        enabled: true,
        key: '',
        mask: '',
        hasKey: false,
        status: 'active',
        cooldownUntil: null,
        lastErrorCategory: null,
        isExisting: false,
      },
    ]);
    setExpanded(true);
  };

  const patchBackup = (id, patch) => {
    onBackupKeysChange(items.map((k) => (k.id === id ? { ...k, ...patch } : k)));
  };

  const removeBackup = async (item) => {
    const labelText = item.label || item.mask || item.id;
    const ok = await confirmDialog(`移除备用密钥「${labelText}」？保存后生效。`, {
      danger: true,
      confirmText: '移除',
    });
    if (!ok) return;
    onBackupKeysChange(items.filter((k) => k.id !== item.id));
  };

  const handleReset = async (keyId = null) => {
    if (!isEdit || !providerId) return;
    setResettingId(keyId || '__all__');
    try {
      const r = await fetch(`/api/custom-providers/${encodeURIComponent(providerId)}/key-pool/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(keyId ? { keyId } : {}),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '恢复失败');
      if (Array.isArray(d.keyPool)) onPoolReset?.(d.keyPool);
    } catch (e) {
      confirmDialog(`恢复可用状态失败：${e.message}`);
    }
    setResettingId('');
  };

  const renderBadge = (status) => {
    const meta = STATUS_META[status] || STATUS_META.active;
    return (
      <span className={`shrink-0 px-1.5 py-0.5 text-[length:var(--fs-meta)] leading-[1.2] rounded border whitespace-nowrap ${meta.cls}`}>
        {meta.label}
      </span>
    );
  };

  return (
    <div className="space-y-1.5 pt-0.5" data-testid="provider-key-pool-editor">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center justify-between gap-2 text-left text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint hover:text-ink py-1"
      >
        <span className="flex items-center gap-1 min-w-0 truncate">
          {expanded ? <ChevronDown size={14} className="shrink-0" /> : <ChevronRight size={14} className="shrink-0" />}
          <span className="truncate">备用密钥池与轮换（已配 {items.length}/{MAX_BACKUP_KEYS} 枚备用）</span>
        </span>
        <span className={`shrink-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] whitespace-nowrap ${hasFault ? 'text-warning' : 'text-ink-faint/80'}`}>
          {hasFault ? '有故障槽位' : (enabledCount > 1 ? `多 Key 启用（${enabledCount}）` : (enabledCount === 1 ? '单 Key' : '未配置密钥'))}
        </span>
      </button>

      {expanded && (
        <div className="p-2.5 rounded-lg border border-canvas-deep bg-canvas-warm/50 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint shrink-0 whitespace-nowrap">轮换策略</span>
            <select
              data-testid="provider-key-pool-strategy"
              value={strategy}
              onChange={(e) => onStrategyChange(e.target.value)}
              className={`${inputCls} flex-1 min-w-[140px] cursor-pointer !py-1.5 !text-[length:var(--fs-ui)] leading-[var(--lh-ui)]`}
            >
              <option value="failover">顺序故障切换（failover）</option>
              <option value="round_robin">轮询均衡（round_robin）</option>
            </select>
            {isEdit && providerId && hasFault && (
              <button
                type="button"
                onClick={() => handleReset(null)}
                disabled={!!resettingId}
                className="shrink-0 flex items-center gap-1 px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] rounded border border-canvas-deep text-ink-muted hover:text-ink disabled:opacity-50"
              >
                <RotateCcw size={14} />
                <span>{resettingId === '__all__' ? '恢复中…' : '全部恢复'}</span>
              </button>
            )}
          </div>

          {providerType === 'openai' && (
            <label className="flex items-start gap-2 text-[length:var(--fs-ui)] text-ink-muted cursor-pointer leading-relaxed">
              <input
                type="checkbox"
                data-testid="provider-kind-ollama"
                checked={providerKind === 'ollama'}
                onChange={(e) => onProviderKindChange(e.target.checked ? 'ollama' : '')}
                className="mt-0.5 accent-[var(--color-accent)] shrink-0"
              />
              <span className="min-w-0">
                视为 Ollama 原生端点（自动转发 <code className="font-mono">/api/chat</code> 并注入 <code className="font-mono">options.num_ctx</code>）
              </span>
            </label>
          )}

          {isEdit && primarySnapshot?.hasKey && (
            <div className="flex flex-wrap items-center justify-between gap-1.5 px-2 py-1.5 rounded border border-canvas-deep/70 bg-canvas-warm">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted shrink-0">主密钥</span>
                <code className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint truncate">{primarySnapshot.mask || '***'}</code>
                {renderBadge(primarySnapshot.status)}
              </div>
              {providerId && (primarySnapshot.status === 'cooling' || primarySnapshot.status === 'invalid') && (
                <button
                  type="button"
                  onClick={() => handleReset('primary')}
                  disabled={!!resettingId}
                  className="shrink-0 px-1.5 py-0.5 text-[length:var(--fs-meta)] leading-[1.2] rounded border border-canvas-deep text-ink-muted hover:text-ink disabled:opacity-50"
                >
                  恢复可用
                </button>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            {items.map((item) => (
              <div key={item.id} className="p-2 rounded border border-canvas-deep/80 bg-canvas-warm space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <label className="flex items-center gap-1 text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={item.enabled !== false}
                      onChange={(e) => patchBackup(item.id, { enabled: e.target.checked })}
                      className="accent-[var(--color-accent)]"
                    />
                    <span>启用</span>
                  </label>
                  <input
                    type="text"
                    maxLength={40}
                    value={item.label || ''}
                    onChange={(e) => patchBackup(item.id, { label: e.target.value })}
                    placeholder="备注（≤40字）"
                    className={`${inputCls} flex-1 min-w-[100px] !py-1 !text-[length:var(--fs-ui)] leading-[var(--lh-ui)]`}
                  />
                  {item.isExisting && renderBadge(item.enabled === false ? 'disabled' : (item.status || 'active'))}
                  <button
                    type="button"
                    onClick={() => removeBackup(item)}
                    title="移除该备用密钥"
                    className="p-1 text-ink-faint hover:text-red-500 shrink-0"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    type="password"
                    value={item.key || ''}
                    onChange={(e) => patchBackup(item.id, { key: e.target.value })}
                    placeholder={item.isExisting ? `留空保持（当前 ${item.mask || '***'}）` : '填入备用 API Key'}
                    className={`${inputCls} flex-1 min-w-[140px] font-mono !py-1 !text-[length:var(--fs-ui)] leading-[var(--lh-ui)]`}
                  />
                  {isEdit && providerId && item.isExisting && (item.status === 'cooling' || item.status === 'invalid') && (
                    <button
                      type="button"
                      onClick={() => handleReset(item.id)}
                      disabled={!!resettingId}
                      className="shrink-0 px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded border border-canvas-deep text-ink-muted hover:text-ink disabled:opacity-50"
                    >
                      {resettingId === item.id ? '恢复中…' : '恢复可用'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <button
              type="button"
              onClick={addBackup}
              disabled={items.length >= MAX_BACKUP_KEYS}
              className="flex items-center gap-1 px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] rounded border border-accent text-accent hover:bg-accent/5 disabled:opacity-40"
            >
              <Plus size={14} />
              <span>添加备用密钥</span>
            </button>
            <span className="text-[length:var(--fs-ui)] text-ink-faint leading-relaxed">
              单 Key 恒放行；启用 ≥2 枚时自动轮换并摘除故障密钥。
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
