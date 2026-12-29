import { useState, useEffect, useCallback, useRef } from 'react';
import { RefreshCw, Check, X, Download, Terminal, ChevronDown, ChevronRight, AlertTriangle, Sparkles } from './Icon.jsx';
import CliInstallerCard from './CliInstallerCard.jsx';
import { useOnboardingStore } from '../stores/onboardingStore.js';
import { fetchSwr, invalidateSwr, peekSwr } from '../utils/swrCache.js';

const ENV_CHECK_SWR_KEY = 'env-check';
const ENV_CHECK_SWR_TTL_MS = 60_000;

// 统一环境检查面板:node(硬需求,app 能跑=必在)/ claude CLI(硬需求)/ python(可选,
// 部分技能需要)。每项显示状态 + 缺失时一键在终端安装 + 重新检测。
// 首次启动当 claude 缺失时作为模态弹出;也可在设置里常驻打开。
// 注:node 缺失时这个面板根本渲染不出来(它由 node server 渲染)——那种情况走原生报错框。

const ROWS = [
  { key: 'node', label: 'Node.js', desc: '运行 GUI 后台服务(必需)', required: true },
  { key: 'claude', label: 'Claude Code CLI', desc: '对话核心,GUI 调用 claude(必需)', required: true },
  { key: 'git', label: 'Git', desc: '工作区初始化 / 回滚 AI 改动 / worktree(可选但强烈建议)', required: false },
  { key: 'python', label: 'Python 3', desc: '部分技能需要:生图 / 出题 / bot 等(可选)', required: false },
  { key: 'uv', label: 'uv', desc: '部分 MCP 用 uvx 运行:Fetch / Paper Search 等(可选)', required: false },
];

// 未检测到时的说明文案(客观陈述:检测已覆盖 PATH、各盘常见安装目录与版本管理器落点;
// 仍未找到则多半确实未安装,或装在完全自定义的目录 —— 加入 PATH 后重新检测即可被识别)。
const MISSING_HINT = '检测范围包含 PATH、常见安装目录与各版本管理器。若已安装到自定义目录,需将该目录加入 PATH 后点「重新检测」。';

