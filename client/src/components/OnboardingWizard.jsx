// r327: 首启两步开箱向导（步骤 1 环境与免 VPN 一键装 CLI → 步骤 2 选模型平台填 Key 即聊）。
// 严格遵守 r323 扁平语义令牌、Icon.jsx 图标出口、IME 守卫与老用户零打扰不变式。
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  LogIn,
  Plug,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from './Icon.jsx';
import CliInstallerCard from './CliInstallerCard.jsx';
import { useOnboardingStore } from '../stores/onboardingStore.js';
import { BUILTIN_PROVIDERS, findBuiltin } from '../utils/builtinProviders.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';

// 从唯一预设源 BUILTIN_PROVIDERS 动态切片精选国内常用平台（双协议默认优先 Anthropic 端点）
const FEATURED_CN_GROUPS = [
  { key: 'deepseek', title: 'DeepSeek', desc: '国产高性价比主力', anthropicId: 'deepseek-anthropic', openaiId: 'deepseek-official' },
  { key: 'zhipu', title: '智谱 GLM', desc: '官方双协议支持', anthropicId: 'glm-anthropic', openaiId: 'zhipu-glm' },
  { key: 'kimi', title: 'Moonshot Kimi', desc: '长上下文表现优秀', anthropicId: 'moonshot-anthropic', openaiId: 'moonshot' },
  { key: 'qwen', title: '通义千问 Qwen', desc: '阿里云百炼官方端点', anthropicId: 'qwen-dashscope-anthropic', openaiId: 'qwen-dashscope' },
  { key: 'minimax', title: 'MiniMax', desc: '原生 Anthropic 兼容', anthropicId: 'minimax-anthropic', openaiId: 'minimax' },
  { key: 'doubao', title: '豆包 火山方舟', desc: '字节火山方舟平台', anthropicId: null, openaiId: 'doubao-volc' },
  { key: 'siliconflow', title: '硅基流动', desc: '开源模型聚合平台', anthropicId: null, openaiId: 'siliconflow' },
];

function getPresetVendorGroup(presetId) {
  if (!presetId) return null;
  for (const g of FEATURED_CN_GROUPS) {
    if (g.anthropicId === presetId || g.openaiId === presetId) return g.key;
  }
  return presetId;
}

