// r398 M1: 抽离自 SettingsPanel.jsx 的轻量背景设置卡片，
// 供顶栏外观弹层与移动端外观页直接引用，避免将重型 SettingsPanel 拉入首屏 chunk。
import React, { useState } from 'react';
import { useStore } from '../stores/sessionStore.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';

const EFFECT_BADGE = {
  immediate: ['即时', 'cg-tone-ok'],
  session: ['新会话生效', 'cg-tone-info'],
  restart: ['重启生效', 'cg-tone-warn'],
};

export function EffectBadge({ level }) {
  const [label, cls] = EFFECT_BADGE[level] || EFFECT_BADGE.immediate;
  return (
    <span className={`shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1 py-0.5 rounded border font-body ${cls}`} title="该设置的生效时机">
      {label}
    </span>
  );
}

// 对话区背景设置(③):纯色 / 本地图片 / 本地视频,附遮罩不透明度滑杆。
// 状态存 store.chatBackground(localStorage 全局持久化);文件经 POST /api/backgrounds
// 上传到 ~/.claude-gui/backgrounds/,客户端只持有服务端生成的文件名。
export function ChatBackgroundCard({ isLocal } = {}) {
  const bg = useStore((s) => s.chatBackground);
  const setBg = useStore((s) => s.setChatBackground);
  const surfaceAlpha = useStore((s) => s.surfaceAlpha);
  const setSurfaceAlpha = useStore((s) => s.setSurfaceAlpha);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState('');
  const effectiveIsLocal = typeof isLocal === 'boolean'
    ? isLocal
    : (remoteAuth?.resolved === true && remoteAuth?.isLocal === true);
  const isRemote = !effectiveIsLocal;

  const mask = Math.min(100, Math.max(0, Number(bg?.maskOpacity ?? 40)));

  // 换背景/恢复默认前删除服务端旧文件,避免孤儿文件堆积。
  const deleteFile = async (file) => {
    if (!file || isRemote) return;
    try { await fetch(`/api/backgrounds/${encodeURIComponent(file)}`, { method: 'DELETE' }); } catch {}
  };

  const pickFile = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = ''; // 允许重复选同一文件
    if (isRemote || !f) return;
    setErr('');
    if (f.size > 50 * 1024 * 1024) { setErr('文件超过 50MB 上限'); return; }
    setUploading(true);
    try {
      const res = await fetch('/api/backgrounds', {
        method: 'POST',
        headers: {
          'Content-Type': f.type || 'application/octet-stream',
          'X-Upload-Name': encodeURIComponent(f.name),
        },
        body: f,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `上传失败(HTTP ${res.status})`);
      const old = bg?.file;
      setBg({ kind: data.kind, file: data.file, color: bg?.color || '', maskOpacity: mask });
      await deleteFile(old);
    } catch (e2) {
      setErr(e2.message || '上传失败');
    } finally {
      setUploading(false);
    }
  };

  const setColor = (color) => {
    // 选择纯色即切换到纯色模式;本机且已有媒体文件时删除服务端旧文件，远端严禁删服务端文件。
    const old = bg?.file;
    setBg({ kind: 'color', color, file: '', maskOpacity: mask });
    if (old && !isRemote) deleteFile(old);
  };

  const reset = async () => {
    if (isRemote && bg?.file) return;
    if (!(await confirmDialog('恢复默认背景？已上传的背景文件将被删除。', { danger: true }))) return;
    const old = bg?.file;
    setBg(null);
    setErr('');
    if (old && !isRemote) await deleteFile(old);
  };

  const KIND_LABEL = { color: '纯色', image: '图片', video: '视频' };

  return (
    <div className="settings-group-card space-y-2.5">
      <div>
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">界面背景与不透明度<EffectBadge level="immediate" /></div>
        <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
          设置全局纯色、图片或视频背景（上限 50MB）。
        </div>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body shrink-0">界面不透明度</span>
        <input
          type="range" min="55" max="100" step="5" value={surfaceAlpha}
          onChange={(e) => setSurfaceAlpha(Number(e.target.value))}
          className="flex-1 accent-[var(--color-accent)]"
        />
        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-mono w-9 text-right">{surfaceAlpha}%</span>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">当前:{bg?.kind ? KIND_LABEL[bg.kind] || bg.kind : '默认'}</span>
        <label className="inline-flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body cursor-pointer">
          纯色
          <input
            type="color"
            value={bg?.color || '#f0ebe0'}
            onChange={(e) => setColor(e.target.value)}
            className="w-6 h-6 p-0 border border-canvas-deep rounded cursor-pointer bg-transparent"
          />
        </label>
        <label
          title={isRemote ? '远程/公网访问禁止向服务端上传背景文件' : '上传本地图片或视频作为背景'}
          className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-2 py-1 rounded border border-canvas-deep font-body ${
            uploading || isRemote ? 'opacity-45 pointer-events-none text-ink-faint' : 'cursor-pointer hover:border-accent text-ink-muted'
          }`}
        >
          {uploading ? '上传中…' : '选择图片/视频'}
          <input type="file" accept=".png,.jpg,.jpeg,.gif,.webp,.mp4,.webm" className="hidden" onChange={pickFile} disabled={uploading || isRemote} />
        </label>
        {bg?.kind && (
          <button
            type="button"
            disabled={isRemote && Boolean(bg?.file)}
            onClick={reset}
            className="text-[length:var(--fs-ui)] leading-[1.2] px-2 py-1 rounded border border-canvas-deep text-ink-muted font-body hover:text-error hover:border-error/50 disabled:opacity-45 disabled:cursor-not-allowed"
          >
            恢复默认
          </button>
        )}
      </div>
      {bg?.kind && (
        <div className="flex items-center gap-2">
          <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body shrink-0">遮罩不透明度</span>
          <input
            type="range" min="0" max="100" step="5" value={mask}
            onChange={(e) => setBg({ ...bg, maskOpacity: Number(e.target.value) })}
            className="flex-1 accent-[var(--color-accent)]"
          />
          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-mono w-9 text-right">{mask}%</span>
        </div>
      )}
      {err && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{err}</div>}
    </div>
  );
}
