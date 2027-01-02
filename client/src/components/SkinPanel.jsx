// r11-③:皮肤 UI —— 主题弹层「皮肤」段(入口落位再修订版:选择器+管理入口都在
// 弹层内,导入/生成器弹独立对话框)。gallery 网格(试穿/应用/删除 confirmDialog)、
// zip + 三件套粘贴 + dsh JSON 三条导入通道、AI 提示词生成器、「开发者皮肤(本机)」
// 总开关(默认关,首次启用 confirmDialog 明示权限;永无分享/市场入口)。
// 模态红线:flex 列三段(禁 sticky footer)、confirmDialog(Tauri 禁原生 confirm)。
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Palette, Copy, Trash2, X, Sparkles, Check } from './Icon.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { copyText } from '../utils/clipboard.js';
import { isImeKeydown } from '../utils/imeGuard.js';
import {
  activateSkin, deactivateSkin, getSkinState, subscribeSkin, getSkinVersion,
  devSkinsEnabled, setDevSkinsEnabled, SKIN_TOKENS_CLIENT, SKIN_TOKENS_REJECTED_CLIENT,
  BUILTIN_SKINS, ensureBuiltinSkinsLoaded,
} from '../utils/skins.js';
import { useStore } from '../stores/sessionStore.js';
import { ICON_SEMANTICS } from '../utils/iconOverrides.js';
import { SKIN_ANCHORS } from '../utils/skinAnchors.js';
import { buildSkinPrompt } from '../utils/skinPrompt.js';
import {
  planDirectoryImport,
  validateArchiveFile,
  validateDirTask,
  summarizeBatchResults,
  partitionDroppedSkinFiles,
} from '../utils/skinBatchImport.js';


const inputCls = 'w-full bg-canvas-warm border border-canvas-deep rounded-md px-2.5 py-1.5 text-[0.8125rem] text-ink font-body focus:outline-none focus:border-accent/50';
const taCls = `${inputCls} font-mono text-[0.75rem] resize-y min-h-[72px]`;

// r43 文件夹导入:特性检测(老 iOS Safari 等无 webkitdirectory,则不渲染该入口)。
const CAN_PICK_DIR = typeof document !== 'undefined' && 'webkitdirectory' in document.createElement('input');
// base64 走 FileReader 的 data URL(不手写分块 btoa):结果形如 data:<mime>;base64,<payload>。
function fileToB64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(fr.error || new Error('文件读取失败'));
    fr.readAsDataURL(file);
  });
}

// 首次启用开发者皮肤的确认(总开关默认关;公开版同门槛同警示)。
async function ensureDevSkins() {
  if (devSkinsEnabled()) return true;
  const ok = await confirmDialog(
    '启用「开发者皮肤(本机)」：允许自定义皮肤的扩展样式与脚本（skin.css / client.js）运行。脚本拥有页面全部权限，可读取界面上的一切内容，请只导入你自己编写或完全信任的皮肤。仅本机生效。',
    { danger: true, confirmText: '我明白,启用' },
  );
  if (ok) setDevSkinsEnabled(true);
  return ok;
}

// r40:T2 装载失败原因可见化 —— 修前 activateSkin 返回的 { loaded:false, reason } 在
// 卡片路径被整个丢掉,用户看到的是「点了没反应」。纯映射(单测直取跑矩阵),返回
// null = 不提示:成功不提示,superseded(已被用户随后的另一次激活取代)不提示。
function t2FailureText(t2) {
  if (!t2 || t2.loaded) return null;
  if (t2.reason === 'remote_disabled') return '远程/公网访问模式下已强制禁用开发者皮肤脚本，仅应用纯配色样式。';
  if (t2.reason === 'disabled') return '皮肤的样式与脚本未载入：需先开启下方「开发者皮肤(本机)」开关。配色变量部分已应用。';
  if (t2.reason === 'script_rejected') return `皮肤的 client.js 未通过安全校验，脚本未载入（命中：${(t2.hits || []).join('、')}）。样式与配色部分已应用。`;
  if (t2.reason === 'superseded') return null;
  return `皮肤的样式与脚本未载入（${t2.reason || '未知原因'}）。样式与配色部分已应用。`;
}
// 提示形态照抄本仓既有通知式用法:confirmDialog(文案, { confirmText: '知道了' })。
async function reportT2Failure(t2) {
  const text = t2FailureText(t2);
  if (text) await confirmDialog(text, { confirmText: '知道了' });
}