export default function EnvCheckPanel({ onDismiss, onRecheck, asModal = true }) {
  const [data, setData] = useState(() => peekSwr(ENV_CHECK_SWR_KEY)?.data || null);
  const [checking, setChecking] = useState(false);
  const [launched, setLaunched] = useState({}); // key → true(已开终端装)
  const [expanded, setExpanded] = useState({}); // key → true(展开全部安装清单)
  const abortRef = useRef(null);

  const check = useCallback(async (force = false) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const cached = !force ? peekSwr(ENV_CHECK_SWR_KEY) : null;
    if (cached?.data) {
      setData(cached.data);
    }
    if (!cached?.data || force) setChecking(true);
    try {
      const next = await fetchSwr(
        ENV_CHECK_SWR_KEY,
        async ({ signal }) => {
          // force(点「重新检测」)带 refresh=1 绕过 server 端 60s SWR 与全量扫描缓存;打开面板用缓存,秒回。
          const r = await fetch(`/api/env-check${force ? '?refresh=1' : ''}`, { cache: 'no-store', signal });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        },
        {
          ttlMs: ENV_CHECK_SWR_TTL_MS,
          force,
          signal: ac.signal,
          onBackgroundUpdate: (freshData) => {
            if (!ac.signal.aborted) setData(freshData);
          },
        },
      );
      if (ac.signal.aborted) return;
      setData(next);
      // 重新检测=以最新结果为准,清掉"已开终端"的过渡态:安装失败(仍未装)时安装按钮
      // 得重新出现让用户重试,否则一直卡在"已开终端,装完点重新检测"再也点不了安装。
      setLaunched({});
    } catch { /* server 挂了或组件卸载中止不弹,免得更晕 */ }
    if (abortRef.current === ac) {
      setChecking(false);
      // 同步父组件触发态(claude 装好后父级 cliInstalled=true → 自动关弹窗)
      onRecheck?.();
    }
  }, [onRecheck]);
  useEffect(() => {
    void check(false);
    return () => { abortRef.current?.abort(); };
  }, [check]);

  // R8-2:清除失效的手动指定路径(override)。PUT path:'' 幂等 —— override 文件不存在
  // 也返回 ok;清除后 resolver 回自动优先级,立即重检刷新显示。
  // 失败不静默(验收补齐3):该端点限本机执行,局域网端会 403 —— 吞掉错误则用户点了
  // 没反应、横幅还挂着。失败置 clearErr 渲染在横幅内,成功路径原样(重检刷新会清)。
  const [clearErr, setClearErr] = useState(null);
  // r12-①b:统一的 override 操作(pause=true 暂停可恢复 / path 钉选或空串彻底清除)。
  // 失败不静默(限本机端点,局域网端 403 会如实显示)。
  const putClaudeActive = async (body) => {
    setClearErr(null);
    try {
      const r = await fetch('/api/claude-active', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || `HTTP ${r.status}`);
      }
    } catch (e) {
      setClearErr(e.message || '请求失败');
      return; // 没成功,不重检(状态未变,重检只会闪一下)
    }
    invalidateSwr(ENV_CHECK_SWR_KEY);
    check(true);
  };
  const clearOverride = () => putClaudeActive({ path: '' });
  const pauseOverride = () => putClaudeActive({ pause: true });

  // method:仅 claude 用 'npm' | 'native';其余 target 不传(后端按 target 自带命令)。
  const install = async (key, method) => {
    try {
      const r = await fetch('/api/env-check/install', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: key, ...(method ? { method } : {}) }),
      });
      const d = await r.json();
      if (d.ok) {
        invalidateSwr(ENV_CHECK_SWR_KEY);
        setLaunched((p) => ({ ...p, [key]: true }));
      }
    } catch {}
  };

  const openWizardManual = useOnboardingStore((s) => s.openWizardManual);
  const onboardingStatus = useOnboardingStore((s) => s.onboardingStatus);
  const localInstallAllowed = onboardingStatus?.localInstallAllowed !== false;

  const body = (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Terminal size={16} className="text-accent" />
          <div className="text-[0.875rem] font-medium text-ink font-body">环境检查</div>
        </div>
        {!asModal && (
          <button
            type="button"
            data-testid="env-reopen-onboarding-btn"
            onClick={() => openWizardManual()}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas text-[0.75rem] text-ink-muted hover:text-ink cg-hover"
          >
            <Sparkles size={11} className="text-accent" />
            <span>重新打开开箱向导</span>
          </button>
        )}
      </div>
      <p className="text-[0.8125rem] text-ink-muted font-body leading-snug">
        当前桌面应用需要以下组件。缺失项可点「安装」在终端里一键装,装完点「重新检测」。
      </p>
      <div className="space-y-2">
        {ROWS.map((row) => {
          const item = data?.[row.key];
          const ok = item?.installed;
          const ver = item?.version;
          // meets 仅 node 返回(≥20 硬性);其余工具无最低版本要求,不显示达标标记。
          const belowMin = ok && item?.meets === false;
          const installs = Array.isArray(item?.installs) ? item.installs : [];
          const isExpanded = !!expanded[row.key];
          return (
            <div key={row.key} className="px-3 py-2.5 rounded-lg bg-canvas-warm/60 border border-canvas-deep">
              <div className="flex items-center gap-3">
              <div className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 ${belowMin ? 'bg-warning/20 text-warning' : ok ? 'bg-success/20 text-success' : row.required ? 'bg-error/20 text-error' : 'bg-ink-faint/15 text-ink-faint'}`}>
                {belowMin ? <AlertTriangle size={12} /> : ok ? <Check size={12} /> : <X size={12} />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[0.8125rem] font-medium text-ink font-body flex items-center gap-2">
                  {row.label}
                  {!row.required && <span className="text-[0.75rem] text-ink-faint border border-canvas-deep rounded px-1">可选</span>}
                  {ok && item?.managed && <span className="text-[0.75rem] text-accent border border-accent/40 rounded px-1">应用托管</span>}
                  {ok && ver && <span className="text-[0.75rem] text-ink-faint font-mono">{ver}</span>}
                  {belowMin && (
                    <span className="text-[0.75rem] text-warning font-body">版本过低,需 ≥ {item.minVersion}</span>
                  )}
                </div>
                {/* 使用中的安装:实际解析到的二进制路径(env-check 返回 resolvedPath,全部工具) */}
                {ok && item?.resolvedPath && (
                  <div className="text-[0.75rem] text-ink-faint font-mono truncate" title={item.resolvedPath}>
                    {item.resolvedPath}
                  </div>
                )}
                {/* r13-p2-22:Node 行下附 npm 的有效配置 —— npm 随 Node 附带,故不单列一行;
                    但它的全局前缀(claude 会装到哪)与 registry(npm 渠道快慢)有诊断价值。 */}
                {row.key === 'node' && data?.npm && (
                  data.npm.found ? (
                    <div className="mt-0.5 text-[0.75rem] text-ink-faint font-body leading-snug">
                      npm <span className="font-mono">{data.npm.version}</span>
                      {data.npm.prefix && <> · 全局装到 <span className="font-mono break-all">{data.npm.prefix}</span></>}
                      {data.npm.registry && <> · 源 <span className="font-mono break-all">{String(data.npm.registry).replace(/^https?:\/\//, '').replace(/\/$/, '')}</span></>}
                    </div>
                  ) : (
                    <div className="mt-0.5 text-[0.75rem] text-warning font-body leading-snug">
                      未检测到 npm(通常随 Node 附带)。npm 渠道安装 / 更新 Claude Code 将不可用,可改用原生渠道。
                    </div>
                  )
                )}
                {/* R8-2:手动指定的 claude 路径已失效(旧后端无此字段则不渲染,可选链兜底) */}
                {row.key === 'claude' && item?.overrideDead && (
                  <div className="mt-1 px-2 py-1.5 rounded bg-warning/10 border border-warning/30 text-[0.75rem] text-warning font-body leading-snug">
                    手动指定的 claude 路径已失效:<span className="font-mono break-all">{item.override}</span>
                    {item?.resolvedPath
                      ? <>;当前回落:<span className="font-mono break-all">{item.resolvedPath}</span>{item?.version ? `(v${item.version})` : ''}</>
                      : ';且未找到可回落的安装'}
                    {/* r12-①b:主出口=暂停(可恢复,重装后原路径恢复会自动回钉);彻底清除降为次要出口 */}
                    <button onClick={pauseOverride}
                      className="ml-1.5 px-1.5 py-0.5 rounded border border-warning/40 text-warning hover:bg-warning/15">
                      暂停指定(可恢复)
                    </button>
                    <button onClick={clearOverride}
                      className="ml-1 px-1 py-0.5 underline text-warning/80 hover:text-warning"
                      title="彻底删除手动指定,永久回自动解析(不再自动回钉)">
                      彻底清除
                    </button>
                    <span className="ml-1 text-ink-faint">暂停后重装恢复原路径会自动回钉;如需改用其他安装,在设置→更新页选择。</span>
                    {/* 403 时服务端 error 已是「该操作仅限本机执行」,原样透出即可 */}
                    {clearErr && (
                      <span className="block mt-0.5 text-error">操作失败:{clearErr}</span>
                    )}
                  </div>
                )}
                {/* r12-①b:暂停中的手动指定(低调提示,等待重装恢复;服务端探测健康自动回钉) */}
                {row.key === 'claude' && item?.overridePaused && !item?.overrideDead && (
                  <div className="mt-1 px-2 py-1.5 rounded bg-canvas-warm border border-canvas-deep text-[0.75rem] text-ink-muted font-body leading-snug">
                    已暂停手动指定:<span className="font-mono break-all">{item.overridePausedPath}</span>(等待重装恢复,成功后自动回钉)
                    <button onClick={() => putClaudeActive({ path: item.overridePausedPath })}
                      className="ml-1.5 px-1.5 py-0.5 rounded border border-canvas-deep text-ink-soft hover:bg-canvas-deep/40"
                      title="立即探测该路径并恢复钉选(路径仍无效会提示失败)">
                      立即恢复
                    </button>
                    {item?.resolvedPath && item.resolvedPath !== item.overridePausedPath && (
                      <button onClick={() => putClaudeActive({ path: item.resolvedPath })}
                        className="ml-1 px-1.5 py-0.5 rounded border border-canvas-deep text-ink-soft hover:bg-canvas-deep/40"
                        title={item.resolvedPath}>
                        改钉当前回落安装
                      </button>
                    )}
                    <button onClick={clearOverride}
                      className="ml-1 px-1 py-0.5 underline text-ink-faint hover:text-ink-muted">
                      彻底清除
                    </button>
                    {clearErr && (
                      <span className="block mt-0.5 text-error">操作失败:{clearErr}</span>
                    )}
                  </div>
                )}
                {!ok && data && (
                  <div className="text-[0.75rem] text-ink-faint font-body leading-snug">{MISSING_HINT}</div>
                )}
                {/* 找到多个安装时可展开查看全部(路径+版本;标出使用中的那一个) */}
                {installs.length > 1 && (
                  <button
                    onClick={() => setExpanded((p) => ({ ...p, [row.key]: !p[row.key] }))}
                    className="mt-0.5 flex items-center gap-0.5 text-[0.75rem] text-accent hover:text-accent-hover font-body">
                    {isExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                    检测到 {installs.length} 个安装
                  </button>
                )}
              </div>
              {!ok && row.key !== 'node' && (
                launched[row.key]
                  ? <span className="text-[0.75rem] text-success font-body shrink-0">已开终端,装完点重新检测</span>
                  : row.key === 'claude'
                    // CI-2:claude 给 npm / native 两个选项(原来只有 native=官方安装器,Win 上
                    // claude.ai 常被墙;npm 走 node、看得见进度、墙内更稳)。
                    ? <div className="shrink-0 flex items-center gap-1.5">
                        <button onClick={() => install('claude', 'npm')}
                          title="npm install -g @anthropic-ai/claude-code --allow-scripts=@anthropic-ai/claude-code(走 node,看得见进度;墙内更稳)"
                          className="flex items-center gap-1 px-2.5 py-1 rounded text-[0.8125rem] font-medium text-on-accent bg-accent hover:bg-accent-hover">
                          <Download size={12} />npm 安装
                        </button>
                        <button onClick={() => install('claude', 'native')}
                          title="官方安装器(claude.ai/install;墙内可能连不上)"
                          className="px-2.5 py-1 rounded text-[0.8125rem] font-medium text-ink border border-canvas-deep hover:bg-canvas-deep/40">
                          官方安装器
                        </button>
                      </div>
                    : <button onClick={() => install(row.key)}
                        className="shrink-0 flex items-center gap-1 px-2.5 py-1 rounded text-[0.8125rem] font-medium text-on-accent bg-accent hover:bg-accent-hover">
                        <Download size={12} />安装
                      </button>
              )}
              {!ok && row.key === 'node' && (
                <span className="text-[0.75rem] text-error font-body shrink-0">缺失(请重装 node 后重开)</span>
              )}
              </div>
              {row.key === 'claude' && !ok && data && (
                <div className="mt-2.5">
                  <CliInstallerCard
                    compact
                    localInstallAllowed={localInstallAllowed}
                    onInstalled={() => check(true)}
                  />
                </div>
              )}
              {isExpanded && installs.length > 1 && (
                <div className="mt-1.5 ml-8 space-y-1">
                  {installs.map((ins) => {
                    // resolvedPath 可能是入口路径也可能是 realpath(如 node 的 execPath 已解 symlink),两头都比。
                    const active = ins.path === item?.resolvedPath || (ins.real && ins.real === item?.resolvedPath);
                    return (
                      <div key={ins.path} className="flex items-center gap-2 min-w-0">
                        <span className="text-[0.75rem] text-ink-faint font-mono truncate flex-1" title={ins.path}>{ins.path}</span>
                        {ins.version && <span className="text-[0.75rem] text-ink-faint font-mono shrink-0">{ins.version}</span>}
                        {active && <span className="text-[0.6875rem] text-success border border-success/40 rounded px-1 shrink-0">使用中</span>}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="flex items-center gap-2 pt-1">
        <button onClick={() => check(true)} disabled={checking}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded text-[0.8125rem] font-medium text-ink border border-canvas-deep hover:bg-canvas-deep/40 disabled:opacity-50">
          <RefreshCw size={12} className={checking ? 'animate-spin' : ''} />{checking ? '检测中…' : '重新检测'}
        </button>
        {onDismiss && (
          <button onClick={onDismiss} className="px-3 py-1.5 rounded text-[0.8125rem] text-ink-faint hover:text-ink font-body">
            跳过
          </button>
        )}
      </div>
    </div>
  );

  if (!asModal) return body;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 p-4">
      <div className="w-full max-w-[440px] max-h-[min(80vh,calc(var(--app-h,100dvh)-2rem))] overflow-y-auto glass-thick rounded-panel p-5 shadow-popover animate-glass-rise">
        {body}
      </div>
    </div>
  );
}