export default function OnboardingWizard() {
  const wizardOpen = useOnboardingStore((s) => s.wizardOpen);
  const step = useOnboardingStore((s) => s.step);
  const onboardingStatus = useOnboardingStore((s) => s.onboardingStatus);
  const job = useOnboardingStore((s) => s.job);

  const setStep = useOnboardingStore((s) => s.setStep);
  const loadOnboardingStatus = useOnboardingStore((s) => s.loadOnboardingStatus);
  const closeWizardSessionOnly = useOnboardingStore((s) => s.closeWizardSessionOnly);
  const dismissWizard = useOnboardingStore((s) => s.dismissWizard);

  const [envSnap, setEnvSnap] = useState(null);
  const [overrideErr, setOverrideErr] = useState('');
  const [overrideBusy, setOverrideBusy] = useState(false);

  // 步骤 2 状态
  const [providerMode, setProviderMode] = useState('thirdparty'); // 'thirdparty' | 'official'
  const [selectedPresetId, setSelectedPresetId] = useState('deepseek-anthropic');
  const [showAllPresets, setShowAllPresets] = useState(false);
  const [presetQuery, setPresetQuery] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [customModel, setCustomModel] = useState('');
  const [fetchedModels, setFetchedModels] = useState([]);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null); // { ok, message, allowForceSave }
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  // 多步提交幂等容错：创建 Provider 成功后若 switch 失败，保留此 id 重试时不重复创建
  const [createdProvider, setCreatedProvider] = useState(null); // { id, presetId, baseURL, type }

  const [loginLaunching, setLoginLaunching] = useState(false);
  const [loginMsg, setLoginMsg] = useState('');
  const [loginErr, setLoginErr] = useState('');

  const localInstallAllowed = onboardingStatus?.localInstallAllowed !== false;
  const cliReady = Boolean(onboardingStatus?.cliReady);
  const isInstalling = job?.status === 'running';

  const activePreset = useMemo(() => findBuiltin(selectedPresetId) || BUILTIN_PROVIDERS[0], [selectedPresetId]);

  const featuredCards = useMemo(() => {
    return FEATURED_CN_GROUPS.map((g) => {
      const anthropic = g.anthropicId ? findBuiltin(g.anthropicId) : null;
      const openai = g.openaiId ? findBuiltin(g.openaiId) : null;
      const primary = anthropic || openai;
      if (!primary) return null;
      return { ...g, anthropic, openai, primary };
    }).filter(Boolean);
  }, []);

  const filteredPresets = useMemo(() => {
    const q = presetQuery.trim().toLowerCase();
    const list = BUILTIN_PROVIDERS.filter((p) => p.id !== 'anthropic-official');
    if (!q) return list;
    return list.filter((p) =>
      p.name.toLowerCase().includes(q)
      || p.id.toLowerCase().includes(q)
      || p.baseURL.toLowerCase().includes(q)
    );
  }, [presetQuery]);

  // 切换预设时清空上次测试态与已建缓存；跨厂商切换清空 apiKey 防误发，同厂商双协议切换保留 apiKey
  const selectPreset = (presetId) => {
    if (!presetId) return;
    const prevGroup = getPresetVendorGroup(selectedPresetId);
    const nextGroup = getPresetVendorGroup(presetId);
    setSelectedPresetId(presetId);
    if (prevGroup !== nextGroup) {
      setApiKey('');
      setShowKey(false);
    }
    setFetchedModels([]);
    setCustomModel('');
    setTestResult(null);
    setSaveError('');
    setCreatedProvider((prev) => (prev && prev.presetId === presetId ? prev : null));
  };

  // role="dialog" 焦点管理：打开时保存原焦点并聚焦向导对话框，关闭时还原焦点
  const dialogRef = useRef(null);
  const prevFocusRef = useRef(null);
  useEffect(() => {
    if (wizardOpen) {
      prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const raf = requestAnimationFrame(() => {
        dialogRef.current?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(raf);
    }
    if (prevFocusRef.current) {
      const target = prevFocusRef.current;
      prevFocusRef.current = null;
      if (typeof target.focus === 'function' && document.contains(target)) {
        try { target.focus({ preventScroll: true }); } catch {}
      }
    }
    return undefined;
  }, [wizardOpen]);

  useEffect(() => {
    if (!wizardOpen) return;
    let alive = true;
    fetch('/api/env-check', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive && d) setEnvSnap(d); })
      .catch(() => {});
    return () => { alive = false; };
  }, [wizardOpen]);

  // Esc 关闭向导（严守 IME 组字保护与确认框避让，含 compositionstart/end 状态同步）
  const composingRef = useRef(false);
  const closeRef = useRef(null);
  closeRef.current = () => {
    if (isInstalling) closeWizardSessionOnly();
    else void dismissWizard('dismiss');
  };
  useEffect(() => {
    composingRef.current = false;
    if (!wizardOpen) return undefined;
    const onEsc = (e) => {
      if (isImeKeydown(e) || composingRef.current) return;
      if (e.key !== 'Escape') return;
      if (document.querySelector('[data-cgui-confirm="1"]')) return;
      e.preventDefault();
      closeRef.current?.();
    };
    window.addEventListener('keydown', onEsc);
    return () => {
      composingRef.current = false;
      window.removeEventListener('keydown', onEsc);
    };
  }, [wizardOpen]);

  if (!wizardOpen) return null;

  const isLocalFree = activePreset?.id === 'ollama-local' || activePreset?.id === 'lmstudio-local';

  // 步骤 1：overrideDead / overridePaused 恢复操作
  const handlePutClaudeActive = async (body) => {
    setOverrideErr('');
    setOverrideBusy(true);
    try {
      const r = await fetch('/api/claude-active', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      await loadOnboardingStatus({ autoOpen: false });
    } catch (e) {
      setOverrideErr(e?.message || '操作失败');
    } finally {
      setOverrideBusy(false);
    }
  };

  // 步骤 2：测试连通性与拉取模型
  const handleTestConnection = async () => {
    setSaveError('');
    setTestResult(null);
    const trimmedKey = apiKey.trim();
    if (!trimmedKey && !isLocalFree) {
      setTestResult({ ok: false, message: '请先填写 API Key 再测试连接', allowForceSave: false });
      return;
    }
    setTesting(true);
    try {
      const fetchRes = await fetch('/api/custom-providers/fetch-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: activePreset.type,
          baseURL: activePreset.baseURL,
          apiKey: trimmedKey || 'ollama',
        }),
      });
      const fetchData = await fetchRes.json().catch(() => ({}));
      let models = [];
      if (fetchRes.ok && Array.isArray(fetchData.models) && fetchData.models.length > 0) {
        models = fetchData.models;
        setFetchedModels(models);
        if (!customModel.trim()) setCustomModel(models[0]);
      }

      const probeModel = customModel.trim() || models[0] || '';
      if (probeModel) {
        const testRes = await fetch('/api/custom-providers/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: activePreset.type,
            baseURL: activePreset.baseURL,
            apiKey: trimmedKey || 'ollama',
            model: probeModel,
          }),
        });
        const testData = await testRes.json().catch(() => ({}));
        if (testRes.ok && testData.ok) {
          setTestResult({
            ok: true,
            message: models.length > 0
              ? `连接成功，已获取 ${models.length} 个可用模型（已验证 ${probeModel}）`
              : `连接成功（已验证模型 ${probeModel}）`,
            allowForceSave: false,
          });
          return;
        }
        setTestResult({
          ok: false,
          message: testData?.error || fetchData?.error || '连通性测试未通过，你可以检查 Key / 模型名或直接强制保存。',
          allowForceSave: true,
        });
        return;
      }

      if (fetchRes.ok) {
        setTestResult({
          ok: true,
          message: '接口可连通（上游未返回模型列表，可手填模型名或直接保存）',
          allowForceSave: false,
        });
      } else {
        setTestResult({
          ok: false,
          message: fetchData?.error || '未拉取到模型列表，若该端点仅支持 /v1/messages 可直接点「仍保存此配置」。',
          allowForceSave: true,
        });
      }
    } catch (e) {
      setTestResult({
        ok: false,
        message: e?.message || '连接探测失败，可直接点「仍保存此配置」继续。',
        allowForceSave: true,
      });
    } finally {
      setTesting(false);
    }
  };

  // 步骤 2：保存并激活（支持失败重试复用 createdProviderId）
  const handleSaveProvider = async () => {
    setSaveError('');
    const trimmedKey = apiKey.trim();
    if (!trimmedKey && !isLocalFree) {
      setSaveError('请先输入 API Key');
      return;
    }
    setSaving(true);
    try {
      let providerId = null;
      if (
        createdProvider
        && createdProvider.presetId === activePreset.id
        && createdProvider.baseURL === activePreset.baseURL
        && createdProvider.type === activePreset.type
      ) {
        providerId = createdProvider.id;
      } else {
        const modelsList = [];
        if (customModel.trim()) modelsList.push(customModel.trim());
        for (const m of fetchedModels) {
          if (!modelsList.includes(m)) modelsList.push(m);
        }
        const createRes = await fetch('/api/custom-providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: activePreset.name,
            type: activePreset.type,
            baseURL: activePreset.baseURL,
            apiKey: trimmedKey || 'ollama',
            models: modelsList,
            ...(customModel.trim() ? { defaultModel: customModel.trim() } : {}),
            ...(activePreset.id === 'ollama-local' ? { providerKind: 'ollama' } : {}),
          }),
        });
        const createData = await createRes.json().catch(() => ({}));
        if (!createRes.ok || !createData?.id) {
          throw new Error(createData?.error || `保存配置失败 (HTTP ${createRes.status})`);
        }
        providerId = createData.id;
        setCreatedProvider({
          id: providerId,
          presetId: activePreset.id,
          baseURL: activePreset.baseURL,
          type: activePreset.type,
        });
      }

      const switchRes = await fetch('/api/provider/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: providerId }),
      });
      const switchData = await switchRes.json().catch(() => ({}));
      if (!switchRes.ok) {
        throw new Error(switchData?.error || `配置已保存，但激活切换失败 (HTTP ${switchRes.status})，点重试可直接激活`);
      }

      try {
        window.dispatchEvent(new CustomEvent('cgui:provider-change'));
      } catch {}
      await dismissWizard('complete');
    } catch (e) {
      setSaveError(e?.message || '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  };

  // 步骤 2：官方账号终端登录
  const handleLaunchOfficialLogin = async () => {
    setLoginErr('');
    setLoginMsg('');
    setLoginLaunching(true);
    try {
      const r = await fetch('/api/onboarding/launch-official-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setLoginErr(d?.error || `启动失败 (HTTP ${r.status})`);
        return;
      }
      setLoginMsg('已在终端打开官方登录流程，完成后点击下方「刷新登录状态」即可进入对话。');
    } catch (e) {
      setLoginErr(e?.message || '启动官方登录失败');
    } finally {
      setLoginLaunching(false);
    }
  };

  const handleRefreshOfficialAuth = async () => {
    setLoginErr('');
    const d = await loadOnboardingStatus({ autoOpen: false });
    if (d?.officialLoggedIn) {
      try { window.dispatchEvent(new CustomEvent('cgui:provider-change')); } catch {}
      await dismissWizard('complete');
    } else {
      setLoginErr('暂未检测到官方账号登录态，请确认终端中登录流程已完成。');
    }
  };

  // 查找当前选中的精选平台组（用于展示双协议一键切换角标）
  const activeGroup = featuredCards.find(
    (g) => g.anthropic?.id === selectedPresetId || g.openai?.id === selectedPresetId,
  );

  return (
    <div
      data-testid="onboarding-wizard-backdrop"
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/40 p-3 sm:p-4"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="首次启动开箱向导"
        data-testid="onboarding-wizard"
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
        className="w-full max-w-[600px] max-h-[min(88vh,calc(var(--app-h,100dvh)-1.5rem))] flex flex-col rounded-panel bg-canvas border border-canvas-deep shadow-popover animate-glass-rise overflow-hidden focus:outline-none"
      >
        {/* 顶部标题与步骤导航 */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-canvas-deep flex items-center justify-between gap-2 bg-canvas-warm/50 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-md bg-accent/15 text-accent flex items-center justify-center shrink-0">
              <Sparkles size={15} />
            </div>
            <div className="min-w-0">
              <h2 className="text-[0.875rem] font-medium text-ink font-body truncate">欢迎使用 Claude 桌面工作台</h2>
              <p className="text-[0.75rem] text-ink-muted font-body truncate">
                两步完成开箱配置，无需翻墙即可开始对话
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="onboarding-close-btn"
            onClick={() => (isInstalling ? closeWizardSessionOnly() : void dismissWizard('dismiss'))}
            title={isInstalling ? '关闭窗口（安装将在后台继续）' : '稍后配置'}
            aria-label="关闭向导"
            className="p-1.5 rounded-md text-ink-muted hover:text-ink cg-hover shrink-0"
          >
            <X size={15} />
          </button>
        </div>

        {/* 步骤条 */}
        <div className="px-4 sm:px-5 py-2.5 border-b border-canvas-deep/70 flex items-center gap-2 bg-canvas shrink-0">
          <button
            type="button"
            data-testid="onboarding-step-tab-1"
            onClick={() => setStep(1)}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[0.8125rem] font-body transition-colors ${
              step === 1 ? 'bg-accent/12 text-accent font-medium' : 'text-ink-muted hover:text-ink'
            }`}
          >
            <span className={`w-4 h-4 rounded-full text-[0.75rem] inline-flex items-center justify-center ${
              cliReady ? 'bg-success/20 text-success' : step === 1 ? 'bg-accent text-on-accent' : 'bg-canvas-deep text-ink-muted'
            }`}>
              {cliReady ? <Check size={10} /> : '1'}
            </span>
            <span>环境与 CLI</span>
          </button>
          <span className="text-ink-faint text-[0.75rem]">/</span>
          <button
            type="button"
            data-testid="onboarding-step-tab-2"
            onClick={() => setStep(2)}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[0.8125rem] font-body transition-colors ${
              step === 2 ? 'bg-accent/12 text-accent font-medium' : 'text-ink-muted hover:text-ink'
            }`}
          >
            <span className={`w-4 h-4 rounded-full text-[0.75rem] inline-flex items-center justify-center ${
              onboardingStatus?.providerConfigured ? 'bg-success/20 text-success' : step === 2 ? 'bg-accent text-on-accent' : 'bg-canvas-deep text-ink-muted'
            }`}>
              {onboardingStatus?.providerConfigured ? <Check size={10} /> : '2'}
            </span>
            <span>模型平台与密钥</span>
          </button>
          {isInstalling && (
            <span className="ml-auto text-[0.75rem] text-accent font-body truncate">
              后台下载中（关闭窗口不中断）
            </span>
          )}
        </div>

        {/* 主内容区 */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-5 py-4 space-y-3.5">
          {step === 1 ? (
            <>
              {/* 内置工具链就绪摘要 */}
              <div className="rounded-lg border border-canvas-deep bg-canvas-warm/40 px-3 py-2.5 space-y-1.5">
                <div className="flex items-center gap-1.5 text-[0.8125rem] font-medium text-ink font-body">
                  <ShieldCheck size={14} className="text-success shrink-0" />
                  <span>基础运行环境已就绪</span>
                </div>
                <div className="flex items-center gap-2 flex-wrap text-[0.75rem] text-ink-muted font-body">
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-canvas border border-canvas-deep">
                    <Check size={10} className="text-success" />
                    Node.js {envSnap?.node?.version || ''}
                  </span>
                  {envSnap?.uv?.installed && (
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-canvas border border-canvas-deep">
                      <Check size={10} className="text-success" />
                      uv {envSnap.uv.bundled ? '(内置)' : ''}
                    </span>
                  )}
                  {envSnap?.git?.installed && (
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-canvas border border-canvas-deep">
                      <Check size={10} className="text-success" />
                      Git {envSnap.git.bundled ? '(内置)' : ''}
                    </span>
                  )}
                </div>
              </div>

              {/* 承接既有 overrideDead / overridePaused 恢复横幅 */}
              {onboardingStatus?.overrideDead && (
                <div
                  data-testid="onboarding-override-dead-banner"
                  className="rounded-lg border cg-tone-warn p-3 text-[0.75rem] font-body space-y-2"
                >
                  <div className="flex items-start gap-1.5">
                    <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                    <div className="break-all">
                      手动指定的 CLI 路径已失效：<code className="font-mono">{onboardingStatus.overridePath}</code>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      disabled={overrideBusy}
                      onClick={() => handlePutClaudeActive({ pause: true })}
                      className="px-2.5 py-1 rounded-md border border-warning/40 hover:bg-warning/15 disabled:opacity-50"
                    >
                      暂停指定(可恢复)
                    </button>
                    <button
                      type="button"
                      disabled={overrideBusy}
                      onClick={() => handlePutClaudeActive({ path: '' })}
                      className="px-2 py-1 underline disabled:opacity-50"
                    >
                      彻底清除
                    </button>
                  </div>
                  {overrideErr && <div className="text-error">操作失败：{overrideErr}</div>}
                </div>
              )}

              {onboardingStatus?.overridePaused && !onboardingStatus?.overrideDead && (
                <div
                  data-testid="onboarding-override-paused-banner"
                  className="rounded-lg border border-canvas-deep bg-canvas-warm p-3 text-[0.75rem] text-ink-muted font-body space-y-2"
                >
                  <div className="break-all">
                    已暂停手动指定：<code className="font-mono text-ink">{onboardingStatus.overridePath}</code>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      disabled={overrideBusy}
                      onClick={() => handlePutClaudeActive({ path: onboardingStatus.overridePath })}
                      className="px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas text-ink cg-hover disabled:opacity-50"
                    >
                      立即恢复
                    </button>
                    <button
                      type="button"
                      disabled={overrideBusy}
                      onClick={() => handlePutClaudeActive({ path: '' })}
                      className="px-2 py-1 underline text-ink-faint hover:text-ink disabled:opacity-50"
                    >
                      彻底清除
                    </button>
                  </div>
                  {overrideErr && <div className="text-error">操作失败：{overrideErr}</div>}
                </div>
              )}

              {/* CLI 就绪态摘要 */}
              {cliReady && (
                <div
                  data-testid="onboarding-cli-ready-card"
                  className="rounded-lg border cg-tone-ok px-3.5 py-2.5 text-[0.8125rem] font-body space-y-1"
                >
                  <div className="flex items-center gap-1.5 font-medium">
                    <CheckCircle2 size={15} className="shrink-0" />
                    <span>
                      Claude Code CLI 已就绪
                      {onboardingStatus?.activeCli?.version ? ` (v${onboardingStatus.activeCli.version})` : ''}
                      {onboardingStatus?.activeCli?.source === 'managed' ? ' · 应用托管版' : ''}
                    </span>
                  </div>
                  {onboardingStatus?.activeCli?.path && (
                    <div className="text-[0.75rem] font-mono opacity-85 break-all">
                      {onboardingStatus.activeCli.path}
                    </div>
                  )}
                </div>
              )}

              {/* 免 VPN 安装卡片（步骤 1 始终可见，支持在已有系统 CLI / 手动覆盖下安装托管版或查看状态） */}
              <CliInstallerCard localInstallAllowed={localInstallAllowed} />
            </>
          ) : (
            <>
              {/* 步骤 2：第三方平台 vs 官方登录 */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  data-testid="onboarding-mode-thirdparty"
                  onClick={() => setProviderMode('thirdparty')}
                  className={`flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border text-[0.8125rem] font-body transition-colors ${
                    providerMode === 'thirdparty'
                      ? 'border-accent bg-accent/10 text-ink font-medium'
                      : 'border-canvas-deep bg-canvas-warm/50 text-ink-muted hover:text-ink'
                  }`}
                >
                  <Plug size={13} className="shrink-0" />
                  <span className="truncate">国产 / 第三方平台（免 VPN）</span>
                </button>
                <button
                  type="button"
                  data-testid="onboarding-mode-official"
                  disabled={!cliReady}
                  title={!cliReady ? '请先完成步骤 1 安装 Claude Code CLI' : undefined}
                  onClick={() => { if (cliReady) setProviderMode('official'); }}
                  className={`flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border text-[0.8125rem] font-body transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                    providerMode === 'official'
                      ? 'border-accent bg-accent/10 text-ink font-medium'
                      : 'border-canvas-deep bg-canvas-warm/50 text-ink-muted hover:text-ink'
                  }`}
                >
                  <LogIn size={13} className="shrink-0" />
                  <span className="truncate">Claude 官方账号登录</span>
                </button>
              </div>

              {!cliReady && providerMode !== 'official' && (
                <div
                  data-testid="onboarding-official-cli-required"
                  className="rounded-md border cg-tone-warn px-3 py-2 text-[0.75rem] font-body flex items-center justify-between gap-2 flex-wrap"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <AlertTriangle size={13} className="shrink-0" />
                    尚未检测到可用 Claude Code CLI，「Claude 官方账号登录」需先完成步骤 1 安装
                  </span>
                  <button
                    type="button"
                    data-testid="onboarding-back-to-step1-btn"
                    onClick={() => setStep(1)}
                    className="px-2.5 py-1 rounded-md bg-accent text-on-accent text-[0.75rem] font-medium hover:bg-accent-hover shrink-0"
                  >
                    返回步骤 1 安装 CLI
                  </button>
                </div>
              )}

              {providerMode === 'official' ? (
                <div
                  data-testid="onboarding-official-panel"
                  className="rounded-lg border border-canvas-deep bg-canvas-warm/50 p-4 space-y-3"
                >
                  <div className="text-[0.8125rem] font-medium text-ink font-body">
                    使用 Anthropic Claude 订阅 / 官方账号登录
                  </div>
                  <p className="text-[0.8125rem] text-ink-muted font-body leading-relaxed">
                    点击下方按钮将在独立隔离的系统终端中启动 <code className="font-mono">claude auth login</code>（已自动清理第三方 API 环境变量）。官方登录需要可访问 claude.ai 的网络环境。
                  </p>

                  {!cliReady ? (
                    <div
                      data-testid="onboarding-official-cli-required"
                      className="rounded-md border cg-tone-warn p-3 text-[0.8125rem] font-body space-y-2"
                    >
                      <div className="flex items-start gap-1.5">
                        <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                        <span>请先完成步骤 1 安装 Claude Code CLI，才能启动官方账号登录。</span>
                      </div>
                      <button
                        type="button"
                        data-testid="onboarding-back-to-step1-btn"
                        onClick={() => setStep(1)}
                        className="px-3 py-1 rounded-md bg-accent text-on-accent text-[0.75rem] font-medium hover:bg-accent-hover"
                      >
                        返回步骤 1 安装 CLI
                      </button>
                    </div>
                  ) : !localInstallAllowed ? (
                    <div className="rounded-md border border-canvas-deep bg-canvas p-3 text-[0.8125rem] text-ink-muted font-body">
                      官方账号登录仅限电脑端本地执行，请在电脑桌面端完成登录。
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          data-testid="onboarding-launch-official-login-btn"
                          disabled={loginLaunching}
                          onClick={handleLaunchOfficialLogin}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-accent text-on-accent text-[0.8125rem] font-medium hover:bg-accent-hover disabled:opacity-50"
                        >
                          <LogIn size={13} />
                          <span>{loginLaunching ? '正在打开终端…' : '在终端启动官方账号登录'}</span>
                        </button>
                        <button
                          type="button"
                          data-testid="onboarding-refresh-official-btn"
                          onClick={handleRefreshOfficialAuth}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-canvas-deep bg-canvas text-[0.8125rem] text-ink cg-hover"
                        >
                          <RefreshCw size={12} />
                          <span>已完成登录，刷新状态</span>
                        </button>
                      </div>
                      {loginMsg && (
                        <div className="rounded-md border cg-tone-info px-2.5 py-1.5 text-[0.75rem] font-body">
                          {loginMsg}
                        </div>
                      )}
                      {loginErr && (
                        <div className="rounded-md border cg-tone-err px-2.5 py-1.5 text-[0.75rem] font-body">
                          {loginErr}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  {/* 精选国内常用平台卡片 */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[0.75rem] font-medium text-ink font-body">国内常用平台（直连免 VPN）</span>
                      <button
                        type="button"
                        data-testid="onboarding-more-presets-toggle"
                        onClick={() => setShowAllPresets((v) => !v)}
                        className="text-[0.75rem] text-accent hover:underline font-body"
                      >
                        {showAllPresets ? '收起全部平台' : '更多内置平台…'}
                      </button>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                      {featuredCards.map((g) => {
                        const isSelected = selectedPresetId === g.anthropic?.id || selectedPresetId === g.openai?.id;
                        const currentProto = isSelected
                          ? (selectedPresetId === g.anthropic?.id ? 'anthropic' : 'openai')
                          : (g.anthropic ? 'anthropic' : 'openai');
                        return (
                          <div
                            key={g.key}
                            className={`rounded-md border p-2 transition-colors ${
                              isSelected
                                ? 'border-accent bg-accent/10'
                                : 'border-canvas-deep bg-canvas-warm/50 hover:border-accent/40'
                            }`}
                          >
                            <button
                              type="button"
                              data-testid={`onboarding-preset-${g.key}`}
                              onClick={() => selectPreset(g.primary.id)}
                              className="w-full text-left"
                            >
                              <div className="text-[0.8125rem] font-medium text-ink font-body truncate">{g.title}</div>
                              <div className="text-[0.75rem] text-ink-muted font-body truncate mt-0.5">{g.desc}</div>
                            </button>
                            {g.anthropic && g.openai && (
                              <div className="mt-1.5 flex items-center gap-1">
                                <button
                                  type="button"
                                  data-testid={`onboarding-proto-${g.key}-anthropic`}
                                  onClick={() => selectPreset(g.anthropic.id)}
                                  className={`px-1.5 py-0.5 rounded text-[0.6875rem] font-body border ${
                                    isSelected && currentProto === 'anthropic'
                                      ? 'border-accent bg-accent text-on-accent'
                                      : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink'
                                  }`}
                                >
                                  Anthropic
                                </button>
                                <button
                                  type="button"
                                  data-testid={`onboarding-proto-${g.key}-openai`}
                                  onClick={() => selectPreset(g.openai.id)}
                                  className={`px-1.5 py-0.5 rounded text-[0.6875rem] font-body border ${
                                    isSelected && currentProto === 'openai'
                                      ? 'border-accent bg-accent text-on-accent'
                                      : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink'
                                  }`}
                                >
                                  OpenAI
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* 更多内置平台搜索 */}
                  {showAllPresets && (
                    <div className="rounded-lg border border-canvas-deep bg-canvas-warm/40 p-2.5 space-y-2">
                      <div className="relative">
                        <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
                        <input
                          type="text"
                          data-testid="onboarding-preset-search"
                          value={presetQuery}
                          onChange={(e) => setPresetQuery(e.target.value)}
                          placeholder="搜索全部内置平台（如 Coding Plan / Ollama / OpenRouter）…"
                          className="w-full rounded-md border border-canvas-deep bg-canvas pl-8 pr-3 py-1.5 text-[0.8125rem] text-ink placeholder-ink-faint font-body focus:outline-none focus:border-accent"
                        />
                      </div>
                      <div className="max-h-36 overflow-y-auto divide-y divide-canvas-deep/50 rounded-md border border-canvas-deep bg-canvas">
                        {filteredPresets.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => {
                              selectPreset(p.id);
                              setShowAllPresets(false);
                            }}
                            className={`w-full px-2.5 py-1.5 text-left flex items-center justify-between gap-2 text-[0.75rem] font-body cg-hover ${
                              selectedPresetId === p.id ? 'bg-accent/10 text-accent font-medium' : 'text-ink'
                            }`}
                          >
                            <span className="truncate">{p.name}</span>
                            <span className="text-[0.75rem] text-ink-faint font-mono shrink-0">{p.type}</span>
                          </button>
                        ))}
                        {filteredPresets.length === 0 && (
                          <div className="px-3 py-2 text-[0.75rem] text-ink-faint font-body">没有匹配的内置平台</div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* 当前选中平台配置表单 */}
                  <div className="rounded-lg border border-canvas-deep bg-canvas-warm/50 p-3.5 space-y-3">
                    <div className="flex items-start justify-between gap-2 flex-wrap">
                      <div className="min-w-0">
                        <div className="text-[0.8125rem] font-medium text-ink font-body">{activePreset.name}</div>
                        <div className="text-[0.75rem] font-mono text-ink-faint break-all mt-0.5">{activePreset.baseURL}</div>
                      </div>
                      {activeGroup?.anthropic && activeGroup?.openai && (
                        <button
                          type="button"
                          onClick={() => selectPreset(
                            selectedPresetId === activeGroup.anthropic.id ? activeGroup.openai.id : activeGroup.anthropic.id,
                          )}
                          className="px-2 py-0.5 rounded border border-canvas-deep bg-canvas text-[0.75rem] text-ink-muted hover:text-ink font-body shrink-0"
                        >
                          切换到 {selectedPresetId === activeGroup.anthropic.id ? 'OpenAI' : 'Anthropic'} 协议
                        </button>
                      )}
                    </div>
                    {activePreset.note && (
                      <p className="text-[0.75rem] text-ink-muted font-body leading-snug">{activePreset.note}</p>
                    )}

                    {/* API Key 输入框（Enter 提交走 isImeReactKeydown 守卫） */}
                    <div className="space-y-1">
                      <label className="block text-[0.75rem] font-medium text-ink font-body" htmlFor="onboarding-api-key">
                        API Key {isLocalFree ? '（本地免密，可留空）' : ''}
                      </label>
                      <div className="relative flex items-center">
                        <input
                          id="onboarding-api-key"
                          data-testid="onboarding-api-key-input"
                          type={showKey ? 'text' : 'password'}
                          value={apiKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          onKeyDown={(e) => {
                            if (isImeReactKeydown(e)) return;
                            if (e.key === 'Enter' && !saving) {
                              e.preventDefault();
                              void handleSaveProvider();
                            }
                          }}
                          placeholder={isLocalFree ? '本地服务无需 API Key' : '粘贴你的 API Key…'}
                          autoComplete="off"
                          className="w-full rounded-md border border-canvas-deep bg-canvas pl-3 pr-9 py-1.5 text-[0.8125rem] font-mono text-ink placeholder-ink-faint focus:outline-none focus:border-accent"
                        />
                        <button
                          type="button"
                          onClick={() => setShowKey((v) => !v)}
                          aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                          className="absolute right-2 p-1 text-ink-faint hover:text-ink"
                        >
                          {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
                        </button>
                      </div>
                    </div>

                    {/* 模型名称（可选手填或选择拉取结果） */}
                    <div className="space-y-1">
                      <label className="block text-[0.75rem] font-medium text-ink font-body" htmlFor="onboarding-model-input">
                        默认模型（可选，测试连接后自动拉取）
                      </label>
                      <input
                        id="onboarding-model-input"
                        data-testid="onboarding-model-input"
                        type="text"
                        value={customModel}
                        onChange={(e) => setCustomModel(e.target.value)}
                        onKeyDown={(e) => {
                          if (isImeReactKeydown(e)) return;
                          if (e.key === 'Enter' && !saving) {
                            e.preventDefault();
                            void handleSaveProvider();
                          }
                        }}
                        placeholder="留空自动使用首个拉取到的模型，或手填模型 ID…"
                        className="w-full rounded-md border border-canvas-deep bg-canvas px-3 py-1.5 text-[0.8125rem] font-mono text-ink placeholder-ink-faint focus:outline-none focus:border-accent"
                      />
                      {fetchedModels.length > 0 && (
                        <div className="flex items-center gap-1 flex-wrap pt-0.5">
                          {fetchedModels.slice(0, 6).map((m) => (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setCustomModel(m)}
                              className={`px-1.5 py-0.5 rounded text-[0.75rem] font-mono border ${
                                customModel === m
                                  ? 'border-accent bg-accent/15 text-accent'
                                  : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink'
                              }`}
                            >
                              {m}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* 测试结果与非阻断保存出口 */}
                    {testResult && (
                      <div
                        data-testid="onboarding-test-result"
                        className={`rounded-md border px-2.5 py-2 text-[0.75rem] font-body space-y-1.5 ${
                          testResult.ok ? 'cg-tone-ok' : 'cg-tone-warn'
                        }`}
                      >
                        <div className="flex items-start gap-1.5">
                          {testResult.ok ? <CheckCircle2 size={13} className="shrink-0 mt-0.5" /> : <AlertCircle size={13} className="shrink-0 mt-0.5" />}
                          <span className="break-words">{testResult.message}</span>
                        </div>
                        {!testResult.ok && testResult.allowForceSave && (
                          <button
                            type="button"
                            data-testid="onboarding-force-save-btn"
                            disabled={saving}
                            onClick={handleSaveProvider}
                            className="px-2.5 py-1 rounded-md bg-accent text-on-accent text-[0.75rem] font-medium hover:bg-accent-hover disabled:opacity-50"
                          >
                            {saving ? '保存中…' : '仍保存此配置'}
                          </button>
                        )}
                      </div>
                    )}

                    {saveError && (
                      <div
                        data-testid="onboarding-save-error"
                        className="rounded-md border cg-tone-err px-2.5 py-2 text-[0.75rem] font-body break-words"
                      >
                        {saveError}
                      </div>
                    )}

                    <div className="flex items-center gap-2 flex-wrap pt-0.5">
                      <button
                        type="button"
                        data-testid="onboarding-test-btn"
                        disabled={testing || saving}
                        onClick={handleTestConnection}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-canvas-deep bg-canvas text-[0.8125rem] text-ink cg-hover disabled:opacity-50"
                      >
                        <RefreshCw size={12} className={testing ? 'animate-spin' : ''} />
                        <span>{testing ? '测试中…' : '测试连接并获取模型'}</span>
                      </button>
                      <button
                        type="button"
                        data-testid="onboarding-save-provider-btn"
                        disabled={saving || testing || (!apiKey.trim() && !isLocalFree)}
                        onClick={handleSaveProvider}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-accent text-on-accent text-[0.8125rem] font-medium hover:bg-accent-hover disabled:opacity-50"
                      >
                        <span>{saving ? '保存中…' : createdProvider ? '重试激活并开始对话' : '保存并开始对话'}</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* 底部操作栏 */}
        <div className="px-4 sm:px-5 py-3 border-t border-canvas-deep bg-canvas-warm/40 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            {step === 2 && (
              <button
                type="button"
                data-testid="onboarding-prev-step-btn"
                onClick={() => setStep(1)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas text-[0.8125rem] text-ink cg-hover"
              >
                <ArrowLeft size={12} />
                <span>上一步</span>
              </button>
            )}
            <button
              type="button"
              data-testid="onboarding-dismiss-btn"
              onClick={() => (isInstalling ? closeWizardSessionOnly() : void dismissWizard('dismiss'))}
              className="px-2.5 py-1.5 rounded-md text-[0.8125rem] text-ink-muted hover:text-ink font-body"
            >
              {isInstalling ? '后台下载并关闭' : '稍后配置'}
            </button>
          </div>
          {step === 1 && (
            <button
              type="button"
              data-testid="onboarding-next-step-btn"
              onClick={() => setStep(2)}
              className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-md bg-accent text-on-accent text-[0.8125rem] font-medium hover:bg-accent-hover"
            >
              <span>{cliReady ? '下一步：配置模型平台' : '先跳过，去配置模型平台'}</span>
              <ArrowRight size={13} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