function SkinCard({ row, active, onChanged, isRemote = false }) {
  // r28:内置皮肤不再混入本网格(独立 gallery 区块,见 BuiltinGallery),这里只渲染
  // 服务端用户皮肤,删除按钮安全(DELETE /api/skins/<id> 不会打到 builtin- id)。
  const apply = async (tryOn) => {
    if (row.manifest?.tier === 2) {
      if (isRemote) {
        await confirmDialog('远程/公网访问模式下已强制禁用开发者皮肤脚本，仅支持切换纯配色皮肤。', { confirmText: '知道了' });
        return;
      }
      if (!(await ensureDevSkins())) return;
    }
    const { t2 } = await activateSkin(row, { tryOn }) || {};
    onChanged?.();
    await reportT2Failure(t2);
  };
  const remove = async () => {
    if (isRemote) return;
    const ok = await confirmDialog(`删除皮肤「${row.name}」？文件将从本机皮肤库移除。`, { danger: true, confirmText: '删除' });
    if (!ok) return;
    try { await fetch(`/api/skins/${row.id}`, { method: 'DELETE' }); } catch {}
    if (getSkinState().id === row.id) deactivateSkin();
    onChanged?.(true);
  };
  const disableApply = isRemote && row.manifest?.tier === 2;
  return (
    <div className={`rounded-panel border p-2 flex flex-col gap-1.5 ${active ? 'border-accent/60 bg-accent-subtle/40' : 'border-canvas-deep bg-canvas-warm/50'}`}>
      <div className="flex items-center gap-1.5 min-w-0">
        {row.preview
          ? <img src={row.preview} alt="" className="w-7 h-7 rounded object-cover shrink-0" />
          : <span className="w-7 h-7 rounded shrink-0 border border-canvas-deep" style={{ background: swatchOf(row) }} />}
        <span className="text-[0.75rem] text-ink font-body truncate flex-1" title={row.name}>{row.name}</span>
        {active && <Check size={14} className="text-accent shrink-0" />}
      </div>
      <div className="flex items-center gap-1 text-[0.75rem] font-body">
        <span className="text-ink-faint mr-auto">{row.manifest?.tier === 2 ? '特效皮肤' : '配色皮肤'}</span>
        {disableApply ? (
          <span className="text-ink-ghost">远程已禁用脚本</span>
        ) : (
          <>
            <button type="button" onClick={() => apply(true)} className="px-1.5 py-0.5 rounded hover:bg-canvas-deep/60 text-ink-soft" title="试穿(不保存,刷新即回)">试穿</button>
            <button type="button" onClick={() => apply(false)} className="px-1.5 py-0.5 rounded hover:bg-canvas-deep/60 text-accent" title="应用并记住">应用</button>
          </>
        )}
        {!isRemote && (
          <button type="button" onClick={remove} className="p-0.5 rounded hover:bg-canvas-deep/60" title="删除">
            <Trash2 size={14} className="text-ink-faint" />
          </button>
        )}
      </div>
    </div>
  );
}
// 无预览图时的色板:取 manifest 强调/画布色拼渐变。
function swatchOf(row) {
  const m = row.manifest || {};
  const a = m.light?.vars?.['--color-accent'] || m.dark?.vars?.['--color-accent'] || m.shared?.vars?.['--color-accent'] || 'var(--color-accent)';
  const c = m.light?.vars?.['--color-canvas'] || m.dark?.vars?.['--color-canvas'] || 'var(--color-canvas-warm)';
  return `linear-gradient(135deg, ${c} 55%, ${a} 55%)`;
}

