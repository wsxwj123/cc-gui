// r335: 加密公网隧道管理区（一键启停、强口令门槛、自定义/无限时长、分级权限、离线 V12-M SVG 二维码、活跃会话与内存审计）。
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Play,
  QrCode,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Square,
  Trash2,
} from './Icon.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { copyText } from '../utils/clipboard.js';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { generateQrSvg } from '../utils/qrSvg.js';

const DURATION_PRESETS = [
  { key: '60', label: '1 小时', minutes: 60 },
  { key: '240', label: '4 小时（默认）', minutes: 240 },
  { key: '480', label: '8 小时', minutes: 480 },
  { key: '1440', label: '24 小时', minutes: 1440 },
  { key: 'custom', label: '自定义分钟', minutes: null },
  { key: 'unlimited', label: '不限时长', minutes: null },
];

const PROFILE_OPTIONS = [
  {
    value: 'lan-parity',
    label: '与局域网一致（默认）',
    desc: '对话、审批、普通工作区文件读写与常规设置均可用；桌面操控、内置终端、SSH 主机与敏感目录仍强制本机隔离。',
  },
  {
    value: 'standard',
    label: '交互对话 + 审批（收紧）',
    desc: '允许对话与单次权限审批，但文件/产物/检查点只读，禁止放宽权限档位或修改全局配置与扩展。',
  },
  {
    value: 'readonly-approve',
    label: '仅只读观摩 + 审批（最严）',
    desc: '默认拒绝全部写操作，仅放行只读浏览与单次权限卡审批。',
  },
];

const STATE_BADGE = {
  stopped: { text: '未开启', cls: 'text-ink-muted bg-canvas-warm border-canvas-deep' },
  starting: { text: '启动中…', cls: 'cg-tone-info border' },
  running: { text: '运行中', cls: 'cg-tone-ok border' },
  stopping: { text: '关闭中…', cls: 'cg-tone-warn border' },
  error: { text: '异常停止', cls: 'cg-tone-err border' },
};

