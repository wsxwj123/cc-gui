// CK-4: Skill 市场。两个选项卡 —— 「本机」展示 ~/.claude/skills 已装;「导入」从多个
// 源仓库(Anthropic / Superpowers / 开源社区 / 科研)拉取并导入,重名内联横幅选跳过/覆盖。
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Download, Check, Loader2, RefreshCw, AlertTriangle, CloudDownload, ExternalLink, Copy, Search, Archive, Trash2, RotateCcw, X } from './Icon.jsx';
import { useMultiSelect, SelModeToggle, BatchBar, SelCheckbox } from './MultiSelect.jsx';
import { copyText } from '../utils/clipboard.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { ALL_SOURCES, marketKey, filterMarket, sortMarket, countBySource, countInstalled } from '../utils/skillMarket.js';

// r71 长列表:单源就有 864 条(composio),整列表一次性布局+绘制会卡。用浏览器原生的
// content-visibility 跳过视口外条目的渲染开销,contain-intrinsic-size 给个占位高度让
// 滚动条长度稳定。不引虚拟列表依赖,也不改 DOM 结构(选中/展开/测试定位都不受影响)。
const ROW_CV = { contentVisibility: 'auto', containIntrinsicSize: 'auto 64px' };

// CM-1:复制技能调用名。纯图标按钮(斜杠名与条目真名常重复,文本移入 tooltip),点击复制,复制后短暂打勾。
function SkillCopyBtn({ name }) {
  const [done, setDone] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  return (
    <button
      onClick={async (e) => { e.stopPropagation(); if (await copyText(`/${name}`)) { clearTimeout(timerRef.current); setDone(true); timerRef.current = setTimeout(() => setDone(false), 1200); } }}
      title={`复制调用命令「/${name}」—— 在输入框输入 /${name} 即可调用该技能`}
      className="shrink-0 flex items-center px-1.5 py-0.5 rounded text-ink-faint hover:text-ink hover:bg-canvas-deep transition-colors">
      {done ? <Check size={11} className="text-success shrink-0" /> : <Copy size={11} className="shrink-0" />}
    </button>
  );
}