// r28:内置 gallery 卡片 —— 名称 + tagline/description + 应用/试穿,无删除(不在服务端库)。
// 三套全是 T2,遵守「开发者皮肤(本机)」总开关:关闭时只显示提示,不提供应用/试穿。
function BuiltinSkinCard({ row, active, devOn }) {
  const m = row.manifest || {};
  const tagline = m.tagline || m.description || '';
  const apply = async (tryOn) => {
    if (!devSkinsEnabled()) return; // 双保险:按钮已按 devOn 门控,这里再挡一次直调
    const { t2 } = await activateSkin(row, { tryOn }) || {};
    await reportT2Failure(t2);
  };
  return (
    <div className={`rounded-panel border p-2 flex flex-col gap-1.5 ${active ? 'border-accent/60 bg-accent-subtle/40' : 'border-canvas-deep bg-canvas-warm/50'}`}>
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="w-7 h-7 rounded shrink-0 border border-canvas-deep" style={{ background: swatchOf(row) }} />
        <span className="text-[0.75rem] text-ink font-body truncate flex-1" title={row.name}>{row.name}</span>
        {active && <Check size={14} className="text-accent shrink-0" />}
      </div>
      {tagline && <div className="text-[0.75rem] text-ink-faint font-body leading-snug line-clamp-2" title={tagline}>{tagline}</div>}
      <div className="flex items-center gap-1 text-[0.75rem] font-body">
        <span className="text-ink-faint mr-auto shrink-0 whitespace-nowrap">内置</span>
        {devOn ? (
          <>
            <button type="button" onClick={() => apply(true)} className="px-1.5 py-0.5 rounded hover:bg-canvas-deep/60 text-ink-soft" title="试穿(不保存,刷新即回)">试穿</button>
            <button type="button" onClick={() => apply(false)} className="px-1.5 py-0.5 rounded hover:bg-canvas-deep/60 text-accent" title="应用并记住">应用</button>
          </>
        ) : (
          <span className="text-ink-ghost">开启下方开发者皮肤开关后可应用</span>
        )}
      </div>
    </div>
  );
}

// r26-D10(契约 C-D10):dsw 框自动识别——粘贴内容 JSON.parse 后 format === 'cgui-skin/1'
// 则走 import-inline 的 kind:'skinjson' 通道(纯文本 T1 skin.json 导入;引用资产服务端必
// asset_missing,纯 vars/home.greeting 形态可通过),否则按 dsh 主题 JSON 走 'dsw'。
function detectInlineKind(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.format === 'cgui-skin/1') {
      return 'skinjson';
    }
  } catch {}
  return 'dsw';
}

