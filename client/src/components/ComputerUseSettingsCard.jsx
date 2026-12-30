// r352 M5: 从 MCPPanel 彻底解耦抽离的独立电脑操控完整设置卡（四区块统一呈现，零旧品牌名）。
// 完整承载：
//   区块 A：驱动状态与一键安装 / 卸载 / 环境自检
//   区块 B：macOS 辅助功能与屏幕录制系统权限授权引导
//   区块 C：第三方模型加载开关（含单句风险提示）
//   区块 D：会话级授权管理（CuGrants）
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Monitor, Shield, ShieldCheck, AlertTriangle } from './Icon.jsx';
import { CuGrants } from './CuGrants.jsx';
import { getCuGrantToken } from '../utils/cuGrantToken.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';

const CU_DRIVER_MISSING_TEXT = '未找到电脑操控驱动（cua-driver）。安装包已自带驱动；从源码运行时请执行 node scripts/fetch-cua-driver.mjs，或设置环境变量 CCGUI_CUA_DRIVER 指向驱动程序。';
const CU_ENABLE_NOTE = '已启用电脑操控：新开的会话立即生效，已打开的会话需重开后再使用。';
const CU_MODE_NOTE = '默认在后台操作，不移动你的鼠标；需要前台操控时在下方开启。';
const CU_THIRD_PARTY_LABEL = '第三方模型会话也加载电脑操控（每次请求约多 2.7 万 token）';
const CU_SESSION_ZERO_TEXT = '电脑操控需要在已登录的桌面会话中运行，当前后端运行在系统服务会话（Session 0）。';
const CU_PERM_OPEN = '打开系统设置';
const CU_RECHECK = '重新检测';
const CU_ENGINE_SUBTITLE = '允许模型直接操控本机界面，高危动作会逐项提示。';

function permissionMissingParts(st) {
  if (!st || st.platform !== 'darwin') return null;
  const p = st.permissions;
  if (!p || typeof p !== 'object') return null;
  const missing = [];
  if (p.accessibility === false) missing.push('辅助功能');
  if (p.screenRecording === false) missing.push('屏幕录制');
  if (!missing.length) return null;
  const host = p.hostApp && typeof p.hostApp === 'object' ? p.hostApp : {};
  const hostName = host.name || host.bundleId || '本应用';
  const pane = p.accessibility === false ? 'accessibility' : 'screenRecording';
  return { missing, hostName, pane };
}

function cuGrantHeaders(base = {}) {
  const headers = { ...base };
  const token = getCuGrantToken();
  if (token) headers['X-CGUI-Grant-Token'] = token;
  return headers;
}