// r73 统一「扩展市场」复用本组件的市场页,不复制一份技能列表:
//   marketOnly=true  → 只留「导入」页(本机/已归档仍由原 Skill 面板管,发现层才合并)
//   marketQuery      → 由外部统一搜索框驱动市场检索(受控;不传 = 用自带搜索框,行为原样)
// 两个 prop 都不传时,本组件与 r71 完全一致。
export function SkillsPanel({ marketOnly = false, marketQuery }) {
  const [tab, setTab] = useState(marketOnly ? 'import' : 'local'); // 'local' | 'import' | 'archived'
  const ms = useMultiSelect();
  const [local, setLocal] = useState([]);
  const [loadingLocal, setLoadingLocal] = useState(true);
  const [archived, setArchived] = useState([]);
  const [manageBusy, setManageBusy] = useState(null); // 归档/删除/恢复进行中的 skill id
  const [query, setQuery] = useState('');             // CM-1 本机 skill 搜索(名称+描述)

  const [sources, setSources] = useState([]);
  const sourcesRef = useRef([]);                      // 同上,供 loadOfficial 读取而不进依赖数组
  const [savedRepos, setSavedRepos] = useState([]);   // 用户导入过的自定义仓库(持久化,可点重进/删除)
  const [source, setSource] = useState('anthropic');
  const [official, setOfficial] = useState([]);
  const [officialMeta, setOfficialMeta] = useState({});
  const [loadingOff, setLoadingOff] = useState(false);
  const [offErr, setOffErr] = useState('');
  // r71 市场浏览层:搜索 / 安装状态分面 / 排序。都只作用于已加载的列表,不触发网络。
  const [ownMq, setMq] = useState('');                // 市场搜索词(id + 名称 + 描述)
  const mq = marketQuery === undefined ? ownMq : marketQuery; // 统一市场里由外部搜索框接管
  const [instFilter, setInstFilter] = useState('all'); // 'all' | 'installed' | 'available'
  const [sortBy, setSortBy] = useState('name');        // 'name' | 'name-desc' | 'source'
  const [srcCounts, setSrcCounts] = useState({});      // { [sourceId]: n } —— 只记真加载到的源,没拉过的不显示计数
  const [conflictSrc, setConflictSrc] = useState(null); // 触发重名的那条来自哪个源(全部源模式下覆盖按钮要用)
  // 限流修复:GitHub 令牌。匿名 API 60 次/小时且按出口 IP 计,共享代理出口配额常年打满 → 列表恒空。
  // 后端解析顺序 env → 手动填入(pat)→ gh 命令行登录态;这里只展示来源,令牌值永不回传前端。
  const [ghTokenSource, setGhTokenSource] = useState(null); // 'env' | 'pat' | 'gh' | null(未配置)
  const [tokenOpen, setTokenOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [tokenBusy, setTokenBusy] = useState(false);
  const [tokenMsg, setTokenMsg] = useState('');
  // CQ批次4:粘贴任意 GitHub 仓库导入。customRepo=输入框,activeRepo=已加载的自定义仓库(null=用内置源)。
  const [customRepo, setCustomRepo] = useState('');
  const [activeRepo, setActiveRepo] = useState(null);
  const [activeBranch, setActiveBranch] = useState('');   // #2 自定义仓库的指定分支('' = 默认分支)
  const [activeHost, setActiveHost] = useState('github'); // 自定义仓库所在 host:github | gitee
  const [sourcesMap, setSourcesMap] = useState({});       // #3 已装 skill 的来源 { id: {repo, branch} }
  const [sourcesReadError, setSourcesReadError] = useState(false); // 来源记录文件读取失败(≠ 没有记录)
  const [updateInfo, setUpdateInfo] = useState({});       // 检查更新结果 { id: {local, remote, hasUpdate} }
  const [checkingUpd, setCheckingUpd] = useState(false);

  const [busy, setBusy] = useState(() => new Set()); // 进行中的导入/更新集合:'all' | <skillId>(可并发,互不禁用)
  const busyAdd = (tag) => setBusy((p) => { const n = new Set(p); n.add(tag); return n; });
  const busyDel = (tag) => setBusy((p) => { if (!p.has(tag)) return p; const n = new Set(p); n.delete(tag); return n; });
  const [conflicts, setConflicts] = useState(null);
  const [notice, setNotice] = useState('');
  const [expanded, setExpanded] = useState(null);     // 展开完整简介的行:'local:<id>' | 'off:<id>' | 'arch:<id>'

  const loadLocal = useCallback(async () => {
    setLoadingLocal(true);
    try { const d = await (await fetch('/api/skills')).json(); setLocal(d.skills || []); }
    catch { /* 忽略 */ }
    // #3 同时拉来源映射(哪些本机 skill 是从 GitHub 仓库导入的 → 显示"更新")
    try {
      const s = await (await fetch('/api/skills/sources-map')).json();
      setSourcesMap(s.sources || {}); setSourcesReadError(!!s.readError);
    } catch { /* 忽略 */ }
    setLoadingLocal(false);
  }, []);

  // 检查更新(手动触发):后端对有来源记录的技能拉源 SKILL.md 的 version 与本机比对,
  // 有更新的在更新按钮上亮角标,无更新显示"已是最新",缺版本号无法比对的不标。
  const checkUpdates = useCallback(async () => {
    setCheckingUpd(true); setNotice('');
    try {
      const d = await (await fetch('/api/skills/check-updates', { method: 'POST' })).json();
      const u = d.updates || {};
      setUpdateInfo(u);
      const vals = Object.values(u);
      const n = vals.filter((x) => x.hasUpdate === true).length;
      const unknown = vals.filter((x) => x.hasUpdate === null).length;
      setNotice(n
        ? `检查完成:${n} 个技能有新版本(更新按钮已标出)`
        : `检查完成:未发现新版本${unknown ? `(${unknown} 个未声明版本号,无法比对)` : ''}`);
    } catch (e) { setNotice('错误: ' + e.message); }
    setCheckingUpd(false);
  }, []);

  // #3 更新单个 skill:从记录的来源仓库+分支重拉覆盖。
  const updateSkill = useCallback(async (id) => {
    setManageBusy(id); setNotice('');
    try {
      const r = await fetch('/api/skills/update', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '更新失败');
      await loadLocal();
      // 已更新到最新 → 清掉该技能的"有新版本"标记
      setUpdateInfo((p) => { if (!(id in p)) return p; const n = { ...p }; delete n[id]; return n; });
      setManageBusy(null); // 更新已完成,先停 spinner 再弹窗(否则用户不点弹窗则按钮无限转)
      // 远端无变化(重下内容与旧的一致)→ 明确显示"无更新",不再误报"已更新为 vX"。
      await confirmDialog(
        d.changed === false
          ? `「${id}」已是最新,无更新\n(来源 ${d.repo}${d.branch ? '@' + d.branch : ''})`
          : d.version
            ? `「${id}」已更新为 v${d.version}\n(来源 ${d.repo}${d.branch ? '@' + d.branch : ''})`
            : `「${id}」已更新到最新\n(来源 ${d.repo}${d.branch ? '@' + d.branch : ''};该 skill 未声明版本号)`,
        { confirmText: '知道了' },
      );
    } catch (e) { setNotice('错误: ' + e.message); }
    setManageBusy(null);
  }, [loadLocal]);

  const loadArchived = useCallback(async () => {
    try { const d = await (await fetch('/api/skills/archived')).json(); setArchived(d.skills || []); }
    catch { /* 忽略 */ }
  }, []);

  // 归档 / 删除 / 恢复。删除需二次确认(不可逆,需重新下载)。
  const manageSkill = useCallback(async (action, id) => {
    if (action === 'delete') {
      const ok = await confirmDialog(`删除技能「${id}」?\n\n将永久移除 ~/.claude/skills/${id},需重新下载才能恢复。`, { danger: true, confirmText: '删除' });
      if (!ok) return false;
    }
    setManageBusy(id); setNotice('');
    let done = false;
    try {
      const r = await fetch(`/api/skills/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '操作失败');
      setNotice({ archive: `已归档「${id}」—— 已停用,可在「已归档」区恢复`, delete: `已删除「${id}」`, restore: `已恢复「${id}」` }[action]);
      await Promise.all([loadLocal(), loadArchived()]);
      done = true;
    } catch (e) { setNotice('错误: ' + e.message); }
    setManageBusy(null);
    return done;
  }, [loadLocal, loadArchived]);

  // 批量删除本机已装 skill:并发调各自 POST /skills/delete(纯后端,失败 throw),删完统一刷新。
  const delOne = (id) => fetch('/api/skills/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })
    .then(async (r) => { if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || '删除失败'); } });
  const onBatchDelete = async () => {
    const res = await ms.runDelete(delOne, { noun: '个技能', nameOf: (id) => local.find((s) => s.id === id)?.name || id });
    if (res) { setNotice(res.failed.length ? `已删 ${res.ok}/${res.total} 个,${res.failed.length} 个失败` : `已删除 ${res.ok} 个技能`); loadLocal(); loadArchived(); }
  };
  // 导入页批量删除:仅作用于该源/仓库里「已装」的技能(同一单删端点并发),删完刷新源列表+本机+归档。
  const onBatchDeleteImport = async () => {
    const res = await ms.runDelete(delOne, { noun: '个已装技能', nameOf: (id) => official.find((s) => s.id === id)?.name || id });
    if (res) {
      setNotice(res.failed.length ? `已删 ${res.ok}/${res.total} 个,${res.failed.length} 个失败` : `已删除 ${res.ok} 个技能`);
      await Promise.all([activeRepo ? loadOfficial(null, activeRepo, activeBranch, activeHost) : loadOfficial(source), loadLocal(), loadArchived()]);
    }
  };

  // r71:每条都打上来源标签(合并视图的分面/列表 key 靠它;跨源 id 会撞,见 skillMarket.js)。
  const tagSource = (list, src) => (list || []).map((s) => ({ ...s, source: src }));

  const loadOfficial = useCallback(async (srcId, repo, branch, host) => {
    setLoadingOff(true); setOffErr(''); setConflicts(null); setConflictSrc(null);
    try {
      // r71「全部源」:客户端并发拉六个内置源再合并 —— 用的是同一个既有端点,不新增服务端接口。
      // 单源失败只算它自己(汇总成一行提示),不让一个源限流把整页拖成空。
      if (!repo && srcId === ALL_SOURCES) {
        const ids = sourcesRef.current.map((s) => s.id);
        // 源清单还没到(刚进面板就点了「全部源」):明说而不是给一个空列表让用户以为市场是空的。
        if (!ids.length) { setOfficial([]); setOfficialMeta({}); setOffErr('源清单尚未加载完,请点右上角刷新重试'); setLoadingOff(false); return; }
        const results = await Promise.all(ids.map(async (id) => {
          try {
            const d = await (await fetch(`/api/skills/official?source=${encodeURIComponent(id)}`)).json();
            return { id, skills: tagSource(d.skills, id), error: d.error || '' };
          } catch (e) { return { id, skills: [], error: e.message }; }
        }));
        const merged = results.flatMap((r) => r.skills);
        setOfficial(merged);
        setSrcCounts(Object.fromEntries(results.map((r) => [r.id, r.skills.length])));
        setOfficialMeta({ count: merged.length, repo: '', branch: '', truncatedDesc: merged.some((s) => !s.description) });
        const bad = results.filter((r) => r.error);
        setOffErr(bad.length ? `${bad.length} 个源加载失败:${bad.map((r) => `${r.id}(${r.error})`).join(';')}` : '');
        setLoadingOff(false);
        return;
      }
      const url = repo
        ? `/api/skills/official?repo=${encodeURIComponent(repo)}${branch ? `&branch=${encodeURIComponent(branch)}` : ''}${host && host !== 'github' ? `&host=${host}` : ''}`
        : `/api/skills/official?source=${encodeURIComponent(srcId)}`;
      const d = await (await fetch(url)).json();
      const tag = repo || srcId;
      setOfficial(tagSource(d.skills, tag));
      if (!repo) setSrcCounts((p) => ({ ...p, [srcId]: (d.skills || []).length }));
      setOfficialMeta({ count: d.count, repo: d.repo, branch: d.branch, truncatedDesc: d.truncatedDesc });
      if (d.error) setOffErr(d.error);
    } catch (e) { setOffErr(e.message); }
    setLoadingOff(false);
  }, []);

  // 限流修复:GitHub 令牌状态/保存/清除。保存成功后重拉当前列表(限流报错的加载不会进后端缓存,重拉即带令牌生效)。
  const loadTokenStatus = useCallback(async () => {
    try { const d = await (await fetch('/api/skills/github-token')).json(); setGhTokenSource(d.source || null); } catch { /* 忽略 */ }
  }, []);
  const saveToken = async () => {
    const t = tokenInput.trim();
    if (!t || tokenBusy) return;
    setTokenBusy(true); setTokenMsg('');
    try {
      // 30s 超时兜底:后端悬死时按钮不能永久卡"验证中"(AbortSignal.timeout 老 webview 可能没有,可选调用)
      const r = await fetch('/api/skills/github-token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: t }), signal: AbortSignal.timeout?.(30000) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '保存失败');
      setTokenInput(''); setTokenOpen(false);
      setGhTokenSource(d.source || 'pat');
      setNotice('GitHub 令牌已保存,仅存本机');
      if (activeRepo) loadOfficial(null, activeRepo, activeBranch, activeHost); else loadOfficial(source);
    } catch (e) { setTokenMsg(e.message); }
    setTokenBusy(false);
  };
  const clearToken = async () => {
    if (tokenBusy) return;
    setTokenBusy(true); setTokenMsg('');
    try {
      const r = await fetch('/api/skills/github-token', { method: 'DELETE' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '清除失败');
      setGhTokenSource(d.source || null);
    } catch (e) { setTokenMsg(e.message); }
    setTokenBusy(false);
  };

  // 持久化仓库列表:加载、打开、删除。(声明在 loadCustomRepo 之前,避免依赖数组 TDZ)
  const loadSavedRepos = useCallback(async () => {
    try { const d = await (await fetch('/api/skills/repos')).json(); setSavedRepos(d.repos || []); } catch { /* 忽略 */ }
  }, []);
  const openSavedRepo = useCallback((r) => {
    const host = r.host || 'github';
    setActiveRepo(r.repo); setActiveBranch(r.branch || ''); setActiveHost(host); setCustomRepo('');
    loadOfficial(null, r.repo, r.branch || '', host);
  }, [loadOfficial]);
  const deleteSavedRepo = useCallback(async (r) => {
    try {
      await fetch('/api/skills/repos', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: r.repo, branch: r.branch || '', host: r.host || 'github' }),
      });
    } catch { /* 忽略 */ }
    await loadSavedRepos();
  }, [loadSavedRepos]);

  // 解析 owner/repo、owner/repo@branch、或 GitHub/Gitee 地址(含 /tree/<branch>)→ 加载该仓库/分支的 skill。
  const loadCustomRepo = useCallback(() => {
    const raw = customRepo.trim();
    // 识别 host:gitee.com → gitee,github.com 或裸 owner/repo → github。其它完整 URL(gitlab 等)明确拒,
    // 否则兜底 regex 会把 `xxx.com/owner` 误当 owner/repo 拿去请求得到误导性 404。
    let host = 'github';
    if (/(^|\/\/|\.)gitee\.com\//i.test(raw)) host = 'gitee';
    else if (/^https?:\/\//i.test(raw) && !/(^|\/\/|\.)github\.com\//i.test(raw)) {
      setOffErr('仅支持 GitHub 与 Gitee 仓库'); return;
    }
    const domain = host === 'gitee' ? 'gitee\\.com' : 'github\\.com';
    let repo = '', branch = '';
    let m = raw.match(new RegExp(`${domain}\\/([\\w.-]+\\/[\\w.-]+?)(?:\\.git)?\\/tree\\/([\\w./-]+?)\\/?$`, 'i')); // …/tree/<branch>
    if (m) { repo = m[1]; branch = m[2]; }
    else if ((m = raw.match(/^([\w.-]+\/[\w.-]+?)@([\w.\/-]+)$/))) { repo = m[1]; branch = m[2]; } // owner/repo@branch
    else if ((m = raw.match(new RegExp(`(?:${domain}\\/)?([\\w.-]+\\/[\\w.-]+?)(?:\\.git|\\/.*)?$`, 'i')))) { repo = m[1]; }
    if (!repo) { setOffErr('请输入 owner/repo、owner/repo@分支 或 GitHub/Gitee 仓库地址(可含 /tree/分支)'); return; }
    setActiveRepo(repo);
    setActiveBranch(branch);
    setActiveHost(host);
    loadOfficial(null, repo, branch, host).then(() => loadSavedRepos()); // 拉取成功后端已记住,刷新常驻列表
  }, [customRepo, loadOfficial, loadSavedRepos]);

  useEffect(() => { loadLocal(); loadArchived(); }, [loadLocal, loadArchived]);
  // 切 tab / 切源 / 切仓库复位多选:选中集是 id 集合,换列表后残留 id 会误删新列表外的技能。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { ms.exit(); }, [tab, source, activeRepo, activeBranch, activeHost]);
  useEffect(() => {
    // sourcesRef 与 state 同步写:loadOfficial 的「全部源」分支要读源清单,但它的依赖数组
    // 必须保持空(挂到 sources 上会让身份变化再触发一次已加载源的重拉)。
    fetch('/api/skills/sources').then((r) => r.json()).then((d) => { sourcesRef.current = d.sources || []; setSources(d.sources || []); }).catch(() => {});
    loadSavedRepos();
  }, [loadSavedRepos]);
  useEffect(() => { if (tab === 'import' && !activeRepo) loadOfficial(source); }, [tab, source, activeRepo, loadOfficial]);
  useEffect(() => { if (tab === 'import') loadTokenStatus(); }, [tab, loadTokenStatus]); // 限流修复:进导入页才查令牌状态(后端有 5 分钟缓存)

  // srcOverride:r71「全部源」合并视图下每条自带来源,必须按条目的源装,否则 source='__all__'
  // 传到后端会静默回落成 SOURCES[0](装错仓库的同名 skill)。其余路径行为不变。
  const runImport = async (ids, overwrite, tag, isUpdate = false, srcOverride = null) => {
    if (!ids.length) return;
    busyAdd(tag); setNotice('');
    try {
      const r = await fetch('/api/skills/import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(activeRepo ? { repo: activeRepo, branch: activeBranch, host: activeHost, ids, overwrite } : { source: srcOverride || source, ids, overwrite }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '导入失败');
      if (!overwrite && d.conflicts?.length) {
        setConflicts(d.conflicts);
        setConflictSrc(srcOverride || null); // 覆盖按钮要用同一个源重发,否则合并视图下会装错仓库
        if (d.imported?.length) setNotice(`已导入 ${d.imported.length} 个新 skill`);
      } else {
        const parts = [];
        if (d.imported?.length) parts.push(`导入 ${d.imported.length}`);
        if (d.failed?.length) parts.push(`失败 ${d.failed.length}`);
        setNotice(parts.join(' · ') || '完成');
        setConflicts(null);
        busyDel(tag); // 先停 spinner 再弹窗(否则用户不点弹窗则按钮无限转)
        const names = (d.imported || []).map((x) => (typeof x === 'string' ? x : x.id || x.name)).filter(Boolean);
        // 失败详情:后端 failed[] 每项带 error,弹窗逐条列出(最多 5 条防长列表,超出计数说明)。
        const failDetail = d.failed?.length
          ? `\n\n失败详情:\n${d.failed.slice(0, 5).map((f) => `· ${f.id}:${f.error || '未知错误'}`).join('\n')}${d.failed.length > 5 ? `\n· …及其余 ${d.failed.length - 5} 个(略)` : ''}`
          : '';
        // 坏元数据说明:装入成功但 SKILL.md 未解析到名称(列表以目录名显示并打「元数据缺失」标)。
        const badMetaNote = d.badMeta?.length
          ? `\n\n注意:「${d.badMeta.slice(0, 5).join('、')}${d.badMeta.length > 5 ? ` 等 ${d.badMeta.length} 个` : ''}」的 SKILL.md 未解析到名称(frontmatter 缺失或格式有误),已按目录名装入`
          : '';
        // 与技能更新/插件操作一致:导入/更新成功弹窗(此前仅面板内小字,面板外看不到)。
        // 更新覆盖路径(已装·可更新覆盖)一律弹,给"已更新覆盖"专属文案,不再误报"已导入"。
        if (isUpdate) {
          await confirmDialog(
            d.imported?.length
              ? `已用最新版本覆盖技能「${names.join('、') || ids.join('、')}」${badMetaNote}`
              : (d.failed?.length ? `更新失败:${(d.failed[0]?.error) || '未知错误'}` : `「${ids.join('、')}」无变化`),
            { confirmText: '知道了' },
          );
        } else if (d.imported?.length) {
          await confirmDialog(
            `已导入 ${d.imported.length} 个技能${d.failed?.length ? `,${d.failed.length} 个失败` : ''}${names.length ? `\n(${names.slice(0, 8).join('、')})` : ''}`
              + `\n\n在输入框输入 /技能名 即可调用(如 /${names[0] || ids[0]})${failDetail}${badMetaNote}`,
            { confirmText: '知道了' },
          );
        } else if (d.failed?.length) {
          // 全部失败:此前只有面板小字"失败 N",不给原因;弹窗逐条列出 id+error。
          await confirmDialog(`导入失败 ${d.failed.length} 个技能${failDetail}`, { confirmText: '知道了' });
        }
      }
      await Promise.all([activeRepo ? loadOfficial(null, activeRepo, activeBranch, activeHost) : loadOfficial(source), loadLocal()]);
    } catch (e) { setNotice('错误: ' + e.message); }
    busyDel(tag);
  };

  // r71 市场视图:先按搜索/安装状态筛,再排序。全部在客户端,不触发网络。
  // 「全部源」下来源分面靠 srcCounts + 顶部按钮行(点某个源即窄化到该源,与既有交互同一套)。
  const isAllSources = !activeRepo && source === ALL_SOURCES;
  const sourceOrder = useMemo(() => sources.map((s) => s.id), [sources]);
  const marketView = useMemo(
    () => sortMarket(filterMarket(official, { q: mq, installed: instFilter }), sortBy, sourceOrder),
    [official, mq, instFilter, sortBy, sourceOrder],
  );
  const marketStats = useMemo(() => countInstalled(official), [official]);
  const loadedCounts = useMemo(() => (isAllSources ? countBySource(official) : srcCounts), [isAllSources, official, srcCounts]);
  const srcName = useMemo(() => Object.fromEntries(sources.map((s) => [s.id, s.name])), [sources]);

  const notInstalled = official.filter((s) => !s.installed);
  // r124:已完成过一次加载(成功或失败)。首帧还没发请求时 officialMeta 是 {} 且没有报错,不算"0 条"。
  const offSettled = !!offErr || officialMeta.count !== undefined;
  // 一个技能都没扫到(0 条)≠ 全部已装:只在单个源下、加载完成、列表为空时成立。
  const marketNoneFound = !loadingOff && offSettled && !isAllSources && official.length === 0;
  const installedIds = [...new Set(official.filter((s) => s.installed).map((s) => s.id))]; // 导入页多选/全选的可选集(合并视图下同 id 可能来自两个源,按磁盘 id 去重)
  const hasSources = Object.keys(sourcesMap).length > 0; // 有来源记录 = 能比对更新
  // CM-1:本机 skill 按关键词过滤(名称 + 描述,大小写不敏感)。
  // 检查更新后把"有新版本"的置顶(stable sort,组内保持原序),免得用户逐条翻找。
  const filteredLocal = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = q ? local.filter((s) => `${s.id} ${s.name} ${s.description}`.toLowerCase().includes(q)) : local;
    if (Object.values(updateInfo).some((u) => u?.hasUpdate)) {
      list = [...list].sort((a, b) => (updateInfo[b.id]?.hasUpdate ? 1 : 0) - (updateInfo[a.id]?.hasUpdate ? 1 : 0));
    }
    return list;
  }, [local, query, updateInfo]);
  const tabBtn = (id, label, count) => (
    <button onClick={() => setTab(id)}
      className={`flex items-center gap-1.5 px-3 py-1.5 text-[0.8125rem] font-body rounded-lg transition-colors ${
        tab === id ? 'bg-accent text-on-accent' : 'text-ink-muted hover:text-ink hover:bg-canvas-deep'}`}>
      {label}{typeof count === 'number' && <span className="font-mono opacity-70">{count}</span>}
    </button>
  );

  // r75:多选+刷新两个头部按钮抽成片段——独立面板渲染在页签行右端(原样);
  // marketOnly(市场页挂载)时页签被藏,单独一行只剩俩图标很怪,改并入「全部源」筹码行右端。
  const headerBtns = (
    <div className="ml-auto flex items-center gap-1">
      {((tab === 'local' && local.length > 0) || (tab === 'import' && installedIds.length > 0)) &&
        <SelModeToggle selMode={ms.selMode} onToggle={() => (ms.selMode ? ms.exit() : ms.enter())} size={13} />}
      <button onClick={tab === 'local' ? loadLocal : tab === 'archived' ? loadArchived : () => (activeRepo ? loadOfficial(null, activeRepo, activeBranch, activeHost) : loadOfficial(source))} disabled={loadingLocal || loadingOff}
        className="p-1.5 text-ink-faint hover:text-ink rounded disabled:opacity-40" title="刷新">
        <RefreshCw size={13} className={(loadingLocal || loadingOff) ? 'animate-spin' : ''} />
      </button>
    </div>
  );

  return (
    <div className="px-4 py-4 space-y-4 overflow-y-auto h-full">
      {!marketOnly && (
        <div className="flex items-center gap-1.5">
          {tabBtn('local', '本机 Skill', local.length)}
          {tabBtn('import', '导入', null)}
          {tabBtn('archived', '已归档', archived.length)}
          {headerBtns}
        </div>
      )}

      {tab === 'local' ? (
        <>
          {/* CM-1 搜索框:按名称 + 描述检索 */}
          <div className="relative">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-ghost" />
            <input
              type="text" value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索技能（名称 / 描述）..."
              className="w-full bg-canvas border border-canvas-deep rounded-lg pl-8 pr-3 py-1.5 text-xs text-ink placeholder-ink-ghost focus:outline-none focus:border-accent/40 font-body" />
          </div>
          {/* 手动检查更新:仅对有来源记录(从 GitHub/Gitee 导入)的技能有效,不自动轮询。
              无来源记录时按钮置灰而非隐藏 —— 隐藏会让用户以为本机根本没有"检查更新"这个功能,
              title 说明为什么不可用(以及来源记录读取失败这一种故障)。 */}
          <button onClick={checkUpdates} disabled={checkingUpd || !!manageBusy || !hasSources}
            title={hasSources ? undefined : (sourcesReadError
              ? '来源记录文件读取失败,当前无法比对更新。'
              : '仅通过导入页安装的技能有来源记录,可比对更新。手动安装或同步的技能无来源记录。')}
            className="flex items-center gap-1.5 px-2.5 py-1 text-[0.75rem] font-body rounded-md border border-canvas-deep text-ink-muted hover:text-ink hover:bg-canvas-deep transition-colors disabled:opacity-50">
            {checkingUpd ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
            检查更新(比对来源仓库的版本号)
          </button>
          {notice && <div className="text-[0.75rem] text-ink-soft bg-canvas-deep/60 border border-canvas-deep rounded px-2 py-1.5">{notice}</div>}
          {ms.selMode && <BatchBar count={ms.count} busy={ms.busy} onDelete={onBatchDelete} onExit={ms.exit} noun="个技能"
            allIds={filteredLocal.map((s) => s.id)} onSetAll={ms.setAll} selectedSet={ms.selected} />}
          {filteredLocal.length > 0 ? (
            <div className="space-y-2">
              {filteredLocal.map((s) => (
                <div key={s.id} onClick={() => (ms.selMode ? ms.toggle(s.id) : setExpanded((p) => p === `local:${s.id}` ? null : `local:${s.id}`))}
                  className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 cursor-pointer" title="点击展开/收起完整简介">
                  <div className="flex items-center gap-2">
                    {ms.selMode && <SelCheckbox checked={ms.selected.has(s.id)} onClick={() => ms.toggle(s.id)} />}
                    <span className="text-xs font-medium font-body text-ink truncate flex-1" title={s.id}>{s.name}</span>
                    {s.metaMissing && (
                      <span className="shrink-0 text-[0.6875rem] px-1 py-px bg-amber-500/10 text-amber-600 border border-amber-500/30 rounded font-body"
                        title="SKILL.md 缺失或 frontmatter 未解析到名称,当前以目录名显示;claude 可能无法正确识别该技能">
                        元数据缺失
                      </span>
                    )}
                    {s.version && <span className="shrink-0 text-[0.75rem] px-1 py-px bg-canvas-deep text-ink-faint rounded font-mono">v{s.version}</span>}
                    <SkillCopyBtn name={s.id} />
                    {sourcesMap[s.id]?.repo && (() => {
                      const u = updateInfo[s.id]; // 检查更新结果:true=有新版本(亮角标) false=已是最新 null/无=未比对
                      return (
                        <>
                          {u?.hasUpdate === false && <span className="shrink-0 text-[0.6875rem] text-ink-faint font-body">已是最新</span>}
                          <button onClick={(e) => { e.stopPropagation(); updateSkill(s.id); }} disabled={!!manageBusy}
                            title={u?.hasUpdate
                              ? `有新版本 v${u.remote}(本机 v${u.local})—— 点击从 ${sourcesMap[s.id].repo} 更新`
                              : `从来源更新 —— ${sourcesMap[s.id].repo}${sourcesMap[s.id].branch ? '@' + sourcesMap[s.id].branch : ''},覆盖本机旧版本`}
                            className={`relative shrink-0 p-1 rounded hover:bg-accent/10 disabled:opacity-50 ${u?.hasUpdate ? 'text-accent' : 'text-ink-faint hover:text-accent'}`}>
                            {manageBusy === s.id ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                            {u?.hasUpdate === true && <span className="absolute top-0 right-0 w-1.5 h-1.5 rounded-full bg-accent" />}
                          </button>
                        </>
                      );
                    })()}
                    {!ms.selMode && (<>
                    <button onClick={(e) => { e.stopPropagation(); manageSkill('archive', s.id); }} disabled={!!manageBusy}
                      title="归档 —— 移出加载目录停用,可在「已归档」恢复"
                      className="shrink-0 p-1 rounded text-ink-faint hover:text-ink hover:bg-canvas-deep disabled:opacity-50">
                      {manageBusy === s.id ? <Loader2 size={12} className="animate-spin" /> : <Archive size={12} />}
                    </button>
                    <button onClick={(e) => { e.stopPropagation(); manageSkill('delete', s.id); }} disabled={!!manageBusy}
                      title="删除 —— 永久移除,需重新下载"
                      className="shrink-0 p-1 rounded text-ink-faint hover:text-error hover:bg-error/10 disabled:opacity-50">
                      <Trash2 size={12} />
                    </button>
                    </>)}
                  </div>
                  {s.description && <div className={`text-[0.75rem] text-ink-muted font-body mt-1 ${expanded === `local:${s.id}` ? 'whitespace-pre-wrap' : 'line-clamp-2'}`}>{s.description}</div>}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-xs text-ink-faint font-body py-6 text-center bg-canvas-warm border border-canvas-deep rounded-lg space-y-3">
              <div>{loadingLocal ? '加载中…' : query.trim() ? `没有匹配「${query.trim()}」的技能` : '~/.claude/skills 下没有 skill'}</div>
              {/* 空态 CTA:直接进「导入」页从市场装,不让用户面对死胡同 */}
              {!loadingLocal && !query.trim() && (
                <button onClick={() => setTab('import')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-accent text-on-accent text-[0.8125rem] font-medium hover:bg-accent/90 transition-colors">
                  <CloudDownload size={13} />从市场导入技能
                </button>
              )}
            </div>
          )}
        </>
      ) : tab === 'archived' ? (
        <>
          {notice && <div className="text-[0.75rem] text-ink-soft bg-canvas-deep/60 border border-canvas-deep rounded px-2 py-1.5">{notice}</div>}
          <div className="text-[0.75rem] text-ink-faint font-body">归档的技能已移出加载目录,claude 不再使用;恢复后重新生效。</div>
          {archived.length > 0 ? (
            <div className="space-y-2">
              {archived.map((s) => (
                <div key={s.id} onClick={() => setExpanded((p) => p === `arch:${s.id}` ? null : `arch:${s.id}`)}
                  className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 cursor-pointer" title="点击展开/收起完整简介">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium font-body text-ink-muted truncate flex-1" title={s.id}>{s.name}</span>
                    <button onClick={(e) => { e.stopPropagation(); manageSkill('restore', s.id); }} disabled={!!manageBusy}
                      className="shrink-0 text-[0.75rem] px-2 py-0.5 rounded bg-accent/10 text-accent hover:bg-accent/20 flex items-center gap-1 disabled:opacity-50">
                      {manageBusy === s.id ? <Loader2 size={10} className="animate-spin" /> : <RotateCcw size={10} />}恢复
                    </button>
                    <button onClick={(e) => { e.stopPropagation(); manageSkill('delete', s.id); }} disabled={!!manageBusy}
                      title="彻底删除归档"
                      className="shrink-0 p-1 rounded text-ink-faint hover:text-error hover:bg-error/10 disabled:opacity-50">
                      <Trash2 size={12} />
                    </button>
                  </div>
                  {s.description && <div className={`text-[0.75rem] text-ink-muted font-body mt-1 ${expanded === `arch:${s.id}` ? 'whitespace-pre-wrap' : 'line-clamp-2'}`}>{s.description}</div>}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-xs text-ink-faint font-body py-6 text-center bg-canvas-warm border border-canvas-deep rounded-lg">没有已归档的技能</div>
          )}
        </>
      ) : (
        <>
          {/* r74 分工互链:独立技能面板的导入页保留原样,加一行指到扩展市场(那里
              还有插件与 MCP);marketOnly(=被市场页挂载)时不显示,免得自己指自己。 */}
          {!marketOnly && (
            <button data-testid="skills-goto-market"
              onClick={() => window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'market' } }))}
              className="self-start text-[0.75rem] text-ink-faint hover:text-accent font-body">
              技能 / 插件 / MCP 一站浏览见「扩展市场」→
            </button>
          )}
          {/* 源选择 = r71 的来源分面:「全部源」合并六源,其余按钮点选即窄化到单个源。
              计数只在该源真加载过之后出现(没拉到的源不显示数字,不编造)。 */}
          <div className="flex flex-wrap items-center gap-1.5" data-testid="market-source-facet">
            {[{ id: ALL_SOURCES, name: '全部源' }, ...sources].map((s) => {
              const n = s.id === ALL_SOURCES ? (isAllSources ? official.length : undefined) : loadedCounts[s.id];
              return (
                <button key={s.id} data-testid="market-source-chip" data-source={s.id}
                  onClick={() => { setActiveRepo(null); setActiveBranch(''); setCustomRepo(''); setSource(s.id); }}
                  title={s.id === ALL_SOURCES ? '合并六个内置源(各源分别请求,单源失败不影响其它源)' : undefined}
                  className={`px-2.5 py-1 text-[0.75rem] font-body rounded-md border transition-colors ${
                    !activeRepo && source === s.id ? 'border-accent text-accent bg-accent/10' : 'border-canvas-deep text-ink-muted hover:text-ink'}`}>
                  {s.name}
                  {typeof n === 'number' && <span className="ml-1 font-mono opacity-70" data-testid="market-source-count">{n}</span>}
                </button>
              );
            })}
            {marketOnly && headerBtns}
          </div>
          {/* CQ批次4:粘贴任意 GitHub 仓库一键导入其全部 skill */}
          <div className="flex gap-1.5">
            <input
              type="text" value={customRepo}
              onChange={(e) => setCustomRepo(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing && e.keyCode !== 229) { e.preventDefault(); loadCustomRepo(); } }}
              placeholder="owner/repo、@分支、或 GitHub/Gitee 仓库地址(含 /tree/分支)"
              className="flex-1 min-w-0 bg-canvas border border-canvas-deep rounded-md px-2 py-1 text-[0.75rem] text-ink placeholder-ink-ghost focus:outline-none focus:border-accent/40 font-mono" />
            <button onClick={loadCustomRepo} disabled={loadingOff || !customRepo.trim()}
              className="shrink-0 px-2.5 py-1 rounded-md bg-accent text-on-accent text-[0.75rem] font-body hover:bg-accent-hover disabled:opacity-50">
              拉取仓库
            </button>
          </div>
          {/* 导入过的仓库常驻列表(持久化):点仓库名重进,× 从列表删除(不影响已装 skill) */}
          {savedRepos.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {savedRepos.map((r) => {
                const rhost = r.host || 'github';
                const label = `${r.repo}${r.branch ? '@' + r.branch : ''}`;
                const active = activeRepo === r.repo && (activeBranch || '') === (r.branch || '') && activeHost === rhost;
                return (
                  <span key={`${rhost}:${label}`}
                    className={`inline-flex items-center gap-1 pl-2 pr-1 py-1 text-[0.75rem] font-mono rounded-md border transition-colors ${
                      active ? 'border-accent text-accent bg-accent/10' : 'border-canvas-deep text-ink-muted'}`}>
                    {rhost === 'gitee' && <span className="text-[0.6875rem] px-1 rounded bg-red-500/15 text-red-500 shrink-0">Gitee</span>}
                    <button onClick={() => openSavedRepo(r)} className="hover:text-accent max-w-[180px] truncate" title={`打开 ${rhost === 'gitee' ? 'Gitee: ' : ''}${label}`}>{label}</button>
                    <button onClick={() => deleteSavedRepo(r)} title="从列表删除(不删已装 skill)"
                      className="p-0.5 rounded text-ink-faint hover:text-error hover:bg-error/10"><X size={11} /></button>
                  </span>
                );
              })}
            </div>
          )}
          {activeRepo ? (
            <div className="flex items-center gap-2 text-[0.75rem] text-ink-faint font-mono">
              <span className="text-accent">{activeHost === 'gitee' ? 'Gitee ' : ''}仓库:{activeRepo}{(officialMeta.branch || activeBranch) ? `@${officialMeta.branch || activeBranch}` : ''}</span>
              <button onClick={() => { setActiveRepo(null); setActiveBranch(''); setActiveHost('github'); setCustomRepo(''); }} className="text-ink-faint hover:text-ink underline">返回内置源</button>
            </div>
          ) : sources.find((s) => s.id === source)?.url && (
            <a href={sources.find((s) => s.id === source).url} target="_blank" rel="noreferrer"
              className="inline-flex items-center gap-1 text-[0.75rem] text-ink-faint hover:text-accent font-mono">
              <ExternalLink size={10} />{officialMeta.repo || sources.find((s) => s.id === source).url}
            </a>
          )}

          {/* 限流修复:GitHub 令牌一行状态 + 按需展开输入。填入后 GitHub 接口配额 60 次/小时/IP → 5000 次/小时/令牌。 */}
          <div className="text-[0.75rem] text-ink-faint font-body flex items-center gap-1.5 flex-wrap">
            <span>
              GitHub 令牌:{ghTokenSource
                ? ({ env: '已配置(环境变量)', pat: '已配置(手动填入)', gh: '已配置(自动使用 gh 命令行登录态)' }[ghTokenSource] || '已配置')
                : '未配置(匿名接口限 60 次/小时,按出口 IP 计,共享代理易被打满)'}
            </span>
            {ghTokenSource === 'pat' ? (
              <button onClick={clearToken} disabled={tokenBusy} className="underline hover:text-error disabled:opacity-50">清除</button>
            ) : (
              <button onClick={() => { setTokenOpen((v) => !v); setTokenMsg(''); }} className="underline hover:text-accent">
                {tokenOpen ? '收起' : '填入令牌'}
              </button>
            )}
            {tokenMsg && !tokenOpen && <span className="text-error">{tokenMsg}</span>}
          </div>
          {tokenOpen && ghTokenSource !== 'pat' && (
            <div className="space-y-1">
              <div className="flex gap-1.5">
                <input
                  type="password" value={tokenInput} autoComplete="off"
                  onChange={(e) => setTokenInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing) { e.preventDefault(); saveToken(); } }}
                  placeholder="粘贴 GitHub 令牌(仅需 public_repo 读权限)"
                  className="flex-1 min-w-0 bg-canvas border border-canvas-deep rounded-md px-2 py-1 text-[0.75rem] text-ink placeholder-ink-ghost focus:outline-none focus:border-accent/40 font-mono" />
                <button onClick={saveToken} disabled={tokenBusy || !tokenInput.trim()}
                  className="shrink-0 px-2.5 py-1 rounded-md bg-accent text-on-accent text-[0.75rem] font-body hover:bg-accent-hover disabled:opacity-50">
                  {tokenBusy ? '验证中…' : '保存'}
                </button>
              </div>
              <div className="text-[0.75rem] text-ink-faint font-body">令牌在 github.com → Settings → Developer settings → Personal access tokens 生成,仅保存在本机配置目录;若本机已安装并登录 gh 命令行工具则无需填写。</div>
              {tokenMsg && <div className="text-[0.75rem] text-error font-body">{tokenMsg}</div>}
            </div>
          )}
          {offErr && <div className="text-[0.75rem] text-error bg-error/10 border border-error/20 rounded px-2 py-1.5 break-all">{offErr}</div>}
          {notice && <div className="text-[0.75rem] text-ink-soft bg-canvas-deep/60 border border-canvas-deep rounded px-2 py-1.5">{notice}</div>}

          {/* r71 浏览控件:搜索 + 安装状态分面 + 排序。三者都只筛已加载的列表,不发请求。
              条目真实字段只有 id/名称/描述/版本/已安装,所以没有分类与热度维度,排序也只有名称与来源。 */}
          {marketQuery === undefined && (
          <div className="relative">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-ghost" />
            <input
              type="text" value={mq} onChange={(e) => setMq(e.target.value)} data-testid="market-search"
              placeholder="搜索市场技能（名称 / 描述，多个词需全部命中）..."
              className="w-full bg-canvas border border-canvas-deep rounded-lg pl-8 pr-3 py-1.5 text-xs text-ink placeholder-ink-ghost focus:outline-none focus:border-accent/40 font-body" />
          </div>
          )}
          <div className="flex items-center gap-1.5 flex-wrap text-[0.75rem] font-body">
            {[['all', '全部', marketStats.total], ['available', '未安装', marketStats.available], ['installed', '已安装', marketStats.installed]].map(([v, label, n]) => (
              <button key={v} data-testid="market-installed-filter" data-value={v} onClick={() => setInstFilter(v)}
                className={`px-2 py-0.5 rounded-md border transition-colors ${
                  instFilter === v ? 'border-accent text-accent bg-accent/10' : 'border-canvas-deep text-ink-muted hover:text-ink'}`}>
                {label}<span className="ml-1 font-mono opacity-70">{n}</span>
              </button>
            ))}
            <select value={sortBy} onChange={(e) => setSortBy(e.target.value)} data-testid="market-sort"
              title="排序依据。条目没有更新时间与下载量字段,故只按名称或来源排。"
              className="ml-auto bg-canvas border border-canvas-deep rounded-md px-1.5 py-0.5 text-[0.75rem] text-ink-muted focus:outline-none focus:border-accent/40">
              <option value="name">名称 A→Z</option>
              <option value="name-desc">名称 Z→A</option>
              <option value="source">按来源</option>
            </select>
          </div>
          {(mq.trim() || instFilter !== 'all') && (
            <div className="text-[0.75rem] text-ink-faint font-body" data-testid="market-result-count">
              命中 {marketView.length} / {official.length} 条
            </div>
          )}

          {/* 批量删除该源里已装的技能:未装项不可选(没有可删的东西) */}
          {ms.selMode && <BatchBar count={ms.count} busy={ms.busy} onDelete={onBatchDeleteImport} onExit={ms.exit} noun="个已装技能"
            allIds={installedIds} onSetAll={ms.setAll} selectedSet={ms.selected} />}
          {officialMeta.truncatedDesc && (
            <div className="text-[0.75rem] text-ink-faint font-body">
              {isAllSources
                ? '条目较多的源(Composio / Hermes)仅列名称,不预取描述;这些条目按名称检索,导入后可在本机查看完整描述。'
                : '该源 skill 较多,仅列名称(不预取描述);导入后可在本机查看。'}
            </div>
          )}

          {/* 重名裁决 */}
          {conflicts && conflicts.length > 0 && (
            <div className="text-[0.75rem] bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
              <div className="flex items-center gap-1.5 text-amber-700 font-medium mb-1"><AlertTriangle size={12} />{conflicts.length} 个 skill 已存在</div>
              <div className="text-ink-muted font-mono break-all mb-2">{conflicts.join(', ')}</div>
              <div className="text-ink-muted mb-2">覆盖会用此源版本替换本机同名 skill(本机改动会丢失)。</div>
              <div className="flex items-center gap-2">
                <button onClick={() => { setConflicts(null); setNotice('已跳过重名 skill'); }}
                  className="px-2.5 py-1 rounded text-[0.75rem] font-medium border border-canvas-deep text-ink-soft hover:bg-canvas-deep">跳过</button>
                <button onClick={() => runImport(conflicts, true, 'all', false, conflictSrc)} disabled={busy.has('all')}
                  className="px-2.5 py-1 rounded text-[0.75rem] font-medium text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50 flex items-center gap-1">
                  {busy.has('all') && <Loader2 size={11} className="animate-spin" />}覆盖
                </button>
              </div>
            </div>
          )}

          {/* 一键导入全部只在单个源下可用:合并视图里条目分属六个仓库,一次调用只能带一个 source,
              硬装会把同名 skill 从错误的仓库装进来。选定单个源后按钮恢复。 */}
          {/* r124:按钮文字原按"未装数为 0"写「此源已全部安装」,仓库里一个技能都没扫到(0 条)也被这么说,
              根目录放 SKILL.md 的仓库正是这样被误报成已导入。0 条时不渲染这颗按钮,改成说明;
              加载失败同样是 0 条,但原因已在上方红框里,这里只说列表为空。 */}
          {marketNoneFound ? (
            <div className="text-[0.75rem] text-ink-muted font-body bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2" data-testid="market-none-found">
              {offErr
                ? '技能列表为空:本次加载失败,原因见上方提示;处理后可点右上角刷新重试。'
                : '这个仓库里没有找到技能(SKILL.md):技能仓库需在根目录或某个子目录下包含 SKILL.md 文件。'}
            </div>
          ) : (
          <button onClick={() => runImport(notInstalled.map((s) => s.id), false, 'all')}
            disabled={loadingOff || busy.size > 0 || notInstalled.length === 0 || ms.selMode || isAllSources}
            title={isAllSources ? '合并视图不支持整批导入,请先在上方选定单个来源' : undefined}
            className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-accent text-on-accent text-[0.8125rem] font-medium hover:bg-accent/90 transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
            {busy.has('all') ? <Loader2 size={13} className="animate-spin" /> : <CloudDownload size={13} />}
            {loadingOff ? '加载中…' : isAllSources ? '选定单个来源后可一键导入' : notInstalled.length === 0 ? '此源已全部安装' : `一键导入全部(${notInstalled.length})`}
          </button>
          )}

          {loadingOff ? (
            <div className="text-xs text-ink-faint font-body py-6 text-center flex items-center justify-center gap-2"><Loader2 size={14} className="animate-spin" />加载…</div>
          ) : marketView.length === 0 && official.length > 0 ? (
            <div className="text-xs text-ink-faint font-body py-6 text-center bg-canvas-warm border border-canvas-deep rounded-lg" data-testid="market-empty">
              没有匹配的技能{mq.trim() ? `（搜索「${mq.trim()}」）` : ''}
            </div>
          ) : (
            <div className="space-y-2" data-testid="market-list">
              {marketView.map((s) => {
                const k = marketKey(s); // 跨源 id 会撞(实测 19 个),列表 key / 展开态 / 忙碌标记一律用它
                return (
                <div key={k} data-testid="market-row" style={ROW_CV}
                  onClick={() => (ms.selMode ? (s.installed && ms.toggle(s.id)) : setExpanded((p) => p === `off:${k}` ? null : `off:${k}`))}
                  className={`bg-canvas-warm border border-canvas-deep rounded-lg p-3 cursor-pointer ${ms.selMode && !s.installed ? 'opacity-40' : ''}`}
                  title={ms.selMode ? (s.installed ? '点击勾选' : '未安装,无可删除') : '点击展开/收起完整简介'}>
                  <div className="flex items-center gap-2">
                    {ms.selMode && s.installed && <SelCheckbox checked={ms.selected.has(s.id)} onClick={() => ms.toggle(s.id)} />}
                    <span className="text-xs font-medium font-body text-ink truncate flex-1" title={s.id}>{s.name}</span>
                    {isAllSources && s.source && (
                      <span className="shrink-0 text-[0.6875rem] px-1 py-px bg-canvas-deep text-ink-faint rounded font-body" data-testid="market-row-source">
                        {srcName[s.source] || s.source}
                      </span>
                    )}
                    {s.version && <span className="shrink-0 text-[0.75rem] px-1 py-px bg-canvas-deep text-ink-faint rounded font-mono">v{s.version}</span>}
                    <SkillCopyBtn name={s.id} />
                    {ms.selMode ? null : s.installed ? (
                      <>
                      <button onClick={(e) => { e.stopPropagation(); runImport([s.id], true, k, true, s.source); }} disabled={busy.has(k) || busy.has('all')}
                        className="shrink-0 text-[0.75rem] px-2 py-0.5 rounded border border-canvas-deep text-ink-faint hover:text-ink hover:bg-canvas-deep flex items-center gap-1 disabled:opacity-50" title="已安装 — 点击用该源最新版本覆盖">
                        {busy.has(k) ? <Loader2 size={10} className="animate-spin" /> : <Check size={10} className="text-success" />}已装·可更新覆盖
                      </button>
                      <button onClick={async (e) => {
                          e.stopPropagation();
                          if (await manageSkill('delete', s.id)) { activeRepo ? loadOfficial(null, activeRepo, activeBranch, activeHost) : loadOfficial(source); }
                        }} disabled={!!manageBusy || busy.has(k) || busy.has('all')}
                        className="shrink-0 p-1 rounded text-ink-faint hover:text-error hover:bg-canvas-deep disabled:opacity-50" title="删除本机已装的该技能(永久移除,需重新下载)">
                        {manageBusy === s.id ? <Loader2 size={11} className="animate-spin" /> : <Trash2 size={11} />}
                      </button>
                      </>
                    ) : (
                      <button onClick={(e) => { e.stopPropagation(); runImport([s.id], false, k, false, s.source); }} disabled={busy.has(k) || busy.has('all')}
                        className="shrink-0 text-[0.75rem] px-2 py-0.5 rounded bg-accent/10 text-accent hover:bg-accent/20 flex items-center gap-1 disabled:opacity-50">
                        {busy.has(k) ? <Loader2 size={10} className="animate-spin" /> : <Download size={10} />}导入
                      </button>
                    )}
                  </div>
                  {s.description && <div className={`text-[0.75rem] text-ink-muted font-body mt-1 ${expanded === `off:${k}` ? 'whitespace-pre-wrap' : 'line-clamp-2'}`}>{s.description}</div>}
                </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