// ── 导入/生成器对话框(独立 portal 模态;flex 列三段,禁 sticky) ──
// p2-2:portal 落 document.body(在主题弹层 wrapRef 之外)→ 根节点带
// data-cgui-skin-dialog 标记,弹层的外点/Esc 判定据此让位;对话框自管 Esc
// (capture+stopPropagation,不惊动会话级 Esc 监听)。全部按钮 type="button"
// (防将来被嵌进 form 时隐式 submit,同 ChatInput 既有口径)。
function SkinManagerDialog({ onClose, onChanged }) {
  const fileRef = useRef(null);
  const dirRef = useRef(null);
  const abortCtrlRef = useRef(null);
  const mountedRef = useRef(true);

  const handleClose = useCallback(() => {
    abortCtrlRef.current?.abort();
    abortCtrlRef.current = null;
    onClose();
  }, [onClose]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortCtrlRef.current?.abort();
      abortCtrlRef.current = null;
    };
  }, []);

  useEffect(() => {
    const onEsc = (e) => {
      if (isImeKeydown(e)) return;
      if (e.key !== 'Escape') return;
      if (document.querySelector('[data-cgui-confirm]')) return;
      e.stopPropagation();
      handleClose();
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [handleClose]);
  const [tab, setTab] = useState('prompt'); // prompt | dsw | trio
  const [name, setName] = useState('');
  const [css, setCss] = useState('');
  const [js, setJs] = useState('');
  const [a11y, setA11y] = useState('');
  const [dsw, setDsw] = useState('');
  const [notice, setNotice] = useState(null); // {ok, tone?, text}
  const [progress, setProgress] = useState(null); // {current, total, label} | null
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const [busy, setBusy] = useState(false);

  const cancelBatch = () => {
    abortCtrlRef.current?.abort();
  };

  const report = (d, fallback) => {
    const warn = (d.warnings || []).map((w) => w.message).join('；');
    setNotice({
      ok: !d.error,
      tone: d.error ? 'error' : 'ok',
      text: d.error ? (d.message || fallback) : `已导入「${d.name}」${warn ? `。提示：${warn}` : ''}`,
    });
  };

  // r359: 串行批量导入执行器（支持中途取消与关窗/卸载中止在途请求；单包失败不阻断后续，结束后汇总成功/失败明细；任一成功即刷新列表）
  const runSkinBatch = async (tasks, { ignoredNames = [] } = {}) => {
    if (!Array.isArray(tasks) || tasks.length === 0) return;
    abortCtrlRef.current?.abort();
    const ctrl = new AbortController();
    abortCtrlRef.current = ctrl;
    const { signal } = ctrl;
    const isStopped = () => signal.aborted || !mountedRef.current;

    setBusy(true);
    setNotice(null);
    setProgress(null);
    const results = [];
    try {
      for (let i = 0; i < tasks.length; i += 1) {
        if (isStopped()) break;
        const task = tasks[i];
        setProgress({ current: i + 1, total: tasks.length, label: task.label });
        if (task.kind === 'archive') {
          const reject = await validateArchiveFile(task.file);
          if (isStopped()) break;
          if (reject) {
            results.push({ ok: false, label: task.label, error: reject });
            continue;
          }
          try {
            const r = await fetch('/api/skins/import', {
              method: 'POST',
              headers: { 'x-upload-name': encodeURIComponent(task.file.name) },
              body: task.file,
              signal,
            });
            if (isStopped()) break;
            let d = {};
            try { d = await r.json(); } catch {}
            if (isStopped()) break;
            if (r.ok && !d.error) {
              const warningsText = (d.warnings || []).map((w) => w.message).filter(Boolean).join('；');
              results.push({ ok: true, label: task.label, name: d.name || task.label, warningsText });
            } else {
              results.push({ ok: false, label: task.label, error: d.message || d.error || `HTTP ${r.status}` });
            }
          } catch (e) {
            if (isStopped() || e?.name === 'AbortError') break;
            results.push({ ok: false, label: task.label, error: e?.message || '网络异常' });
          }
        } else if (task.kind === 'dir') {
          const reject = validateDirTask(task);
          if (reject) {
            results.push({ ok: false, label: task.label, error: reject });
            continue;
          }
          try {
            const files = [];
            for (const e of task.entries) {
              if (isStopped()) break;
              files.push({ path: e.path, dataB64: await fileToB64(e.f) });
            }
            if (isStopped()) break;
            const r = await fetch('/api/skins/import-dir', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: task.name, files }),
              signal,
            });
            if (isStopped()) break;
            let d = {};
            try { d = await r.json(); } catch {}
            if (isStopped()) break;
            if (r.ok && !d.error) {
              const warningsText = (d.warnings || []).map((w) => w.message).filter(Boolean).join('；');
              results.push({ ok: true, label: task.label, name: d.name || task.label, warningsText });
            } else {
              results.push({ ok: false, label: task.label, error: d.message || d.error || `HTTP ${r.status}` });
            }
          } catch (e) {
            if (isStopped() || e?.name === 'AbortError') break;
            results.push({ ok: false, label: task.label, error: e?.message || '读取或上传失败' });
          }
        }
      }
    } finally {
      if (abortCtrlRef.current === ctrl) abortCtrlRef.current = null;
      if (mountedRef.current) {
        setProgress(null);
        setBusy(false);
      }
    }
    const succeededCount = results.filter((r) => r && r.ok).length;
    if (succeededCount > 0) onChanged?.();
    if (!mountedRef.current) return;
    if (signal.aborted) {
      setNotice({
        ok: succeededCount > 0,
        tone: succeededCount > 0 ? 'partial' : 'error',
        text: succeededCount > 0 ? `已取消批量导入（此前已成功导入 ${succeededCount} 个）。` : '已取消批量导入。',
      });
      return;
    }
    const summary = summarizeBatchResults(results, { ignoredNames });
    setNotice({ ok: summary.ok, tone: summary.tone, text: summary.text });
  };

  const importArchives = async (fileList, ignoredNames = []) => {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    const tasks = files.map((file) => ({ kind: 'archive', label: file.name, file }));
    await runSkinBatch(tasks, { ignoredNames });
  };

  // r43 + r359 文件夹导入: 智能识别单皮肤目录与多皮肤父目录（多子目录含 skin.json 或多归档文件）
  const importDir = async (fileList) => {
    const { tasks, error } = planDirectoryImport(fileList);
    if (error) {
      setNotice({ ok: false, tone: 'error', text: error });
      return;
    }
    if (!tasks.length) return;
    await runSkinBatch(tasks);
  };

  const handleDragEnter = (e) => {
    const types = Array.from(e.dataTransfer?.types || []);
    if (types.length > 0 && !types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    dragDepthRef.current += 1;
    setDragActive(true);
  };
  const handleDragOver = (e) => {
    const types = Array.from(e.dataTransfer?.types || []);
    if (types.length > 0 && !types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = busy ? 'none' : 'copy';
    if (busy) {
      if (dragActive) setDragActive(false);
      return;
    }
    if (!dragActive) setDragActive(true);
  };
  const handleDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  };
  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragActive(false);
    if (busy) return;
    const { archives, ignored } = partitionDroppedSkinFiles(e.dataTransfer?.files);
    if (!archives.length) {
      if (ignored.length > 0) {
        const names = ignored.slice(0, 3).map((f) => f.name).join('、');
        setNotice({
          ok: false,
          tone: 'error',
          text: `仅支持拖入 .zip 或 .cguiskin 皮肤包，已忽略 ${ignored.length} 个不支持的文件（${names}${ignored.length > 3 ? ' 等' : ''}）。`,
        });
      }
      return;
    }
    void importArchives(archives, ignored.map((f) => f.name));
  };
  const tryOnTrio = async () => {
    if (!(await ensureDevSkins())) return;
    const texts = { 'skin.css': css, 'client.js': js, 'a11y.css': a11y };
    const manifest = { format: 'cgui-skin/1', name: name.trim() || '粘贴试穿', tier: 2 };
    for (const [f, t] of Object.entries(texts)) { if (t.trim()) manifest[f.replace('.', '_')] = f; }
    const { t2 } = await activateSkin({ id: 'builtin-tryon', manifest, t2Texts: texts }, { tryOn: true }) || {};
    // p2-1:装载结果不再静默吞——脚本被静态校验拒载时如实报出(样式部分已生效)。
    if (t2 && !t2.loaded && t2.reason === 'script_rejected') {
      setNotice({ ok: false, text: `client.js 含被禁止的调用,未载入:${(t2.hits || []).join('、')}(样式部分已试穿)` });
      return;
    }
    setNotice({ ok: true, text: '已试穿(未保存;刷新或点停用即回)。满意后点「保存为皮肤」。' });
  };
  const saveInline = async (kind) => {
    setBusy(true); setNotice(null);
    try {
      let body;
      if (kind === 'trio') {
        body = { kind, name, css, js, a11y };
      } else if (detectInlineKind(dsw) === 'skinjson') {
        // r26-D10(契约 C-D10):dsw 框内容是 cgui-skin/1 skin.json → kind:'skinjson' 通道
        body = { kind: 'skinjson', name, skinJson: dsw };
      } else {
        body = { kind, name, dswJson: dsw };
      }
      const r = await fetch('/api/skins/import-inline', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const d = await r.json();
      report(d, '保存失败');
      if (r.ok) onChanged?.();
    } catch (e) { setNotice({ ok: false, text: `保存失败:${e.message}` }); }
    setBusy(false);
  };
  // r43①:提示词全文在页面内直接可读(复制按钮下方只读展示区),与复制同一份文本。
  const promptText = useMemo(() => buildSkinPrompt(), []);
  const copyPrompt = async () => {
    await copyText(promptText);
    setNotice({ ok: true, text: '提示词已复制。粘贴给任意 AI，产出 .cguiskin / .zip 皮肤包或文件夹后回来导入即可。' });
  };

  const showDragActive = dragActive && !busy;

  return createPortal(
    <div data-cgui-skin-dialog className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/40 backdrop-blur-soft animate-fade-in" onClick={handleClose}>
      <div
        data-testid="skin-drop-zone"
        data-drag-active={showDragActive ? 'true' : undefined}
        className={`glass-popover rounded-panel w-[560px] max-w-[calc(var(--app-w,100%)-2rem)] max-h-[calc(var(--app-h,100%)-6rem)] flex flex-col animate-glass-rise transition-shadow border ${showDragActive ? 'border-accent/60 ring-2 ring-accent/60' : 'border-transparent'}`}
        onClick={(e) => e.stopPropagation()}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* 头(shrink-0) */}
        <div className="shrink-0 px-4 py-3 border-b border-canvas-deep/60 flex items-center gap-2">
          <Palette size={14} className="text-accent" />
          <span className="text-[0.8125rem] font-medium text-ink font-body flex-1">导入皮肤 / AI 生成</span>
          <button type="button" onClick={handleClose} className="p-1 rounded hover:bg-canvas-deep/60"><X size={14} className="text-ink-faint" /></button>
        </div>
        {/* 正文(flex-1 滚动) */}
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-3">
          {showDragActive && (
            <div data-testid="skin-drop-hint" className="px-3 py-2 rounded-md border border-dashed border-accent/60 bg-accent-subtle/40 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-accent font-body text-center">
              松开鼠标即可批量导入 .zip / .cguiskin 皮肤包
            </div>
          )}
          <div className="flex items-center gap-1 p-0.5 rounded-panel bg-canvas-warm text-[0.75rem] font-body">
            {[['prompt', 'AI 皮肤提示词'], ['dsw', '粘贴皮肤配置'], ['trio', '粘贴样式与脚本']].map(([id, label]) => (
              <button type="button" key={id} onClick={() => { setTab(id); setNotice(null); }}
                className={`flex-1 py-1.5 rounded-md transition-colors ${tab === id ? 'bg-accent text-on-accent' : 'text-ink-muted hover:text-ink'}`}>
                {label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button type="button" onClick={() => fileRef.current?.click()} disabled={busy}
              className="btn-accent px-3 py-1.5 text-[0.8125rem] font-body disabled:opacity-40">导入 zip / .cguiskin…</button>
            <input ref={fileRef} type="file" accept=".zip,.cguiskin" multiple className="hidden"
              onChange={(e) => { importArchives(e.target.files); e.target.value = ''; }} />
            {CAN_PICK_DIR && (
              <>
                <button type="button" onClick={() => dirRef.current?.click()} disabled={busy}
                  className="px-3 py-1.5 text-[0.8125rem] font-body rounded-md border border-canvas-deep hover:bg-canvas-warm text-ink-soft disabled:opacity-40">导入文件夹…</button>
                <input ref={dirRef} type="file" webkitdirectory="" directory="" multiple className="hidden"
                  onChange={(e) => { importDir(e.target.files); e.target.value = ''; }} />
              </>
            )}
            <span className="text-[0.75rem] text-ink-faint font-body">支持单选/多选 .zip / .cguiskin、单/多皮肤文件夹或直接拖拽皮肤包到此弹窗（单包 ≤30MB）。导入素材版权由使用者自行负责，仅限个人使用。</span>
          </div>
          {progress && (
            <div data-testid="skin-import-progress" className="text-[length:var(--fs-meta)] leading-[1.4] font-body px-2.5 py-1.5 rounded-md bg-canvas-warm border border-canvas-deep text-ink-soft flex items-center gap-2">
              <span className="flex-1 min-w-0 truncate">正在导入 {progress.current}/{progress.total}：{progress.label}…</span>
              <button
                type="button"
                data-testid="skin-import-cancel"
                onClick={cancelBatch}
                className="shrink-0 px-2 py-0.5 rounded border border-canvas-deep hover:bg-canvas-deep/60 text-ink-muted hover:text-ink transition-colors"
              >
                取消
              </button>
            </div>
          )}
          {tab !== 'prompt' && (
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40}
              placeholder="皮肤名称(保存必填,≤40 字)" className={inputCls} />
          )}
          {tab === 'trio' && (
            <>
              <div className="text-[0.75rem] text-ink-faint font-body">
                高级扩展：直接粘贴自定义样式与脚本。样式请只用 [data-cgui=…] 锚点选择器；client.js 禁网络/eval 类调用（静态校验），须注册 window.__cguiSkinDispose 卸载器。
              </div>
              <textarea value={css} onChange={(e) => setCss(e.target.value)} placeholder="skin.css" className={taCls} />
              <textarea value={js} onChange={(e) => setJs(e.target.value)} placeholder="client.js" className={taCls} />
              <textarea value={a11y} onChange={(e) => setA11y(e.target.value)} placeholder="a11y.css(可选)" className={taCls} />
            </>
          )}
          {tab === 'dsw' && (
            <>
              <div className="text-[0.75rem] text-ink-faint font-body">
                粘贴 cgui-skin/1 skin.json（纯配色配置，自动识别）或兼容的 dsh theme-gallery JSON（--dsw-* 变量，可确证项自动映射为 cgui token，不可映射项在导入结果中列出）。dsh skin-gallery 的 JS bundle 绑定 dsh 页面结构，不可直用——请按锚点清单改写为样式与脚本。
              </div>
              <textarea value={dsw} onChange={(e) => setDsw(e.target.value)} placeholder='粘贴 dsh 主题 JSON 或 cgui-skin/1 skin.json' className={`${taCls} min-h-[140px]`} />
            </>
          )}
          {tab === 'prompt' && (
            <div className="text-[0.75rem] text-ink-soft font-body leading-relaxed space-y-2">
              <p>一键生成完整提示词（内置变量白名单 {SKIN_TOKENS_CLIENT.length - SKIN_TOKENS_REJECTED_CLIENT.length} 项、图标语义名 {Object.keys(ICON_SEMANTICS).length} 项、页面锚点 {SKIN_ANCHORS.length} 项、skin.json 骨架、明暗规范与 {'{name}'} 说明），复制给任意 AI 即可产出可手动导入的 .cguiskin / .zip 皮肤包。</p>
              <button type="button" onClick={copyPrompt} className="btn-accent px-3 py-1.5 text-[0.8125rem] font-body flex items-center gap-1.5">
                <Copy size={14} /> 复制完整提示词
              </button>
              {/* 全文只读展示:不想复制走的人可以直接在这里读完整提示词 */}
              <pre className="bg-canvas-warm border border-canvas-deep rounded-md px-2.5 py-2 font-mono text-[0.75rem] text-ink-soft max-h-[260px] overflow-y-auto whitespace-pre-wrap break-words">{promptText}</pre>
            </div>
          )}
          {notice && (
            <div
              data-testid="skin-import-notice"
              className={`text-[0.75rem] font-body px-2.5 py-1.5 rounded-md break-words ${
                notice.tone === 'partial'
                  ? 'cg-tone-warn border'
                  : notice.ok
                    ? 'bg-accent-subtle/50 text-ink-soft'
                    : 'bg-error-subtle text-error'
              }`}
            >
              {notice.text}
            </div>
          )}
        </div>
        {/* 底操作条(shrink-0,flex 列第三段) */}
        {tab !== 'prompt' && (
          <div className="shrink-0 px-4 py-2.5 border-t border-canvas-deep/60 flex items-center gap-2">
            {tab === 'trio' && (
              <button type="button" onClick={tryOnTrio} disabled={busy || (!css.trim() && !js.trim() && !a11y.trim())}
                className="px-3 py-1.5 text-[0.8125rem] font-body rounded-md border border-canvas-deep hover:bg-canvas-warm text-ink-soft disabled:opacity-40">
                试穿(不落盘)
              </button>
            )}
            <div className="flex-1" />
            <button
              type="button"
              onClick={() => saveInline(tab)}
              disabled={busy || !name.trim() || (tab === 'trio' ? (!css.trim() && !js.trim() && !a11y.trim()) : !dsw.trim())}
              className="btn-accent px-3.5 py-1.5 text-[0.8125rem] font-body disabled:opacity-40">
              保存为皮肤
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

// ── 主题弹层「皮肤」段 ─────────────────────────────────────────
export function SkinSection() {
  useSyncExternalStore(subscribeSkin, getSkinVersion, getSkinVersion);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isRemote = !remoteAuth?.resolved || remoteAuth?.isLocal !== true;
  const showRemoteNotice = remoteAuth?.resolved === true && remoteAuth?.isLocal !== true;
  const [installed, setInstalled] = useState([]);
  const [builtinRows, setBuiltinRows] = useState(() => [...BUILTIN_SKINS]);
  const [managerOpen, setManagerOpen] = useState(false);
  const [devOn, setDevOn] = useState(() => devSkinsEnabled());
  const activeId = getSkinState().id;

  const refresh = async () => {
    try {
      const r = await fetch('/api/skins');
      if (r.ok) {
        const d = await r.json();
        setInstalled(Array.isArray(d.skins) ? d.skins : []);
      } else {
        setInstalled([]);
      }
    } catch { setInstalled([]); }
  };
  useEffect(() => {
    void refresh();
  }, []);
  useEffect(() => {
    let alive = true;
    ensureBuiltinSkinsLoaded(() => import('../builtin-skins/registry.js')).then((rows) => {
      if (alive && Array.isArray(rows)) setBuiltinRows([...rows]);
    });
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    setDevOn(devSkinsEnabled());
    if (isRemote) setManagerOpen(false);
  }, [isRemote]);

  const toggleDev = async () => {
    if (isRemote) return;
    if (!devOn) { if (!(await ensureDevSkins())) return; }
    else setDevSkinsEnabled(false);
    setDevOn(devSkinsEnabled());
  };

  const rows = installed; // r42:导入皮肤与内置卡合并渲染进同一个 2 列网格(见下),避免各留孤行
  return (
    <div className="space-y-1.5" data-cgui-skin-section>
      <div className="flex items-center gap-2">
        <Sparkles size={14} className="text-ink-muted" />
        <span className="text-[0.75rem] text-ink font-body font-medium flex-1">皮肤</span>
        {activeId && (
          <button type="button" onClick={() => deactivateSkin()} className="text-[0.75rem] text-ink-faint hover:text-ink font-body">停用</button>
        )}
        <button
          type="button"
          disabled={isRemote}
          title={isRemote ? '远程/公网访问禁止向服务端导入皮肤' : '导入 / AI 生成皮肤'}
          onClick={() => { if (!isRemote) setManagerOpen(true); }}
          className="text-[0.75rem] text-accent font-body disabled:opacity-40 disabled:cursor-not-allowed"
        >
          导入 / AI 生成…
        </button>
      </div>
      {showRemoteNotice && (
        <div data-testid="skin-remote-disabled-notice" className="text-[0.75rem] rounded-md border cg-tone-warn px-2.5 py-1.5 font-body leading-snug">
          远程/公网访问已强制禁用开发者皮肤脚本（T2）与服务端皮肤安装/删除操作，仅可在本浏览器切换纯配色外观。
        </div>
      )}
      <div className="space-y-1.5" data-cgui-builtin-gallery>
        {builtinRows.length > 0 && (
          <div className="text-[0.75rem] text-ink-faint font-body">内置皮肤</div>
        )}
        <div className="grid grid-cols-2 gap-1.5">
          {builtinRows.map((row) => (
            <BuiltinSkinCard key={row.id} row={row} active={activeId === row.id} devOn={!isRemote && devOn} />
          ))}
          {rows.map((row) => (
            <SkinCard key={row.id} row={row} active={activeId === row.id} isRemote={isRemote}
              onChanged={(removed) => { if (removed) refresh(); }} />
          ))}
        </div>
      </div>
      <label className={`flex items-center gap-2 pt-0.5 select-none ${isRemote ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}>
        <input type="checkbox" checked={!isRemote && devOn} disabled={isRemote} onChange={toggleDev} className="accent-[var(--color-accent)]" />
        <span className="text-[0.75rem] text-ink-faint font-body">
          {isRemote
            ? '开发者皮肤(本机)——远程/公网访问已强制禁用脚本执行。'
            : '开发者皮肤(本机)——允许带扩展样式与脚本的皮肤运行。脚本拥有页面全部权限，请只导入自己编写或完全信任的皮肤。'}
        </span>
      </label>
      {!isRemote && managerOpen && <SkinManagerDialog onClose={() => setManagerOpen(false)} onChanged={refresh} />}
    </div>
  );
}