export function ComputerUseSettingsCard({ onChanged = null }) {
  const [st, setSt] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState('');
  const [doctor, setDoctor] = useState(null);
  const [err, setErr] = useState('');
  const [runtimeErr, setRuntimeErr] = useState('');
  const [third, setThird] = useState(true);
  const [thirdBusy, setThirdBusy] = useState(false);
  const thirdTouched = useRef(false);

  const load = useCallback(() => {
    setLoadFailed(false);
    return fetch('/api/computer-use/status', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && typeof d === 'object') setSt(d);
        else setLoadFailed(true);
      })
      .catch(() => { setLoadFailed(true); });
  }, []);

  useEffect(() => {
    void load();
    fetch('/api/computer-use/state', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!thirdTouched.current && d && typeof d.thirdPartyLoad === 'boolean') {
          setThird(d.thirdPartyLoad);
        }
      })
      .catch(() => {});
  }, [load]);

  if (!st) {
    if (loadFailed) {
      return (
        <div data-testid="cu-card" className="settings-group-card space-y-2">
          <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">
            <AlertTriangle size={14} className="text-amber-600 shrink-0" />
            <span>无法读取电脑操控驱动状态</span>
          </div>
          <button
            type="button"
            data-testid="cu-retry-btn"
            onClick={() => void load()}
            className="px-2.5 py-1 rounded-control border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] text-ink-soft hover:text-ink cg-hover font-body"
          >
            重试检测
          </button>
        </div>
      );
    }
    return (
      <div data-testid="cu-card" className="settings-group-card text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
        正在检测电脑操控驱动状态…
      </div>
    );
  }

  if (!st.supported) {
    return (
      <div data-testid="cu-card" className="settings-group-card space-y-1">
        <div className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] text-ink font-body font-medium flex items-center gap-2">
          <Monitor size={16} className="text-ink-muted shrink-0" />
          <span>电脑操控</span>
        </div>
        <div data-testid="cu-card-subtitle" className="text-[length:var(--fs-meta)] text-ink-faint font-body leading-snug">
          当前平台（{st.platform}）暂不支持桌面操控执行层。
        </div>
      </div>
    );
  }

  const enabled = st.enabled === true;
  const driver = st.driver && typeof st.driver === 'object' ? st.driver : null;
  const driverMissing = st.reason === 'CU_DRIVER_MISSING' || !driver;
  const driverInvalid = !driverMissing && (st.reason === 'CU_DRIVER_INVALID' || Boolean(driver && driver.invalidReason));
  const versionWarn = !driverMissing && !driverInvalid && Boolean(driver && driver.versionMismatch === true);
  const locked = st.reason === 'CU_RUNTIME_LOCKED' && st.runtimeLock && typeof st.runtimeLock === 'object';
  const lockedPid = locked ? st.runtimeLock.pid : null;
  const perm = permissionMissingParts(st);
  const sessionZero = st.sessionZero === true || st.reason === 'CU_SESSION_ZERO';

  const install = async () => {
    setBusy('install'); setErr(''); setRuntimeErr('');
    try {
      const r = await fetch('/api/computer-use/enable', {
        method: 'POST', headers: cuGrantHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ enabled: true }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || d.ok === false) {
        const msg = d?.error || `安装失败 (HTTP ${r.status})`;
        if (d?.code === 'CU_RUNTIME_LOCKED' || d?.code === 'CU_RUNTIME_START_FAILED') setRuntimeErr(msg);
        throw new Error(msg);
      }
      void load();
      onChanged?.();
    } catch (e) { setErr(e.message); } finally { setBusy(''); }
  };

  const uninstall = async () => {
    const ok = await confirmDialog('卸载电脑操控？\n\n将停止全部会话的电脑操控运行时，并移除后续会话的电脑操控工具；已有授权记录保留。', { danger: true, confirmText: '卸载' });
    if (!ok) return;
    setBusy('uninstall'); setErr(''); setRuntimeErr('');
    try {
      const r = await fetch('/api/computer-use/enable', {
        method: 'POST', headers: cuGrantHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ enabled: false }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || d.ok === false) throw new Error(d?.error || `卸载失败 (HTTP ${r.status})`);
      setDoctor(null);
      void load();
      onChanged?.();
    } catch (e) { setErr(e.message); } finally { setBusy(''); }
  };

  const runDoctor = async () => {
    setBusy('doctor'); setErr(''); setRuntimeErr(''); setDoctor(null);
    try {
      const r = await fetch('/api/computer-use/doctor', { method: 'POST', headers: cuGrantHeaders() });
      const d = await r.json().catch(() => null);
      if (d) setDoctor(d); else setErr(`自检失败 (HTTP ${r.status})`);
    } catch (e) { setErr(e.message); } finally { setBusy(''); void load(); onChanged?.(); }
  };

  const toggleThird = async () => {
    if (thirdBusy) return;
    thirdTouched.current = true;
    const next = !third;
    setThird(next); setThirdBusy(true); setErr('');
    try {
      const r = await fetch('/api/computer-use/enable', {
        method: 'POST', headers: cuGrantHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ thirdPartyLoad: next }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || d.ok === false) throw new Error(d?.error || `开关保存失败 (HTTP ${r.status})`);
      if (typeof d.thirdPartyLoad === 'boolean') setThird(d.thirdPartyLoad);
    } catch (e) { setThird(!next); setErr(e.message); } finally { setThirdBusy(false); }
  };

  const openSystemSettings = async (pane) => {
    try {
      await fetch('/api/computer-use/open-settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pane }),
      });
    } catch {}
  };

  const toneWarn = 'text-[length:var(--fs-meta)] font-body leading-snug border rounded-lg px-3 py-2 cg-tone-warn';
  const toneErr = 'text-[length:var(--fs-meta)] font-body leading-snug border rounded-lg px-3 py-2 cg-tone-err';
  const toneMuted = 'text-[length:var(--fs-meta)] font-body leading-snug border rounded-lg px-3 py-2 text-ink-muted border-canvas-deep bg-canvas';

  return (
    <div data-testid="cu-card" className="space-y-4">
      {/* 区块 A：驱动状态与一键安装 / 卸载 / 环境自检 */}
      <div className="settings-group-card space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] text-ink font-body font-medium flex items-center gap-2 flex-wrap">
              <Monitor size={16} className="text-ink-muted shrink-0" />
              <span>桌面操控驱动</span>
              <span
                data-testid="cu-status-badge"
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[length:var(--fs-meta)] leading-[1.2] font-body ${
                  enabled ? 'cg-tone-ok' : 'border-canvas-deep text-ink-faint bg-canvas'
                }`}
              >
                {enabled ? <><ShieldCheck size={14} /> 已启用</> : '未启用'}
              </span>
            </div>
            <div data-testid="cu-card-subtitle" className="text-[length:var(--fs-meta)] text-ink-faint font-body leading-snug">
              {CU_ENGINE_SUBTITLE}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {enabled ? (
              <>
                <button
                  type="button"
                  data-testid="cu-check-btn"
                  onClick={runDoctor}
                  disabled={!!busy}
                  className="px-2.5 py-1 rounded-control text-[length:var(--fs-meta)] leading-[1.2] text-ink-soft hover:text-ink hover:bg-canvas border border-canvas-deep font-body transition-colors disabled:opacity-50"
                >
                  {busy === 'doctor' ? '检测中…' : '环境自检'}
                </button>
                <button
                  type="button"
                  data-testid="cu-uninstall-btn"
                  onClick={uninstall}
                  disabled={!!busy}
                  className="px-2.5 py-1 rounded-control text-[length:var(--fs-meta)] leading-[1.2] text-error hover:bg-error/10 font-body transition-colors disabled:opacity-50"
                >
                  卸载
                </button>
              </>
            ) : (
              <button
                type="button"
                data-testid="cu-install-btn"
                onClick={install}
                disabled={!!busy}
                className="px-3 py-1 rounded-control bg-accent text-on-accent text-[length:var(--fs-meta)] leading-[1.2] font-medium hover:bg-accent/90 transition-colors disabled:opacity-50"
              >
                {busy === 'install' ? '安装中…' : '安装'}
              </button>
            )}
          </div>
        </div>

        {driverMissing && (
          <div data-testid="cu-driver-missing" className={toneWarn}>{CU_DRIVER_MISSING_TEXT}</div>
        )}
        {driverInvalid && (
          <div data-testid="cu-driver-invalid" className={toneErr}>
            {`电脑操控驱动无法使用：${(driver && driver.invalidReason) || 'unknown'}。请检查 CCGUI_CUA_DRIVER 指向的可执行文件。`}
          </div>
        )}
        {versionWarn && (
          <div data-testid="cu-driver-version-warn" className={toneWarn}>
            {`正在使用自备驱动 ${driver.version}，与本应用适配的 ${driver.expectedVersion} 不同，部分功能可能不可用。`}
          </div>
        )}
        {sessionZero && (
          <div data-testid="cu-session-zero" className={toneWarn}>{CU_SESSION_ZERO_TEXT}</div>
        )}
        {locked && (
          <div data-testid="cu-runtime-error" className={toneErr}>
            {`电脑操控运行时启动失败：被另一个本应用实例（进程 ${lockedPid}）占用。`}
          </div>
        )}
        {!locked && runtimeErr && (
          <div data-testid="cu-runtime-error" className={toneErr}>
            {`电脑操控运行时启动失败：${String(runtimeErr).replace(/^电脑操控运行时启动失败：/, '')}`}
          </div>
        )}
        {enabled && <div data-testid="cu-enable-note" className={toneMuted}>{CU_ENABLE_NOTE}</div>}
        {enabled && <div data-testid="cu-mode-note" className={toneMuted}>{CU_MODE_NOTE}</div>}
        {err && <div className="text-[length:var(--fs-meta)] leading-[1.2] text-error font-body">{err}</div>}
        {doctor && (
          <pre
            data-testid="cu-install-log"
            className="text-[length:var(--fs-meta)] font-mono whitespace-pre-wrap break-all leading-snug max-h-48 overflow-auto text-ink-soft border border-canvas-deep rounded-lg p-2.5 bg-canvas"
          >
            {JSON.stringify(doctor, null, 1)}
          </pre>
        )}
      </div>

      {/* 区块 B：系统权限授权引导 */}
      {perm && (
        <div data-testid="cu-perm-card" className={`settings-group-card space-y-2 ${toneWarn}`}>
          <div data-testid="cu-permission-missing" className="font-body leading-snug">
            {`缺少系统授权：${perm.missing.join('、')}。请在「系统设置 → 隐私与安全性」中为「${perm.hostName}」开启，然后点「重新检测」。`}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              data-testid="cu-open-settings"
              onClick={() => openSystemSettings(perm.pane)}
              className="px-2.5 py-1 rounded-control text-[length:var(--fs-meta)] leading-[1.2] text-ink hover:bg-canvas border border-canvas-deep bg-canvas font-body transition-colors"
            >
              {CU_PERM_OPEN}
            </button>
            <button
              type="button"
              data-testid="cu-recheck"
              onClick={runDoctor}
              disabled={!!busy}
              className="px-2.5 py-1 rounded-control text-[length:var(--fs-meta)] leading-[1.2] text-ink hover:bg-canvas border border-canvas-deep bg-canvas font-body transition-colors disabled:opacity-50"
            >
              {CU_RECHECK}
            </button>
          </div>
        </div>
      )}

      {/* 区块 C：第三方模型加载开关 */}
      <div className="settings-group-card">
        <div className="cgui-set-row">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div data-testid="cu-thirdparty-label" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">
              {CU_THIRD_PARTY_LABEL}
            </div>
            <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
              允许第三方模型操控本机界面，高危动作会逐项提示。
            </div>
          </div>
          <button
            type="button"
            data-testid="cu-thirdparty-toggle"
            role="switch"
            aria-checked={third}
            onClick={toggleThird}
            disabled={thirdBusy}
            className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${third ? 'bg-accent' : 'bg-ink-faint/30'} disabled:opacity-50`}
          >
            <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${third ? 'left-[18px]' : 'left-0.5'}`} />
          </button>
        </div>
      </div>

      {/* 区块 D：会话级与应用级授权管理 */}
      <div className="settings-group-card space-y-2">
        <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">
          <Shield size={14} className="text-ink-muted shrink-0" />
          <span>应用与会话授权管理</span>
        </div>
        <CuGrants appIdKind={st.appIdKind || 'bundleId'} />
      </div>
    </div>
  );
}
