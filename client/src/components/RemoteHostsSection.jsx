// r335: 远程主机 SSH 管理区（零明文密码、~/.ssh 第一层私钥安全选择、受控连通探测、一键打开托管 SSH 终端）。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Terminal,
  Trash2,
  X,
} from './Icon.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { requestOpenSshTerminal } from '../utils/terminalBus.js';

const EMPTY_FORM = {
  alias: '',
  host: '',
  port: '22',
  username: '',
  authMode: 'agent',
  identityFile: '',
  remoteWorkdir: '',
  hostKeyPolicy: 'accept-new',
};

export default function RemoteHostsSection() {
  const [hosts, setHosts] = useState([]);
  const [sshBinary, setSshBinary] = useState(null);
  const [sshKeys, setSshKeys] = useState([]);
  const [loading, setLoading] = useState(true);
  const [configError, setConfigError] = useState('');
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [probingId, setProbingId] = useState(null);
  const composingRef = useRef(false);

  const loadAll = useCallback(async () => {
    setConfigError('');
    try {
      const [hRes, kRes] = await Promise.all([
        fetch('/api/remote-hosts', { cache: 'no-store' }),
        fetch('/api/remote-hosts/ssh-keys', { cache: 'no-store' }),
      ]);
      const hData = await hRes.json().catch(() => ({}));
      if (!hRes.ok) {
        setConfigError(hData.error || `加载远程主机失败（HTTP ${hRes.status}）`);
        setHosts([]);
      } else {
        setSshBinary(hData.sshBinary || null);
        setHosts(Array.isArray(hData.hosts) ? hData.hosts : []);
      }
      if (kRes.ok) {
        const kData = await kRes.json().catch(() => ({}));
        setSshKeys(Array.isArray(kData.keys) ? kData.keys : []);
      }
    } catch (e) {
      setConfigError(e?.message || '读取远程主机列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const openCreateForm = () => {
    setEditingId(null);
    setForm({
      ...EMPTY_FORM,
      authMode: sshBinary?.agentSupported === false ? 'key' : 'agent',
      identityFile: sshKeys[0]?.path || '',
    });
    setFormOpen(true);
    setErr('');
    setMsg('');
  };

  const openEditForm = (h) => {
    setEditingId(h.id);
    setForm({
      alias: h.alias || '',
      host: h.host || '',
      port: String(h.port ?? 22),
      username: h.username || '',
      authMode: h.authMode || 'agent',
      identityFile: h.identityFile || '',
      remoteWorkdir: h.remoteWorkdir || '',
      hostKeyPolicy: h.hostKeyPolicy || 'accept-new',
    });
    setFormOpen(true);
    setErr('');
    setMsg('');
  };

  const submitForm = async () => {
    if (saving) return;
    setErr('');
    setMsg('');
    const portNum = Number(form.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setErr('端口需为 1–65535 的整数');
      return;
    }
    const payload = {
      alias: form.alias.trim(),
      host: form.host.trim(),
      port: portNum,
      username: form.username.trim(),
      authMode: form.authMode,
      hostKeyPolicy: form.hostKeyPolicy,
      remoteWorkdir: form.remoteWorkdir.trim() || null,
    };
    if (form.authMode === 'key') {
      payload.identityFile = form.identityFile.trim();
    }
    setSaving(true);
    try {
      const url = editingId ? `/api/remote-hosts/${encodeURIComponent(editingId)}` : '/api/remote-hosts';
      const method = editingId ? 'PUT' : 'POST';
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '保存远程主机失败');
      setFormOpen(false);
      setEditingId(null);
      setForm(EMPTY_FORM);
      setMsg(editingId ? '远程主机已更新' : '远程主机已添加');
      await loadAll();
    } catch (e) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  const removeHost = async (h) => {
    const ok = await confirmDialog(`确认删除远程主机「${h.alias}」（${h.username}@${h.host}:${h.port}）？`, {
      danger: true,
      confirmText: '确认删除',
      testId: 'ssh-host-delete-dialog',
    });
    if (!ok) return;
    setErr('');
    setMsg('');
    try {
      const res = await fetch(`/api/remote-hosts/${encodeURIComponent(h.id)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '删除失败');
      setMsg(`已删除远程主机「${h.alias}」`);
      await loadAll();
    } catch (e) {
      setErr(e.message);
    }
  };

  const probeHost = async (h) => {
    if (probingId) return;
    setProbingId(h.id);
    setErr('');
    setMsg('');
    try {
      const res = await fetch(`/api/remote-hosts/${encodeURIComponent(h.id)}/probe`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '探测失败');
      setHosts((prev) => prev.map((item) => (item.id === h.id ? { ...item, lastProbe: data } : item)));
      if (data.reachable) {
        setMsg(`「${h.alias}」连通正常（${data.latencyMs}ms）`);
      } else {
        setErr(`「${h.alias}」探测失败：${data.error || data.errorCode}`);
      }
    } catch (e) {
      setErr(e.message);
    } finally {
      setProbingId(null);
    }
  };

  const openSshTerminal = (h) => {
    requestOpenSshTerminal({
      hostId: h.id,
      alias: h.alias,
      enterWorkdir: Boolean(h.remoteWorkdir),
    });
  };

  if (loading) {
    return (
      <div className="py-6 flex items-center justify-center">
        <RefreshCw size={14} className="animate-spin text-ink-faint" />
      </div>
    );
  }

  return (
    <div className="space-y-3 min-w-0" data-testid="remote-hosts-section">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <Server size={14} className="text-accent shrink-0" />
          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">远程开发机 SSH 管理</span>
          <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">（{hosts.length} / 32）</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={loadAll}
            className="p-1 rounded hover:bg-canvas-warm text-ink-faint hover:text-ink"
            title="刷新"
          >
            <RefreshCw size={14} />
          </button>
          <button
            type="button"
            data-testid="ssh-host-add-btn"
            onClick={openCreateForm}
            className="btn-accent inline-flex items-center gap-1 px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-body"
          >
            <Plus size={14} />
            添加主机
          </button>
        </div>
      </div>

      <p className="text-[length:var(--fs-ui)] text-ink-muted font-body leading-relaxed">
        集中管理远程开发机，支持受控只读连通/CLI 探测与内置终端直连。严禁保存明文密码或私钥正文，仅支持系统 ssh-agent 或本机 <code className="font-mono">~/.ssh/</code> 私钥路径。
      </p>

      {sshBinary && !sshBinary.available && (
        <div className="flex items-start gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded-md p-2 font-body">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          <span>未检测到本机 OpenSSH 客户端，探测与 SSH 终端暂不可用。</span>
        </div>
      )}

      {sshBinary?.available && sshBinary.agentSupported === false && (
        <div className="flex items-start gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded-md p-2 font-body">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          <span>当前仅检测到内置 Git SSH，不支持 Windows 系统 ssh-agent；请改用本机 ~/.ssh 私钥认证或启用系统原生 OpenSSH。</span>
        </div>
      )}

      {configError && (
        <div className="flex items-start gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-err border rounded-md p-2 font-body">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>{configError}</span>
        </div>
      )}

      {/* 新增 / 编辑表单 */}
      {formOpen && (
        <form
          data-testid="ssh-host-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (composingRef.current) return;
            void submitForm();
          }}
          className="rounded-lg border border-canvas-deep bg-canvas-warm/50 p-3 space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[length:var(--fs-ui)] leading-[1.2] font-medium text-ink font-body">
              {editingId ? '编辑远程主机' : '新增远程主机'}
            </span>
            <button
              type="button"
              onClick={() => { setFormOpen(false); setEditingId(null); }}
              className="p-0.5 rounded hover:bg-canvas-warm text-ink-faint hover:text-ink"
            >
              <X size={14} />
            </button>
          </div>

          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body bg-canvas border border-canvas-deep rounded-md px-2 py-1.5">
            安全提示：不保存明文密码或私钥正文，仅支持系统 ssh-agent 或本机 ~/.ssh/ 第一层私钥文件。
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="space-y-1 min-w-0">
              <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body">别名 *</span>
              <input
                data-testid="ssh-host-alias-input"
                type="text"
                value={form.alias}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={() => { composingRef.current = false; }}
                onChange={(e) => setForm((f) => ({ ...f, alias: e.target.value }))}
                onKeyDown={(e) => {
                  if (isImeReactKeydown(e) || composingRef.current) {
                    if (e.key === 'Enter') e.preventDefault();
                    return;
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submitForm();
                  }
                }}
                placeholder="例如：GPU 开发机"
                className="w-full px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body border border-canvas-deep rounded-md bg-canvas text-ink focus:outline-none focus:border-accent"
              />
            </label>
            <label className="space-y-1 min-w-0">
              <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body">主机地址（域名 / IPv4 / 裸 IPv6）*</span>
              <input
                data-testid="ssh-host-address-input"
                type="text"
                value={form.host}
                spellCheck={false}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={() => { composingRef.current = false; }}
                onChange={(e) => setForm((f) => ({ ...f, host: e.target.value }))}
                onKeyDown={(e) => {
                  if (isImeReactKeydown(e) || composingRef.current) {
                    if (e.key === 'Enter') e.preventDefault();
                    return;
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submitForm();
                  }
                }}
                placeholder="10.0.1.25 或 host.example.com"
                className="w-full px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono border border-canvas-deep rounded-md bg-canvas text-ink focus:outline-none focus:border-accent"
              />
            </label>
            <label className="space-y-1 min-w-0">
              <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body">用户名 *</span>
              <input
                data-testid="ssh-host-username-input"
                type="text"
                value={form.username}
                spellCheck={false}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={() => { composingRef.current = false; }}
                onChange={(e) => setForm((f) => ({ ...f, username: e.target.value }))}
                onKeyDown={(e) => {
                  if (isImeReactKeydown(e) || composingRef.current) {
                    if (e.key === 'Enter') e.preventDefault();
                    return;
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submitForm();
                  }
                }}
                placeholder="例如：ubuntu"
                className="w-full px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono border border-canvas-deep rounded-md bg-canvas text-ink focus:outline-none focus:border-accent"
              />
            </label>
            <label className="space-y-1 min-w-0">
              <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body">SSH 端口</span>
              <input
                data-testid="ssh-host-port-input"
                type="number"
                min={1}
                max={65535}
                value={form.port}
                onChange={(e) => setForm((f) => ({ ...f, port: e.target.value }))}
                className="w-full px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono border border-canvas-deep rounded-md bg-canvas text-ink focus:outline-none focus:border-accent"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="space-y-1 min-w-0">
              <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body block">认证方式（不保存明文密码）</span>
              <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                <button
                  type="button"
                  onClick={() => setForm((f) => ({ ...f, authMode: 'agent' }))}
                  className={`px-2.5 py-1 rounded-md text-[length:var(--fs-ui)] leading-[1.2] font-body border transition-colors ${
                    form.authMode === 'agent'
                      ? 'bg-accent/15 text-accent border-accent/40'
                      : 'border-canvas-deep text-ink-muted hover:text-ink'
                  }`}
                >
                  系统 ssh-agent
                </button>
                <button
                  type="button"
                  onClick={() => setForm((f) => ({ ...f, authMode: 'key', identityFile: f.identityFile || sshKeys[0]?.path || '' }))}
                  className={`px-2.5 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body border transition-colors ${
                    form.authMode === 'key'
                      ? 'bg-accent/15 text-accent border-accent/40'
                      : 'border-canvas-deep text-ink-muted hover:text-ink'
                  }`}
                >
                  本机 ~/.ssh 私钥
                </button>
              </div>
            </div>
            <label className="space-y-1 min-w-0">
              <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body">主机指纹校验策略</span>
              <select
                data-testid="ssh-host-policy-select"
                value={form.hostKeyPolicy}
                onChange={(e) => setForm((f) => ({ ...f, hostKeyPolicy: e.target.value }))}
                className="w-full px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body border border-canvas-deep rounded-md bg-canvas text-ink"
              >
                <option value="accept-new">首次自动信任并记录（accept-new · 默认）</option>
                <option value="strict">严格校验已记录指纹（strict）</option>
              </select>
            </label>
          </div>

          {form.authMode === 'key' && (
            <div className="space-y-1.5">
              <label className="block space-y-1">
                <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body block">本机私钥路径（仅限 ~/.ssh/ 第一层普通文件）*</span>
                <input
                  data-testid="ssh-host-identity-input"
                  list="cgui-ssh-key-candidates"
                  type="text"
                  value={form.identityFile}
                  spellCheck={false}
                  onCompositionStart={() => { composingRef.current = true; }}
                  onCompositionEnd={() => { composingRef.current = false; }}
                  onChange={(e) => setForm((f) => ({ ...f, identityFile: e.target.value }))}
                  onKeyDown={(e) => {
                    if (isImeReactKeydown(e) || composingRef.current) {
                      if (e.key === 'Enter') e.preventDefault();
                      return;
                    }
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void submitForm();
                    }
                  }}
                  placeholder="例如：~/.ssh/id_ed25519"
                  className="w-full px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono border border-canvas-deep rounded-md bg-canvas text-ink focus:outline-none focus:border-accent"
                />
                {sshKeys.length > 0 && (
                  <datalist id="cgui-ssh-key-candidates">
                    {sshKeys.map((k) => (
                      <option key={k.path} value={k.path}>{k.name}</option>
                    ))}
                  </datalist>
                )}
              </label>
              {sshKeys.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {sshKeys.slice(0, 8).map((k) => (
                    <button
                      key={k.path}
                      type="button"
                      onClick={() => setForm((f) => ({ ...f, identityFile: k.path }))}
                      className={`px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono border ${
                        form.identityFile === k.path
                          ? 'bg-accent/15 text-accent border-accent/40'
                          : 'border-canvas-deep text-ink-muted hover:text-ink'
                      }`}
                    >
                      <span className="inline-flex items-center gap-1">
                        <span>{k.name}</span>
                        {k.permWarning && (
                          <span className="inline-flex items-center gap-0.5 text-warning">
                            <AlertTriangle size={14} />
                            <span>权限宽</span>
                          </span>
                        )}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <label className="space-y-1 block min-w-0">
            <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body">远端默认工作目录（可选，须以 ~/ 或 / 开头）</span>
            <input
              data-testid="ssh-host-workdir-input"
              type="text"
              value={form.remoteWorkdir}
              spellCheck={false}
              onCompositionStart={() => { composingRef.current = true; }}
              onCompositionEnd={() => { composingRef.current = false; }}
              onChange={(e) => setForm((f) => ({ ...f, remoteWorkdir: e.target.value }))}
              onKeyDown={(e) => {
                if (isImeReactKeydown(e) || composingRef.current) {
                  if (e.key === 'Enter') e.preventDefault();
                  return;
                }
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submitForm();
                }
              }}
              placeholder="例如：~/workspace/app"
              className="w-full px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono border border-canvas-deep rounded-md bg-canvas text-ink focus:outline-none focus:border-accent"
            />
          </label>

          <div className="flex items-center gap-2 flex-wrap pt-1">
            <button
              type="submit"
              data-testid="ssh-host-save-btn"
              disabled={saving || !form.alias.trim() || !form.host.trim() || !form.username.trim()}
              className="btn-accent inline-flex items-center gap-1 px-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body disabled:opacity-50"
            >
              <Check size={14} />
              {saving ? '保存中…' : '保存主机'}
            </button>
            <button
              type="button"
              onClick={() => { setFormOpen(false); setEditingId(null); }}
              className="px-3 py-1.5 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink font-body"
            >
              取消
            </button>
          </div>
        </form>
      )}

      {err && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body break-all">{err}</div>}
      {msg && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-success font-body">{msg}</div>}

      {/* 主机列表 */}
      {hosts.length === 0 ? (
        <div className="rounded-lg border border-dashed border-canvas-deep p-4 text-center text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
          尚未添加远程主机，点击上方「添加主机」配置开发机。
        </div>
      ) : (
        <div className="space-y-2">
          {hosts.map((h) => {
            const p = h.lastProbe;
            const probing = probingId === h.id;
            return (
              <div
                key={h.id}
                data-testid={`ssh-host-card-${h.id}`}
                className="rounded-lg border border-canvas-deep bg-canvas-warm/30 p-2.5 space-y-2 min-w-0"
              >
                <div className="flex items-start justify-between gap-2 flex-wrap">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[12.5px] font-medium text-ink font-body break-all">{h.alias}</span>
                      <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded bg-canvas border border-canvas-deep text-ink-muted font-mono">
                        {h.authMode === 'key' ? '私钥' : 'ssh-agent'}
                      </span>
                      <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded bg-canvas border border-canvas-deep text-ink-faint font-mono">
                        {h.hostKeyPolicy}
                      </span>
                    </div>
                    <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-muted break-all">
                      {h.username}@{h.host}:{h.port}
                      {h.remoteWorkdir ? ` · ${h.remoteWorkdir}` : ''}
                    </div>
                    {h.authMode === 'key' && h.identityFile && (
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint break-all">私钥：{h.identityFile}</div>
                    )}
                  </div>
                </div>

                {p && (
                  <div className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded-md px-2 py-1 border font-body break-all ${p.reachable ? 'cg-tone-ok' : 'cg-tone-err'}`}>
                    {p.reachable ? (
                      <span>
                        可达（{p.latencyMs}ms）
                        {p.os ? ` · ${p.os}` : ''}
                        {p.claude?.installed === true ? ` · Claude ${p.claude.version || '已安装'}` : p.claude?.installed === false ? ' · 未装 Claude' : ''}
                        {p.workdir?.configured ? ` · 目录 ${p.workdir.status === 'ok' ? '存在' : p.workdir.status === 'missing' ? '不存在' : '未知'}` : ''}
                      </span>
                    ) : (
                      <span>
                        不可达（{p.errorCode}）：{p.error}
                      </span>
                    )}
                  </div>
                )}

                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    data-testid={`ssh-host-probe-${h.id}`}
                    disabled={probing || !sshBinary?.available}
                    onClick={() => probeHost(h)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body disabled:opacity-50"
                  >
                    <RefreshCw size={14} className={probing ? 'animate-spin' : ''} />
                    {probing ? '探测中…' : '测试连通'}
                  </button>
                  <button
                    type="button"
                    data-testid={`ssh-host-terminal-${h.id}`}
                    disabled={!sshBinary?.available}
                    onClick={() => openSshTerminal(h)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-accent font-body disabled:opacity-50"
                  >
                    <Terminal size={14} />
                    打开 SSH 终端
                  </button>
                  <button
                    type="button"
                    onClick={() => openEditForm(h)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink font-body"
                  >
                    <Pencil size={14} />
                    编辑
                  </button>
                  <button
                    type="button"
                    onClick={() => removeHost(h)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[length:var(--fs-ui)] leading-[1.2] text-error font-body"
                  >
                    <Trash2 size={14} />
                    删除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