function formatCountdown(sec) {
  if (sec === null || sec === undefined) return '';
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h} 小时 ${String(m).padStart(2, '0')} 分 ${String(r).padStart(2, '0')} 秒`;
  if (m > 0) return `${m} 分 ${String(r).padStart(2, '0')} 秒`;
  return `${r} 秒`;
}

function formatTime(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return String(ts);
  }
}

export default function TunnelSection() {
  const [status, setStatus] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [audit, setAudit] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');

  // 启动参数
  const [mode, setMode] = useState('quick');
  const [durationChoice, setDurationChoice] = useState('240');
  const [customMinutes, setCustomMinutes] = useState('120');
  const [accessProfile, setAccessProfile] = useState('lan-parity');

  // 强口令设置
  const [pwdOpen, setPwdOpen] = useState(false);
  const [manualPwd, setManualPwd] = useState('');
  const [showManualPwd, setShowManualPwd] = useState(false);
  const [generatedPwd, setGeneratedPwd] = useState(null);
  const [copiedKey, setCopiedKey] = useState('');

  // Named Tunnel 配置
  const [namedHost, setNamedHost] = useState('');
  const [namedToken, setNamedToken] = useState('');
  const [showNamedToken, setShowNamedToken] = useState(false);

  // 面板展开与倒计时
  const [auditOpen, setAuditOpen] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const loadAll = useCallback(async () => {
    try {
      const [sRes, sessRes, audRes] = await Promise.all([
        fetch('/api/tunnel/status', { cache: 'no-store' }),
        fetch('/api/tunnel/sessions', { cache: 'no-store' }),
        fetch('/api/tunnel/audit', { cache: 'no-store' }),
      ]);
      if (sRes.ok) {
        const sData = await sRes.json();
        setStatus(sData);
        if (sData.namedConfig?.hostname) {
          setNamedHost((cur) => cur || sData.namedConfig.hostname);
        }
        if (sData.state === 'running' && sData.accessProfile) {
          setAccessProfile(sData.accessProfile);
        }
      }
      if (sessRes.ok) {
        const sd = await sessRes.json();
        setSessions(Array.isArray(sd.sessions) ? sd.sessions : []);
      }
      if (audRes.ok) {
        const ad = await audRes.json();
        setAudit(ad);
      }
    } catch (e) {
      setErr(e?.message || '读取隧道状态失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    const onWsStatus = (e) => {
      if (e?.detail) setStatus(e.detail);
      void loadAll();
    };
    window.addEventListener('cgui:tunnel-status', onWsStatus);
    return () => window.removeEventListener('cgui:tunnel-status', onWsStatus);
  }, [loadAll]);

  useEffect(() => {
    if (status?.state !== 'running' || !status?.expiresAt) return undefined;
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [status?.state, status?.expiresAt]);

  const handleCopy = async (text, tag) => {
    if (!text) return;
    const ok = await copyText(text);
    if (ok) {
      setCopiedKey(tag);
      setTimeout(() => setCopiedKey((cur) => (cur === tag ? '' : cur)), 1800);
    }
  };

  const submitManualPassword = async () => {
    if (!manualPwd.trim() || busy) return;
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      const res = await fetch('/api/tunnel/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: manualPwd, revokeExistingSessions: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '设置强口令失败');
      setManualPwd('');
      setGeneratedPwd(null);
      setPwdOpen(false);
      setMsg(data.revokedCount > 0 ? `强口令已生效，并已踢出 ${data.revokedCount} 个旧会话` : '强口令已生效');
      await loadAll();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const generateRandomPassword = async () => {
    if (busy) return;
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      const res = await fetch('/api/tunnel/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ generateRandom: true, revokeExistingSessions: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '生成强口令失败');
      setGeneratedPwd(data.generatedPassword || null);
      setManualPwd('');
      setMsg('已生成 12 位随机强口令（仅本次显示，请立即复制保存）');
      await loadAll();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const saveNamedConfig = async () => {
    if (busy) return;
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      const payload = { hostname: namedHost.trim() };
      if (namedToken.trim()) payload.token = namedToken.trim();
      const res = await fetch('/api/tunnel/named-config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '保存命名隧道配置失败');
      setNamedToken('');
      setMsg('命名隧道配置已保存（0600 权限）');
      await loadAll();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const clearNamedConfig = async () => {
    const ok = await confirmDialog('确认清除已保存的命名隧道域名与令牌配置？清除后可随时重新填写。', {
      danger: true,
      confirmText: '确认清除',
      testId: 'tunnel-clear-named-dialog',
    });
    if (!ok) return;
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      const res = await fetch('/api/tunnel/named-config', { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '清除命名隧道配置失败');
      setNamedHost('');
      setNamedToken('');
      setMsg('已清除命名隧道配置');
      await loadAll();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const resolveSelectedDuration = () => {
    if (durationChoice === 'unlimited') return null;
    if (durationChoice === 'custom') {
      const n = Number(customMinutes);
      if (!Number.isInteger(n) || n < 1 || n > 525600) {
        throw new Error('自定义自动关闭分钟数需为 1–525600 的正整数');
      }
      return n;
    }
    return Number(durationChoice) || 240;
  };

  const startTunnel = async () => {
    if (busy) return;
    setErr('');
    setMsg('');
    let durationVal;
    try {
      durationVal = resolveSelectedDuration();
    } catch (e) {
      setErr(e.message);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/tunnel/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, durationMinutes: durationVal, accessProfile }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '启动公网隧道失败');
      if (data.status) setStatus(data.status);
      setMsg('公网加密隧道已就绪，可用手机扫码访问');
      await loadAll();
    } catch (e) {
      setErr(e.message);
      await loadAll();
    } finally {
      setBusy(false);
    }
  };

  const stopTunnel = async () => {
    if (busy) return;
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      const res = await fetch('/api/tunnel/stop', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '关闭隧道失败');
      if (data.status) setStatus(data.status);
      setMsg(`隧道已关闭${data.revokedCount > 0 ? `，已吊销 ${data.revokedCount} 个会话` : ''}`);
      await loadAll();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const emergencyStop = async () => {
    const ok = await confirmDialog(
      '确认立即执行紧急关停？将强杀底层隧道进程、注销公网域名并踢出全部已连接手机设备。',
      {
        danger: true,
        confirmText: '立即紧急关停',
        testId: 'tunnel-emergency-stop-dialog',
      },
    );
    if (!ok) return;
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      const res = await fetch('/api/tunnel/emergency-stop', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '紧急关停失败');
      if (data.status) setStatus(data.status);
      setMsg(`已紧急关停（吊销 ${data.revokedCount || 0} 个会话，断开 ${data.disconnectedWs || 0} 条连接）`);
      await loadAll();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const kickSession = async (sid) => {
    setErr('');
    try {
      const res = await fetch(`/api/tunnel/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '踢出设备失败');
      setMsg('已踢出该设备会话');
      await loadAll();
    } catch (e) {
      setErr(e.message);
    }
  };

  const clearAuditLog = async () => {
    setErr('');
    try {
      const res = await fetch('/api/tunnel/audit', { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '清空审计记录失败');
      setMsg('已清空审计事件记录（当前实时在线设备数保持不变）');
      await loadAll();
    } catch (e) {
      setErr(e.message);
    }
  };

  const qrResult = useMemo(() => {
    if (status?.state !== 'running' || !status?.publicUrl) return null;
    return generateQrSvg(status.publicUrl, { quietZone: 4 });
  }, [status?.state, status?.publicUrl]);

  if (loading) {
    return (
      <div className="py-6 flex items-center justify-center">
        <RefreshCw size={14} className="animate-spin text-ink-faint" />
      </div>
    );
  }

  const stateKey = status?.state || 'stopped';
  const badge = STATE_BADGE[stateKey] || STATE_BADGE.stopped;
  const readyForTunnel = Boolean(status?.authGate?.readyForTunnel);
  const binAvailable = Boolean(status?.binary?.available);
  const isRunning = stateKey === 'running';
  const isStarting = stateKey === 'starting';
  const liveRemainingSec = isRunning && typeof status?.expiresAt === 'number'
    ? Math.max(0, Math.ceil((status.expiresAt - nowTick) / 1000))
    : null;
  const canStart = !busy && binAvailable && readyForTunnel && (stateKey === 'stopped' || stateKey === 'error');

  return (
    <section className="space-y-3 min-w-0" data-testid="tunnel-section">
      {/* 头部标题与状态 */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <Globe size={14} className="text-accent shrink-0" />
          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">公网加密隧道（手机远程访问）</span>
          <span
            data-testid="tunnel-state-badge"
            className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-1.5 py-0.5 rounded font-body shrink-0 ${badge.cls}`}
          >
            {badge.text}
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
          <span>
            {binAvailable
              ? `cloudflared ${status.binary.source === 'bundled' ? '内置' : '系统'}${status.binary.version ? ` v${status.binary.version}` : ''}`
              : '未检测到 cloudflared'}
          </span>
          <button
            type="button"
            onClick={loadAll}
            className="p-1 rounded hover:bg-canvas-warm text-ink-faint hover:text-ink"
            title="刷新状态"
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      <p className="text-[length:var(--fs-ui)] text-ink-muted font-body leading-relaxed">
        通过内置 Cloudflare 加密隧道直连本机回环端口（无需开启局域网全网卡暴露），支持扫码 HTTPS 访问、单会话踢下线与一键紧急熔断。
      </p>

      {/* 二进制缺失告警 */}
      {!binAvailable && (
        <div className="flex items-start gap-2 text-[length:var(--fs-ui)] cg-tone-err border rounded-lg p-2.5 font-body leading-relaxed">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>未找到内置或系统 PATH 中的 cloudflared 客户端，无法开启公网隧道。</span>
        </div>
      )}

      {/* 强口令前置门槛 */}
      <div className="rounded-lg border border-canvas-deep bg-canvas-warm/50 p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body min-w-0">
            {readyForTunnel
              ? <ShieldCheck size={14} className="text-success shrink-0" />
              : <ShieldAlert size={14} className="text-error shrink-0" />}
            <span className={readyForTunnel ? 'text-ink font-medium' : 'text-error font-medium'}>
              {readyForTunnel ? '已满足公网强口令要求' : '开启前须先设置强口令（≥10 位且含 2 类字符）'}
            </span>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              data-testid="tunnel-gen-password-btn"
              disabled={busy}
              onClick={generateRandomPassword}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink font-body disabled:opacity-50"
            >
              <KeyRound size={14} />
              一键生成强口令
            </button>
            <button
              type="button"
              onClick={() => setPwdOpen((v) => !v)}
              className="px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[1.2] border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft font-body"
            >
              {pwdOpen ? '收起手动输入' : (readyForTunnel ? '修改强口令' : '手动设置')}
            </button>
          </div>
        </div>

        {generatedPwd && (
          <div
            data-testid="tunnel-generated-password-box"
            className="flex items-center justify-between gap-2 flex-wrap rounded-md border cg-tone-warn px-2.5 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body"
          >
            <div className="min-w-0">
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] opacity-85">随机强口令（仅显示这一次，请立即复制）：</div>
              <div className="font-mono font-semibold text-[length:var(--fs-ui)] leading-[1.2] select-all break-all">{generatedPwd}</div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => handleCopy(generatedPwd, 'gen-pwd')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-canvas-deep bg-canvas text-ink text-[length:var(--fs-ui)] leading-[1.2]"
              >
                {copiedKey === 'gen-pwd' ? <Check size={14} /> : <Copy size={14} />}
                {copiedKey === 'gen-pwd' ? '已复制' : '复制'}
              </button>
              <button
                type="button"
                onClick={() => setGeneratedPwd(null)}
                className="px-2 py-1 rounded border border-canvas-deep bg-canvas text-ink-muted text-[length:var(--fs-ui)] leading-[1.2]"
              >
                隐藏
              </button>
            </div>
          </div>
        )}

        {(pwdOpen || !readyForTunnel) && (
          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative flex-1 min-w-[160px]">
              <input
                data-testid="tunnel-strong-password-input"
                type={showManualPwd ? 'text' : 'password'}
                value={manualPwd}
                autoComplete="new-password"
                spellCheck={false}
                onChange={(e) => setManualPwd(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeReactKeydown(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submitManualPassword();
                  }
                }}
                placeholder="输入 10–128 位强口令（字母+数字/符号）"
                className="w-full px-2.5 py-1.5 pr-8 text-[length:var(--fs-ui)] leading-[1.2] font-body border border-canvas-deep rounded-md bg-canvas text-ink focus:outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() => setShowManualPwd((v) => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink"
                title={showManualPwd ? '隐藏' : '显示'}
              >
                {showManualPwd ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
            <button
              type="button"
              data-testid="tunnel-save-password-btn"
              disabled={busy || !manualPwd.trim()}
              onClick={submitManualPassword}
              className="btn-accent px-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body disabled:opacity-50 shrink-0"
            >
              保存强口令
            </button>
          </div>
        )}
      </div>

      {/* 隧道运行态面板（地址 + 离线二维码 + 倒计时 + 关停） */}
      {isRunning && (
        <article
          data-testid="tunnel-running-card"
          className="rounded-lg border border-canvas-deep bg-canvas-warm/40 p-3 space-y-3"
        >
          {status.durationMinutes === null ? (
            <div
              data-testid="tunnel-unlimited-notice"
              className="flex items-start gap-2 text-[length:var(--fs-ui)] cg-tone-warn border rounded-md p-2 font-body leading-relaxed"
            >
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span>已设为不自动关闭（请用完及时手动停止；单次登录会话仍按 24 小时过期需重验）。</span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body">
              <Clock size={14} className="text-accent shrink-0" />
              <span>自动关闭倒计时：</span>
              <span className="font-mono text-ink font-medium">{formatCountdown(liveRemainingSec)}</span>
            </div>
          )}

          {/* 公网 URL + 复制 */}
          <div className="space-y-1">
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">公网 HTTPS 访问地址（绝不含口令）：</div>
            <div className="flex items-center gap-1.5 flex-wrap">
              <code
                data-testid="tunnel-public-url"
                className="flex-1 min-w-0 px-2.5 py-1.5 rounded-md bg-canvas border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-accent break-all select-all"
              >
                {status.publicUrl}
              </code>
              <button
                type="button"
                data-testid="tunnel-copy-url-btn"
                onClick={() => handleCopy(status.publicUrl, 'public-url')}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body shrink-0"
              >
                {copiedKey === 'public-url' ? <Check size={14} /> : <Copy size={14} />}
                {copiedKey === 'public-url' ? '已复制' : '复制地址'}
              </button>
            </div>
          </div>

          {/* 离线纯本地 SVG 二维码 */}
          <div className="flex flex-col items-center gap-1.5 pt-1">
            {qrResult?.ok ? (
              <div
                data-testid="tunnel-qr-code"
                className="p-2 rounded-lg bg-white border border-canvas-deep inline-flex items-center justify-center"
                style={{ width: 176, height: 176, maxWidth: '100%' }}
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox={`0 0 ${qrResult.viewSize} ${qrResult.viewSize}`}
                  shapeRendering="crispEdges"
                  role="img"
                  aria-label="公网隧道访问二维码"
                  className="w-full h-full block"
                >
                  <rect width={qrResult.viewSize} height={qrResult.viewSize} fill="#ffffff" />
                  <path d={qrResult.pathD} fill="#111111" />
                </svg>
              </div>
            ) : (
              <div
                data-testid="tunnel-qr-fallback"
                className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted bg-canvas border border-canvas-deep rounded-md px-3 py-2 font-body"
              >
                <QrCode size={14} className="shrink-0" />
                <span>域名过长超出二维码容量，请直接点击上方「复制地址」发送至手机。</span>
              </div>
            )}
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body text-center">
              纯本地离线生成（零外网请求）· 手机扫码打开后输入强口令登录
            </span>
          </div>

          <footer className="flex items-center gap-2 flex-wrap pt-1">
            <button
              type="button"
              data-testid="tunnel-start-btn"
              disabled
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body opacity-50 cursor-not-allowed"
            >
              <Play size={14} />
              开启公网隧道
            </button>
            <button
              type="button"
              data-testid="tunnel-stop-btn"
              disabled={busy}
              onClick={stopTunnel}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body disabled:opacity-50"
            >
              <Square size={14} />
              关闭隧道
            </button>
            <button
              type="button"
              data-testid="tunnel-emergency-stop-btn"
              disabled={busy}
              onClick={emergencyStop}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-red-600 hover:bg-red-500 text-white text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body disabled:opacity-50"
            >
              <ShieldAlert size={14} />
              紧急关停并踢出全部设备
            </button>
          </footer>
        </article>
      )}

      {/* 启动中允许紧急中止 */}
      {isStarting && (
        <div className="flex items-center justify-between gap-2 flex-wrap rounded-lg border cg-tone-info p-2.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
          <div className="flex items-center gap-2">
            <RefreshCw size={14} className="animate-spin shrink-0" />
            <span>正在建立加密隧道连接（最多等待 30 秒）…</span>
          </div>
          <button
            type="button"
            data-testid="tunnel-emergency-stop-btn"
            onClick={emergencyStop}
            className="px-2.5 py-1 rounded-md bg-red-600 hover:bg-red-500 text-white text-[length:var(--fs-ui)] leading-[1.2]"
          >
            紧急中止
          </button>
        </div>
      )}

      {/* 未运行时展示参数配置与开启按钮 */}
      {!isRunning && !isStarting && (
        <fieldset className="space-y-3 border-0 p-0 m-0 min-w-0">
          {/* 模式切换 */}
          <div className="space-y-1.5">
            <div className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body font-medium">隧道模式</div>
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                data-testid="tunnel-mode-quick"
                onClick={() => setMode('quick')}
                className={`px-2.5 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body border transition-colors ${
                  mode === 'quick' ? 'bg-accent/15 text-accent border-accent/40' : 'border-canvas-deep text-ink-muted hover:text-ink'
                }`}
              >
                快速隧道（零配置临时域名）
              </button>
              <button
                type="button"
                data-testid="tunnel-mode-named"
                onClick={() => setMode('named')}
                className={`px-2.5 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body border transition-colors ${
                  mode === 'named' ? 'bg-accent/15 text-accent border-accent/40' : 'border-canvas-deep text-ink-muted hover:text-ink'
                }`}
              >
                已命名隧道（自有 Cloudflare 域名）
              </button>
            </div>
          </div>

          {/* Named Tunnel 配置卡片 */}
          {mode === 'named' && (
            <div className="rounded-lg border border-canvas-deep bg-canvas-warm/40 p-3 space-y-2">
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">
                自有域名与隧道令牌
                {status?.namedConfig?.configured && (
                  <span className="ml-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-success font-normal">· 已配置（{status.namedConfig.hostname}）</span>
                )}
              </div>
              {status?.namedConfig?.corrupted && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-err border rounded-md p-2 font-body">
                  配置文件 ~/.claude-gui/tunnel-config.json 已损坏；请同时填写新域名与令牌覆盖修复，或点击清除重置。
                </div>
              )}
              <div className="space-y-1.5">
                <input
                  data-testid="tunnel-named-hostname-input"
                  type="text"
                  value={namedHost}
                  spellCheck={false}
                  onChange={(e) => setNamedHost(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeReactKeydown(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void saveNamedConfig();
                    }
                  }}
                  placeholder="例如：chat.example.com"
                  className="w-full px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono border border-canvas-deep rounded-md bg-canvas text-ink focus:outline-none focus:border-accent"
                />
                <div className="relative">
                  <input
                    data-testid="tunnel-named-token-input"
                    type={showNamedToken ? 'text' : 'password'}
                    value={namedToken}
                    autoComplete="new-password"
                    spellCheck={false}
                    onChange={(e) => setNamedToken(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeReactKeydown(e)) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void saveNamedConfig();
                      }
                    }}
                    placeholder={status?.namedConfig?.hasToken ? '留空保持已保存令牌，或输入新令牌覆盖' : '粘贴 Cloudflare Tunnel Token'}
                    className="w-full px-2.5 py-1.5 pr-8 text-[length:var(--fs-ui)] leading-[1.2] font-mono border border-canvas-deep rounded-md bg-canvas text-ink focus:outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    onClick={() => setShowNamedToken((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink"
                  >
                    {showNamedToken ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  data-testid="tunnel-save-named-btn"
                  disabled={busy || !namedHost.trim()}
                  onClick={saveNamedConfig}
                  className="btn-accent px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body disabled:opacity-50"
                >
                  保存配置
                </button>
                {(status?.namedConfig?.configured || status?.namedConfig?.corrupted) && (
                  <button
                    type="button"
                    data-testid="tunnel-clear-named-btn"
                    disabled={busy}
                    onClick={clearNamedConfig}
                    className="px-2.5 py-1 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error hover:bg-canvas-warm font-body"
                  >
                    清除配置
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 自动关闭时长 */}
          <div className="space-y-1.5">
            <div className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body font-medium">自动关闭时长</div>
            <div className="flex items-center gap-1.5 flex-wrap">
              {DURATION_PRESETS.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  data-testid={`tunnel-duration-${p.key}`}
                  onClick={() => setDurationChoice(p.key)}
                  className={`px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body border transition-colors ${
                    durationChoice === p.key
                      ? 'bg-accent/15 text-accent border-accent/40'
                      : 'border-canvas-deep text-ink-muted hover:text-ink'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
            {durationChoice === 'custom' && (
              <div className="flex items-center gap-2 flex-wrap pt-1">
                <input
                  data-testid="tunnel-custom-minutes-input"
                  type="number"
                  min={1}
                  max={525600}
                  value={customMinutes}
                  onChange={(e) => setCustomMinutes(e.target.value)}
                  className="w-28 px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono border border-canvas-deep rounded-md bg-canvas text-ink"
                />
                <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">分钟（1–525600，最长 365 天）</span>
              </div>
            )}
            {durationChoice === 'unlimited' && (
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
                选不限时长后不会自动关闭，请用完手动停止；单次登录会话仍固定 24 小时后需重新验证口令。
              </div>
            )}
          </div>

          {/* 权限范围 */}
          <div className="space-y-1.5">
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body font-medium">公网访问权限范围</div>
            <div className="space-y-1.5">
              {PROFILE_OPTIONS.map((opt) => (
                <label
                  key={opt.value}
                  className={`flex items-start gap-2 p-2 rounded-md border cursor-pointer transition-colors ${
                    accessProfile === opt.value
                      ? 'border-accent/45 bg-accent/5'
                      : 'border-canvas-deep hover:bg-canvas-warm/40'
                  }`}
                >
                  <input
                    type="radio"
                    name="tunnel-access-profile"
                    data-testid={`tunnel-profile-${opt.value}`}
                    checked={accessProfile === opt.value}
                    onChange={() => setAccessProfile(opt.value)}
                    className="mt-0.5 shrink-0"
                  />
                  <div className="min-w-0">
                    <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">{opt.label}</div>
                    <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-relaxed">{opt.desc}</div>
                  </div>
                </label>
              ))}
            </div>
          </div>

          {/* 开启按钮 */}
          <footer className="flex items-center gap-2 flex-wrap pt-1">
            <button
              type="button"
              data-testid="tunnel-start-btn"
              disabled={!canStart}
              onClick={startTunnel}
              className="btn-accent inline-flex items-center gap-1.5 px-3.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body disabled:opacity-50"
            >
              <Play size={14} />
              开启公网隧道
            </button>
          </footer>
        </fieldset>
      )}

      {/* 状态错误与反馈 */}
      {status?.lastError && (
        <div className="flex items-start gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-err border rounded-md p-2 font-body break-all">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>上次隧道错误：{status.lastError}</span>
        </div>
      )}
      {err && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body break-all">{err}</div>}
      {msg && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-success font-body">{msg}</div>}

      {/* 活跃远端会话 */}
      <div className="rounded-lg border border-canvas-deep p-2.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">
            <Smartphone size={14} className="text-ink-muted shrink-0" />
            <span>活跃公网设备（{sessions.length}）</span>
          </div>
        </div>
        {sessions.length === 0 ? (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">当前没有已登录的公网设备</div>
        ) : (
          <div className="divide-y divide-canvas-deep/60">
            {sessions.map((s) => (
              <div key={s.sid} className="py-1.5 flex items-center justify-between gap-2 flex-wrap">
                <div className="min-w-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
                  <div className="text-ink font-medium truncate">
                    {s.uaSummary || '远端设备'} · <span className="font-mono">{s.maskedIp || '***'}</span>
                  </div>
                  <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">
                    策略 {s.scope} · 最近活跃 {formatTime(s.lastSeenAt)} · 过期 {formatTime(s.expiresAt)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => kickSession(s.sid)}
                  className="px-2 py-0.5 rounded border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-error hover:bg-canvas-warm shrink-0"
                >
                  踢下线
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 纯内存审计日志 */}
      <div className="rounded-lg border border-canvas-deep p-2.5 space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setAuditOpen((v) => !v)}
            className="inline-flex items-center gap-1 text-[length:var(--fs-ui)] leading-[1.2] font-medium text-ink font-body"
          >
            {auditOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <span>纯内存访问审计（{audit?.events?.length || 0} / {audit?.limit || 200}）</span>
          </button>
          <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body flex-wrap">
            <span>在线 {audit?.stats?.activeSessions ?? status?.stats?.activeSessions ?? 0}</span>
            <span>成功 {audit?.stats?.authSuccessCount ?? 0}</span>
            <span>失败 {audit?.stats?.authFailureCount ?? 0}</span>
            <span>拦截 {audit?.stats?.blockedLocalOnlyCount ?? 0}</span>
            <button
              type="button"
              data-testid="tunnel-clear-audit-btn"
              onClick={clearAuditLog}
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-canvas-deep hover:bg-canvas-warm text-ink-muted hover:text-ink"
            >
              <Trash2 size={14} />
              清空审计
            </button>
          </div>
        </div>
        {auditOpen && (
          <div className="max-h-48 overflow-y-auto divide-y divide-canvas-deep/50 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
            {(!audit?.events || audit.events.length === 0) ? (
              <div className="py-2 text-ink-faint">暂无审计事件</div>
            ) : (
              audit.events.map((ev) => (
                <div key={ev.id} className="py-1 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-mono text-accent">{ev.event}</span>
                    <span className="text-ink-faint ml-1.5">[{ev.source}]</span>
                    {ev.maskedIp && <span className="font-mono text-ink-muted ml-1.5">{ev.maskedIp}</span>}
                    {ev.detail && <div className="text-ink-muted break-all">{ev.detail}</div>}
                  </div>
                  <span className="text-ink-faint shrink-0 font-mono">{formatTime(ev.ts)}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </section>
  );
}
