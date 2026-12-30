// CK-4 & r332: Skill 市场（国内精选离线直装 + 6 大海外源 + Git URL / .zip / .md 外部导入
// + 开放生态 ~/.agents/skills/ 只读识别与安全桥接 + 安装前强制 5 维静态安全体检弹窗）。
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Download, Check, Loader2, RefreshCw, AlertTriangle, CloudDownload, ExternalLink, Copy,
  Search, Archive, Trash2, RotateCcw, X, Shield, ShieldCheck, ShieldAlert, ShieldOff,
  Eye, FolderOpen, GitBranch, Sparkles, ArrowDownToLine,
} from './Icon.jsx';
import { useMultiSelect, SelModeToggle, BatchBar, SelCheckbox } from './MultiSelect.jsx';
import { SkillPreviewModal } from './SkillPreviewModal.jsx';
import { SkillSecurityAuditModal } from './SkillSecurityAuditModal.jsx';
import { copyText } from '../utils/clipboard.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { fetchSwr, invalidateSwr, peekSwr } from '../utils/swrCache.js';
import {
  CN_CURATED_SOURCE, ALL_SOURCES, ALL_CATEGORIES,
  marketKey, filterMarket, sortMarket, countBySource, countInstalled,
  filterCuratedSkills, countCuratedByCategory,
} from '../utils/skillMarket.js';

const ROW_CV = { contentVisibility: 'auto', containIntrinsicSize: 'auto 64px' };
const OVERSEAS_SKILLS_CONCURRENCY = 3;
const SKILLS_SWR_TTL_MS = 120_000;
const SKILLS_LOCAL_SWR_TTL_MS = 30_000;
const MAX_ZIP_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_MD_UPLOAD_BYTES = 512 * 1024;
const SKILL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WIN_RESERVED_ID_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)$/i;
const FORBIDDEN_SKILL_IDS = new Set(['__proto__', 'prototype', 'constructor']);

function isValidSkillIdClient(id) {
  if (typeof id !== 'string' || !SKILL_ID_RE.test(id)) return false;
  if (/[. ]$/.test(id)) return false;
  const lower = id.toLowerCase();
  if (FORBIDDEN_SKILL_IDS.has(lower)) return false;
  const stem = id.split('.')[0].replace(/[ ]+$/, '');
  if (WIN_RESERVED_ID_RE.test(stem)) return false;
  return true;
}

const RISK_BADGE = {
  safe: { label: '安全', tone: 'cg-tone-ok', Icon: ShieldCheck },
  low: { label: '低风险', tone: 'cg-tone-info', Icon: Shield },
  medium: { label: '中风险', tone: 'cg-tone-warn', Icon: AlertTriangle },
  high: { label: '高危', tone: 'cg-tone-err', Icon: ShieldAlert },
  critical: { label: '极高危', tone: 'cg-tone-err', Icon: ShieldOff },
};

const AGENTS_SYNC_BADGE = {
  not_imported: { label: '未导入', tone: 'cg-tone-info' },
  synced: { label: '已同步到 Claude', tone: 'cg-tone-ok' },
  outdated: { label: '源有更新', tone: 'cg-tone-warn' },
  conflict: { label: '同名冲突', tone: 'cg-tone-err' },
};

function sanitizeSkillIdClient(raw) {
  if (typeof raw !== 'string') return '';
  const segs = raw.trim().split(/[/\\]+/).filter(Boolean);
  let s = segs.length ? segs[segs.length - 1] : '';
  s = s.replace(/\.(?:md|zip|git)$/i, '');
  s = s.replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '').replace(/^[-._]+|[-.]+$/g, '');
  return isValidSkillIdClient(s) ? s : '';
}

function extractFrontmatterNameClient(md) {
  if (typeof md !== 'string' || md.slice(0, 3) !== '---') return '';
  const end = md.indexOf('\n---', 3);
  if (end === -1) return '';
  for (const line of md.slice(3, end).replace(/\r/g, '').split('\n')) {
    const m = line.match(/^name\s*:\s*(.+)$/);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

function SkillCopyBtn({ name }) {
  const [done, setDone] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  return (
    <button
      type="button"
      onClick={async (e) => {
        e.stopPropagation();
        if (await copyText(`/${name}`)) {
          clearTimeout(timerRef.current);
          setDone(true);
          timerRef.current = setTimeout(() => setDone(false), 1200);
        }
      }}
      title={`复制调用命令「/${name}」—— 在输入框输入 /${name} 即可调用该技能`}
      className="shrink-0 flex items-center px-1.5 py-0.5 rounded text-ink-faint hover:text-ink hover:bg-canvas-deep transition-colors"
    >
      {done ? <Check size={14} className="text-success shrink-0" /> : <Copy size={14} className="shrink-0" />}
    </button>
  );
}

export function SkillsPanel({ marketOnly = false, marketQuery }) {
  const [tab, setTab] = useState(marketOnly ? 'import' : 'local'); // 'local' | 'import' | 'archived'
  const ms = useMultiSelect();
  const [local, setLocal] = useState([]);
  const [agentsSkills, setAgentsSkills] = useState([]);
  const [projectSkills, setProjectSkills] = useState([]);
  const [loadingLocal, setLoadingLocal] = useState(true);
  const [archived, setArchived] = useState([]);
  const [manageBusy, setManageBusy] = useState(null);
  const [auditingId, setAuditingId] = useState(null);
  const [auditingAll, setAuditingAll] = useState(false);
  const [query, setQuery] = useState('');

  // 国内精选中文技能状态（离线即开即用，默认选中）
  const [curatedCategories, setCuratedCategories] = useState([]);
  const [curatedSkills, setCuratedSkills] = useState([]);
  const [loadingCurated, setLoadingCurated] = useState(false);
  const [curatedErr, setCuratedErr] = useState('');
  const [curatedCat, setCuratedCat] = useState(ALL_CATEGORIES);
  const [curatedBusyId, setCuratedBusyId] = useState(null);

  // 预览弹窗状态（带序列号与 AbortController 防快速关闭后晚到 fetch 复活弹窗）
  const [previewState, setPreviewState] = useState(null); // { skill, content, loading, error } | null
  const previewSeqRef = useRef(0);
  const previewAbortRef = useRef(null);
  useEffect(() => () => { previewAbortRef.current?.abort?.(); }, []);

  // 两阶段安全体检报告弹窗状态
  const [auditModal, setAuditModal] = useState(null); // { stageData, defaultOverwrite, isUpdate, onAfterCommit } | null

  // 外部导入状态（公网 Git URL + .zip / .md 本地上传）
  const [gitUrl, setGitUrl] = useState('');
  const [gitStaging, setGitStaging] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [pendingInlineMd, setPendingInlineMd] = useState(null); // { content, filename } | null
  const [inlineMdId, setInlineMdId] = useState('');
  const fileInputRef = useRef(null);
  const gitComposingRef = useRef(false);
  const mdIdComposingRef = useRef(false);
  const customRepoComposingRef = useRef(false);

  // 海外源与自定义仓库
  const initialSources = peekSwr('skills:sources')?.data || [];
  const [sources, setSources] = useState(initialSources);
  const sourcesRef = useRef(initialSources);
  const officialAbortRef = useRef(null);
  const officialSeqRef = useRef(0);
  const [savedRepos, setSavedRepos] = useState([]);
  const [source, setSource] = useState(CN_CURATED_SOURCE);
  const [official, setOfficial] = useState([]);
  const [officialMeta, setOfficialMeta] = useState({});
  const [loadingOff, setLoadingOff] = useState(false);
  const [offErr, setOffErr] = useState('');
  const [ownMq, setMq] = useState('');
  const mq = marketQuery === undefined ? ownMq : marketQuery;
  const [instFilter, setInstFilter] = useState('all');
  const [sortBy, setSortBy] = useState('name');
  const [srcCounts, setSrcCounts] = useState({});
  const [ghTokenSource, setGhTokenSource] = useState(null);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [tokenBusy, setTokenBusy] = useState(false);
  const [tokenMsg, setTokenMsg] = useState('');
  const [customRepo, setCustomRepo] = useState('');
  const [activeRepo, setActiveRepo] = useState(null);
  const [activeBranch, setActiveBranch] = useState('');
  const [activeHost, setActiveHost] = useState('github');
  const [sourcesMap, setSourcesMap] = useState({});
  const [sourcesReadError, setSourcesReadError] = useState(false);
  const [updateInfo, setUpdateInfo] = useState({});
  const [checkingUpd, setCheckingUpd] = useState(false);

  const [busy, setBusy] = useState(() => new Set());
  const busyAdd = (tag) => setBusy((p) => { const n = new Set(p); n.add(tag); return n; });
  const busyDel = (tag) => setBusy((p) => { if (!p.has(tag)) return p; const n = new Set(p); n.delete(tag); return n; });
  const [notice, setNotice] = useState('');
  const [expanded, setExpanded] = useState(null);

  const isCnCurated = !activeRepo && source === CN_CURATED_SOURCE;

  const loadLocal = useCallback(async (force = false) => {
    const cached = !force ? peekSwr('skills:local') : null;
    if (cached?.data) {
      setLocal(cached.data.skills || []);
      setAgentsSkills(cached.data.agentsSkills || []);
      setProjectSkills(cached.data.projectSkills || []);
      setSourcesMap(cached.data.sourcesMap || {});
      setSourcesReadError(!!cached.data.sourcesReadError);
    } else {
      setLoadingLocal(true);
    }
    try {
      const merged = await fetchSwr(
        'skills:local',
        async ({ signal }) => {
          const [d, s] = await Promise.all([
            fetch('/api/skills', { signal }).then((r) => r.json()).catch(() => ({})),
            fetch('/api/skills/sources-map', { signal }).then((r) => r.json()).catch(() => ({})),
          ]);
          return {
            skills: d.skills || [],
            agentsSkills: d.agentsSkills || [],
            projectSkills: d.projectSkills || [],
            sourcesMap: s.sources || {},
            sourcesReadError: !!s.readError,
          };
        },
        { ttlMs: SKILLS_LOCAL_SWR_TTL_MS, force },
      );
      setLocal(merged.skills);
      setAgentsSkills(merged.agentsSkills);
      setProjectSkills(merged.projectSkills);
      setSourcesMap(merged.sourcesMap);
      setSourcesReadError(merged.sourcesReadError);
    } catch { /* 忽略 */ }
    setLoadingLocal(false);
  }, []);

  const loadCurated = useCallback(async (refresh = false) => {
    const cached = !refresh ? peekSwr('skills:curated') : null;
    if (cached?.data) {
      setCuratedCategories(cached.data.categories || []);
      setCuratedSkills(cached.data.skills || []);
    } else {
      setLoadingCurated(true);
    }
    setCuratedErr('');
    try {
      const d = await fetchSwr(
        'skills:curated',
        async ({ signal }) => {
          const r = await fetch(`/api/skills/cn-curated${refresh ? '?refresh=1' : ''}`, { signal });
          const body = await r.json();
          if (!r.ok || !body.ok) throw new Error(body.error || '加载国内精选失败');
          return body;
        },
        { ttlMs: SKILLS_SWR_TTL_MS, force: refresh },
      );
      setCuratedCategories(d.categories || []);
      setCuratedSkills(d.skills || []);
    } catch (e) {
      if (e?.name !== 'AbortError') setCuratedErr(e.message || '加载国内精选失败');
    }
    setLoadingCurated(false);
  }, []);

  const loadArchived = useCallback(async () => {
    try {
      const d = await (await fetch('/api/skills/archived')).json();
      setArchived(d.skills || []);
    } catch { /* 忽略 */ }
  }, []);

  const tagSource = (list, src) => (list || []).map((s) => ({ ...s, source: src }));

  const loadOfficial = useCallback(async (srcId, repo, branch, host, { force = false } = {}) => {
    if (!repo && srcId === CN_CURATED_SOURCE) {
      await loadCurated(force);
      return;
    }
    officialAbortRef.current?.abort();
    const ac = new AbortController();
    officialAbortRef.current = ac;
    const seq = ++officialSeqRef.current;

    setOffErr('');
    try {
      if (!repo && srcId === ALL_SOURCES) {
        const ids = sourcesRef.current.map((s) => s.id);
        if (!ids.length) {
          setOfficial([]);
          setOfficialMeta({});
          setOffErr('源清单尚未加载完,请点右上角刷新重试');
          setLoadingOff(false);
          return;
        }
        // 先用已命中的 SWR 缓存即时预填（二次切回 < 100ms 瞬显）
        const bySource = new Map();
        const errorsBySource = new Map();
        const countsDraft = {};
        let anyCached = false;
        if (!force) {
          for (const id of ids) {
            const hit = peekSwr(`skills:official:${id}`);
            if (hit?.data && Array.isArray(hit.data.skills)) {
              const tagged = tagSource(hit.data.skills, id);
              bySource.set(id, tagged);
              countsDraft[id] = tagged.length;
              anyCached = true;
            }
          }
        }
        const flushMerged = () => {
          if (seq !== officialSeqRef.current || ac.signal.aborted) return;
          const merged = ids.flatMap((id) => bySource.get(id) || []);
          setOfficial(merged);
          setSrcCounts((prev) => ({ ...prev, ...countsDraft }));
          setOfficialMeta({ count: merged.length, repo: '', branch: '', truncatedDesc: merged.some((s) => !s.description) });
          const bad = ids.filter((id) => errorsBySource.get(id)).map((id) => `${id}(${errorsBySource.get(id)})`);
          setOffErr(bad.length ? `${bad.length} 个源加载失败:${bad.join(';')}` : '');
        };
        if (anyCached) {
          flushMerged();
        } else {
          setOfficial([]);
        }
        setLoadingOff(true);

        // r353: 海外全部源前端严格限并发 CONCURRENCY = 3，逐源完成立即增量流式呈现
        let cursor = 0;
        const workerCount = Math.min(OVERSEAS_SKILLS_CONCURRENCY, ids.length);
        await Promise.all(Array.from({ length: workerCount }, async () => {
          while (cursor < ids.length) {
            if (ac.signal.aborted || seq !== officialSeqRef.current) return;
            const idx = cursor;
            cursor += 1;
            const id = ids[idx];
            const swrKey = `skills:official:${id}`;
            try {
              const d = await fetchSwr(
                swrKey,
                async ({ signal }) => {
                  const res = await fetch(`/api/skills/official?source=${encodeURIComponent(id)}${force ? '&fresh=1' : ''}`, { signal });
                  return res.json();
                },
                {
                  ttlMs: SKILLS_SWR_TTL_MS,
                  force,
                  signal: ac.signal,
                  onBackgroundUpdate: (next) => {
                    if (seq !== officialSeqRef.current || ac.signal.aborted) return;
                    const tagged = tagSource(next?.skills, id);
                    bySource.set(id, tagged);
                    countsDraft[id] = tagged.length;
                    if (next?.error) errorsBySource.set(id, next.error);
                    else errorsBySource.delete(id);
                    flushMerged();
                  },
                },
              );
              if (ac.signal.aborted || seq !== officialSeqRef.current) return;
              const tagged = tagSource(d?.skills, id);
              bySource.set(id, tagged);
              countsDraft[id] = tagged.length;
              if (d?.error) errorsBySource.set(id, d.error);
              else errorsBySource.delete(id);
              flushMerged();
            } catch (e) {
              if (e?.name === 'AbortError' || ac.signal.aborted) return;
              bySource.set(id, []);
              countsDraft[id] = 0;
              errorsBySource.set(id, e.message || '加载失败');
              flushMerged();
            }
          }
        }));
        if (seq === officialSeqRef.current && !ac.signal.aborted) {
          setLoadingOff(false);
        }
        return;
      }

      const swrKey = repo
        ? `skills:official:repo:${host || 'github'}:${repo}@${branch || ''}`
        : `skills:official:${srcId}`;
      const tag = repo || srcId;
      const cached = !force ? peekSwr(swrKey) : null;
      if (cached?.data) {
        const d = cached.data;
        setOfficial(tagSource(d.skills, tag));
        if (!repo) setSrcCounts((p) => ({ ...p, [srcId]: (d.skills || []).length }));
        setOfficialMeta({ count: d.count, repo: d.repo, branch: d.branch, truncatedDesc: d.truncatedDesc });
        if (d.error) setOffErr(d.error);
      }
      if (!cached?.data || force) setLoadingOff(true);

      const url = repo
        ? `/api/skills/official?repo=${encodeURIComponent(repo)}${branch ? `&branch=${encodeURIComponent(branch)}` : ''}${host && host !== 'github' ? `&host=${host}` : ''}${force ? '&fresh=1' : ''}`
        : `/api/skills/official?source=${encodeURIComponent(srcId)}${force ? '&fresh=1' : ''}`;
      const d = await fetchSwr(
        swrKey,
        async ({ signal }) => (await fetch(url, { signal })).json(),
        {
          ttlMs: SKILLS_SWR_TTL_MS,
          force,
          signal: ac.signal,
          onBackgroundUpdate: (next) => {
            if (seq !== officialSeqRef.current || ac.signal.aborted) return;
            setOfficial(tagSource(next.skills, tag));
            if (!repo) setSrcCounts((p) => ({ ...p, [srcId]: (next.skills || []).length }));
            setOfficialMeta({ count: next.count, repo: next.repo, branch: next.branch, truncatedDesc: next.truncatedDesc });
            if (next.error) setOffErr(next.error);
          },
        },
      );
      if (seq !== officialSeqRef.current || ac.signal.aborted) return;
      setOfficial(tagSource(d.skills, tag));
      if (!repo) setSrcCounts((p) => ({ ...p, [srcId]: (d.skills || []).length }));
      setOfficialMeta({ count: d.count, repo: d.repo, branch: d.branch, truncatedDesc: d.truncatedDesc });
      if (d.error) setOffErr(d.error);
    } catch (e) {
      if (e?.name !== 'AbortError' && seq === officialSeqRef.current) setOffErr(e.message);
    }
    if (seq === officialSeqRef.current && !ac.signal.aborted) setLoadingOff(false);
  }, [loadCurated]);

  const refreshAfterInstall = useCallback(async () => {
    invalidateSwr('skills:', { prefix: true });
    const tasks = [loadLocal(true), loadCurated(true)];
    if (activeRepo) tasks.push(loadOfficial(null, activeRepo, activeBranch, activeHost, { force: true }));
    else if (source !== CN_CURATED_SOURCE) tasks.push(loadOfficial(source, null, '', 'github', { force: true }));
    await Promise.all(tasks);
  }, [activeRepo, activeBranch, activeHost, source, loadLocal, loadCurated, loadOfficial]);

  // 打开两阶段体检报告弹窗的统一入口
  const openStageAudit = useCallback((stageData, { defaultOverwrite = false, isUpdate = false, onAfterCommit = null } = {}) => {
    setAuditModal({
      stageData,
      defaultOverwrite,
      isUpdate,
      onAfterCommit,
    });
  }, []);

  const handleAuditCommitted = useCallback(async (commitRes) => {
    const meta = auditModal;
    setAuditModal(null);
    const installedIds = commitRes?.installedIds || commitRes?.imported || [];
    const failed = commitRes?.failed || [];
    if (installedIds.length) {
      setNotice(`已通过安全体检并安装 ${installedIds.length} 个技能：${installedIds.slice(0, 5).join('、')}`);
    } else if (failed.length) {
      setNotice(`安装失败：${failed[0]?.error || '未知错误'}`);
    }
    await refreshAfterInstall();
    if (meta?.onAfterCommit) await meta.onAfterCommit(commitRes);
  }, [auditModal, refreshAfterInstall]);

  // ── 国内精选：预览与一键安装 ────────────────────────────────────────────────────
  const closeCuratedPreview = useCallback(() => {
    previewSeqRef.current += 1;
    previewAbortRef.current?.abort?.();
    previewAbortRef.current = null;
    setPreviewState(null);
  }, []);

  const openCuratedPreview = useCallback(async (skill) => {
    const seq = ++previewSeqRef.current;
    previewAbortRef.current?.abort?.();
    const ac = new AbortController();
    previewAbortRef.current = ac;
    setPreviewState({ skill, content: '', loading: true, error: '' });
    try {
      const r = await fetch(`/api/skills/cn-curated/${encodeURIComponent(skill.id)}/preview`, { signal: ac.signal });
      const d = await r.json();
      if (seq !== previewSeqRef.current) return;
      if (!r.ok || !d.ok) throw new Error(d.error || '预览加载失败');
      setPreviewState({ skill, content: d.content || '', loading: false, error: '' });
    } catch (e) {
      if (seq !== previewSeqRef.current || e?.name === 'AbortError') return;
      setPreviewState({ skill, content: '', loading: false, error: e.message || '预览加载失败' });
    }
  }, []);

  const installCuratedSkill = useCallback(async (skill) => {
    // 镜像增量条目必须走两阶段安全体检流程
    if (!skill.bundled && skill.installSource?.type === 'repo') {
      setCuratedBusyId(skill.id);
      setNotice('');
      try {
        const r = await fetch('/api/skills/stage', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourceType: 'repo',
            host: skill.installSource.host || 'gitee',
            repo: skill.installSource.repo,
            branch: skill.installSource.branch || '',
            ids: [skill.installSource.skillId || skill.id],
          }),
        });
        const d = await r.json();
        if (!r.ok || !d.ok) throw new Error(d.error || '拉取并体检镜像技能失败');
        openStageAudit(d, { defaultOverwrite: false });
      } catch (e) {
        setNotice(`错误: ${e.message}`);
      }
      setCuratedBusyId(null);
      return;
    }

    setCuratedBusyId(skill.id);
    setNotice('');
    try {
      const doInstall = async (overwrite) => {
        const r = await fetch('/api/skills/cn-curated/install', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: skill.id, overwrite }),
        });
        return { status: r.status, data: await r.json().catch(() => ({})) };
      };
      let resp = await doInstall(false);
      if (resp.status === 409 && resp.data?.code === 'SKILL_NAME_CONFLICT') {
        setCuratedBusyId(null);
        const ok = await confirmDialog(
          `本机已存在同名技能「${skill.id}」，是否使用官方精选版本覆盖？`,
          { danger: true, confirmText: '覆盖安装' },
        );
        if (!ok) return;
        setCuratedBusyId(skill.id);
        resp = await doInstall(true);
      }
      if (resp.status !== 200 || !resp.data?.ok) {
        throw new Error(resp.data?.error || '安装失败');
      }
      setNotice(`已安装「${skill.title || skill.id}」（输入 /${skill.id} 即可调用）`);
      await Promise.all([loadCurated(false), loadLocal()]);
    } catch (e) {
      setNotice(`错误: ${e.message}`);
    }
    setCuratedBusyId(null);
  }, [loadCurated, loadLocal, openStageAudit]);

  // ── 第三方来源统一走 /api/skills/stage -> 安全体检弹窗 -> /api/skills/commit ──
  const stageAndInstallRemote = useCallback(async (ids, overwrite, tag, isUpdate = false, srcOverride = null) => {
    if (!ids.length) return;
    busyAdd(tag);
    setNotice('');
    try {
      const payload = activeRepo
        ? { sourceType: 'repo', repo: activeRepo, branch: activeBranch, host: activeHost, ids }
        : { sourceType: 'official', source: srcOverride || source, ids };
      const r = await fetch('/api/skills/stage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || '拉取体检失败');
      if (!d.items?.length) {
        throw new Error(d.failed?.[0]?.error || '未在源仓库中找到对应技能');
      }
      openStageAudit(d, { defaultOverwrite: Boolean(overwrite || isUpdate), isUpdate });
    } catch (e) {
      setNotice(`错误: ${e.message}`);
    }
    busyDel(tag);
  }, [activeRepo, activeBranch, activeHost, source, openStageAudit]);

  // ── 公网 Git URL 体检导入 ───────────────────────────────────────────────────────
  const handleStageGitUrl = useCallback(async () => {
    const raw = gitUrl.trim();
    if (!raw || gitStaging) return;
    setGitStaging(true);
    setNotice('');
    try {
      const r = await fetch('/api/skills/stage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceType: 'git', url: raw }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || 'Git 仓库拉取或安全校验失败');
      setGitUrl('');
      openStageAudit(d, { defaultOverwrite: false });
    } catch (e) {
      setNotice(`错误: ${e.message}`);
    }
    setGitStaging(false);
  }, [gitUrl, gitStaging, openStageAudit]);

  // ── 本地 .zip / .md 上传体检导入 ────────────────────────────────────────────────
  const stageInlineMdWithId = useCallback(async (id, content) => {
    setUploadBusy(true);
    setNotice('');
    try {
      const r = await fetch('/api/skills/stage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceType: 'inline_md', id, content }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || 'SKILL.md 体检失败');
      setPendingInlineMd(null);
      setInlineMdId('');
      openStageAudit(d, { defaultOverwrite: false });
    } catch (e) {
      setNotice(`错误: ${e.message}`);
    }
    setUploadBusy(false);
  }, [openStageAudit]);

  const submitInlineMdId = useCallback(() => {
    if (!pendingInlineMd) return;
    const cleaned = inlineMdId.trim();
    if (!isValidSkillIdClient(cleaned)) {
      setNotice('技能 ID 仅允许合法标识符（ASCII 字母、数字、点、下划线和连字符，禁止尾随点及系统保留名）');
      return;
    }
    stageInlineMdWithId(cleaned, pendingInlineMd.content);
  }, [pendingInlineMd, inlineMdId, stageInlineMdWithId]);

  const handleLocalFile = useCallback(async (file) => {
    if (!file || uploadBusy) return;
    setNotice('');
    const lowerName = String(file.name || '').toLowerCase();
    if (lowerName.endsWith('.md')) {
      if (file.size > MAX_MD_UPLOAD_BYTES) {
        setNotice('错误: 单文件 .md 超过 512 KiB 上限');
        return;
      }
      const text = await file.text();
      const derived = sanitizeSkillIdClient(extractFrontmatterNameClient(text))
        || sanitizeSkillIdClient(file.name);
      if (derived) {
        await stageInlineMdWithId(derived, text);
      } else {
        setPendingInlineMd({ content: text, filename: file.name });
        setInlineMdId('');
      }
      return;
    }
    if (!lowerName.endsWith('.zip')) {
      setNotice('错误: 仅支持上传 .zip 技能压缩包或 .md 单文件');
      return;
    }
    if (file.size > MAX_ZIP_UPLOAD_BYTES) {
      setNotice('错误: 上传压缩包超过 15 MiB 上限');
      return;
    }
    setUploadBusy(true);
    try {
      const buf = await file.arrayBuffer();
      const r = await fetch('/api/skills/stage/archive', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/zip',
          'X-Upload-Name': encodeURIComponent(file.name),
        },
        body: buf,
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || '压缩包解包或安全校验失败');
      openStageAudit(d, { defaultOverwrite: false });
    } catch (e) {
      setNotice(`错误: ${e.message}`);
    }
    setUploadBusy(false);
  }, [uploadBusy, stageInlineMdWithId, openStageAudit]);

  // ── 开放生态 ~/.agents/skills/ 安全体检导入与移除 ────────────────────────────────
  const stageAgentsSkill = useCallback(async (id) => {
    setManageBusy(`agents:${id}`);
    setNotice('');
    try {
      const r = await fetch('/api/skills/stage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceType: 'agents', id }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || '开放生态技能体检失败');
      openStageAudit(d, { defaultOverwrite: false });
    } catch (e) {
      setNotice(`错误: ${e.message}`);
    }
    setManageBusy(null);
  }, [openStageAudit]);

  const removeAgentsSkill = useCallback(async (item) => {
    const msg = item.symlinkEscape
      ? `移除开放生态中的符号链接「${item.id}」？\n\n仅删除链接本身，不会影响其指向的外部目标目录。`
      : `从开放生态目录 ~/.agents/skills/ 移除「${item.id}」？\n\n不影响 ~/.claude/skills/ 中已复制的副本。`;
    const ok = await confirmDialog(msg, { danger: true, confirmText: '移除' });
    if (!ok) return;
    setManageBusy(`agents-del:${item.id}`);
    setNotice('');
    try {
      const r = await fetch('/api/skills/agents/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: item.id }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || '移除失败');
      setNotice(d.unlinkedSymlink ? `已安全移除符号链接「${item.id}」` : `已从开放生态目录移除「${item.id}」`);
      await loadLocal();
    } catch (e) {
      setNotice(`错误: ${e.message}`);
    }
    setManageBusy(null);
  }, [loadLocal]);

  // ── 已安装 / 开放生态技能一键复检 ────────────────────────────────────────────────
  const auditSingleSkill = useCallback(async (scope, id) => {
    setAuditingId(`${scope}:${id}`);
    setNotice('');
    try {
      const r = await fetch('/api/skills/audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, id }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || '复检失败');
      const rep = d.results?.[0]?.report;
      const riskLabel = RISK_BADGE[rep?.overallRisk]?.label || rep?.overallRisk || '完成';
      setNotice(`「${id}」体检完成：${riskLabel}（${rep?.totalFindingsCount || 0} 项发现）`);
      await loadLocal();
    } catch (e) {
      setNotice(`错误: ${e.message}`);
    }
    setAuditingId(null);
  }, [loadLocal]);

  const auditAllLocalSkills = useCallback(async () => {
    if (auditingAll) return;
    setAuditingAll(true);
    setNotice('');
    try {
      const r = await fetch('/api/skills/audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'claude', all: true }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || '全部体检失败');
      const s = d.summary || {};
      setNotice(`已完成 ${d.auditedCount || 0} 个已装技能体检：安全 ${s.safe || 0} · 低/中 ${(s.low || 0) + (s.medium || 0)} · 高危 ${s.high || 0} · 极高危 ${s.critical || 0}`);
      await loadLocal();
    } catch (e) {
      setNotice(`错误: ${e.message}`);
    }
    setAuditingAll(false);
  }, [auditingAll, loadLocal]);

  // ── 本机技能检查更新与经体检更新 ────────────────────────────────────────────────
  const checkUpdates = useCallback(async () => {
    setCheckingUpd(true);
    setNotice('');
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
    } catch (e) { setNotice(`错误: ${e.message}`); }
    setCheckingUpd(false);
  }, []);

  const updateSkill = useCallback(async (id) => {
    setManageBusy(id);
    setNotice('');
    try {
      const r = await fetch('/api/skills/stage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceType: 'update', id }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || '拉取更新体检失败');
      setManageBusy(null);
      openStageAudit(d, {
        defaultOverwrite: true,
        isUpdate: true,
        onAfterCommit: async () => {
          setUpdateInfo((p) => { if (!(id in p)) return p; const n = { ...p }; delete n[id]; return n; });
        },
      });
    } catch (e) {
      setNotice(`错误: ${e.message}`);
      setManageBusy(null);
    }
  }, [openStageAudit]);

  // 归档 / 删除 / 恢复
  const manageSkill = useCallback(async (action, id) => {
    if (action === 'delete') {
      const ok = await confirmDialog(`删除技能「${id}」?\n\n将永久移除 ~/.claude/skills/${id},需重新下载才能恢复。`, { danger: true, confirmText: '删除' });
      if (!ok) return false;
    }
    setManageBusy(id);
    setNotice('');
    let done = false;
    try {
      const r = await fetch(`/api/skills/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '操作失败');
      setNotice({ archive: `已归档「${id}」—— 已停用,可在「已归档」区恢复`, delete: `已删除「${id}」`, restore: `已恢复「${id}」` }[action]);
      invalidateSwr('skills:', { prefix: true });
      await Promise.all([loadLocal(true), ...(marketOnly ? [] : [loadArchived()]), loadCurated(true)]);
      done = true;
    } catch (e) { setNotice(`错误: ${e.message}`); }
    setManageBusy(null);
    return done;
  }, [loadLocal, loadArchived, loadCurated, marketOnly]);

  const delOne = (id) => fetch('/api/skills/delete', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
  }).then(async (r) => { if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || '删除失败'); } });

  const onBatchDelete = async () => {
    const res = await ms.runDelete(delOne, { noun: '个技能', nameOf: (id) => local.find((s) => s.id === id)?.name || id });
    if (res) {
      setNotice(res.failed.length ? `已删 ${res.ok}/${res.total} 个,${res.failed.length} 个失败` : `已删除 ${res.ok} 个技能`);
      invalidateSwr('skills:', { prefix: true });
      loadLocal(true);
      if (!marketOnly) loadArchived();
      loadCurated(true);
    }
  };

  const onBatchDeleteImport = async () => {
    const res = await ms.runDelete(delOne, { noun: '个已装技能', nameOf: (id) => official.find((s) => s.id === id)?.name || id });
    if (res) {
      setNotice(res.failed.length ? `已删 ${res.ok}/${res.total} 个,${res.failed.length} 个失败` : `已删除 ${res.ok} 个技能`);
      invalidateSwr('skills:', { prefix: true });
      await Promise.all([
        activeRepo ? loadOfficial(null, activeRepo, activeBranch, activeHost, { force: true }) : loadOfficial(source, null, '', 'github', { force: true }),
        loadLocal(true),
        ...(marketOnly ? [] : [loadArchived()]),
      ]);
    }
  };

  // GitHub 令牌状态/保存/清除
  const loadTokenStatus = useCallback(async () => {
    try { const d = await (await fetch('/api/skills/github-token')).json(); setGhTokenSource(d.source || null); } catch { /* 忽略 */ }
  }, []);
  const saveToken = async () => {
    const t = tokenInput.trim();
    if (!t || tokenBusy) return;
    setTokenBusy(true); setTokenMsg('');
    try {
      const r = await fetch('/api/skills/github-token', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: t }), signal: AbortSignal.timeout?.(30000),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '保存失败');
      setTokenInput(''); setTokenOpen(false);
      setGhTokenSource(d.source || 'pat');
      setNotice('GitHub 令牌已保存,仅存本机');
      if (activeRepo) loadOfficial(null, activeRepo, activeBranch, activeHost);
      else if (source !== CN_CURATED_SOURCE) loadOfficial(source);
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

  // 自定义仓库列表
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

  const loadCustomRepo = useCallback(() => {
    const raw = customRepo.trim();
    let host = 'github';
    if (/(^|\/\/|\.)gitee\.com\//i.test(raw)) host = 'gitee';
    else if (/^https?:\/\//i.test(raw) && !/(^|\/\/|\.)github\.com\//i.test(raw)) {
      setOffErr('仅支持 GitHub 与 Gitee 仓库（其他公网 Git 仓库请使用下方「Git URL 安全体检导入」）'); return;
    }
    const domain = host === 'gitee' ? 'gitee\\.com' : 'github\\.com';
    let repo = '', branch = '';
    let m = raw.match(new RegExp(`${domain}\\/([\\w.-]+\\/[\\w.-]+?)(?:\\.git)?\\/tree\\/([\\w./-]+?)\\/?$`, 'i'));
    if (m) { repo = m[1]; branch = m[2]; }
    else if ((m = raw.match(/^([\w.-]+\/[\w.-]+?)@([\w.\/-]+)$/))) { repo = m[1]; branch = m[2]; }
    else if ((m = raw.match(new RegExp(`(?:${domain}\\/)?([\\w.-]+\\/[\\w.-]+?)(?:\\.git|\\/.*)?$`, 'i')))) { repo = m[1]; }
    if (!repo) { setOffErr('请输入 owner/repo、owner/repo@分支 或 GitHub/Gitee 仓库地址(可含 /tree/分支)'); return; }
    setActiveRepo(repo);
    setActiveBranch(branch);
    setActiveHost(host);
    loadOfficial(null, repo, branch, host).then(() => loadSavedRepos());
  }, [customRepo, loadOfficial, loadSavedRepos]);

  // r353: marketOnly（扩展市场技能页）跳过 loadArchived()，减少无用请求
  useEffect(() => {
    loadLocal();
    if (!marketOnly) loadArchived();
    loadCurated(false);
  }, [loadLocal, loadArchived, loadCurated, marketOnly]);
  useEffect(() => () => { officialAbortRef.current?.abort(); }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { ms.exit(); }, [tab, source, activeRepo, activeBranch, activeHost]);
  useEffect(() => {
    const ac = new AbortController();
    fetchSwr(
      'skills:sources',
      async ({ signal }) => {
        const d = await (await fetch('/api/skills/sources', { signal })).json();
        return d.sources || [];
      },
      { ttlMs: 5 * 60_000, signal: ac.signal },
    ).then((list) => {
      if (ac.signal.aborted) return;
      sourcesRef.current = list;
      setSources(list);
    }).catch(() => {});
    loadSavedRepos();
    return () => { ac.abort(); };
  }, [loadSavedRepos]);
  useEffect(() => {
    if (tab === 'import' && !activeRepo) {
      if (source === CN_CURATED_SOURCE) loadCurated(false);
      else loadOfficial(source);
    }
  }, [tab, source, activeRepo, loadOfficial, loadCurated]);
  useEffect(() => { if (tab === 'import' && !isCnCurated) loadTokenStatus(); }, [tab, isCnCurated, loadTokenStatus]);

  // 视图筛选与统计
  const isAllSources = !activeRepo && source === ALL_SOURCES;
  const sourceOrder = useMemo(() => sources.map((s) => s.id), [sources]);
  const marketView = useMemo(
    () => sortMarket(filterMarket(official, { q: mq, installed: instFilter }), sortBy, sourceOrder),
    [official, mq, instFilter, sortBy, sourceOrder],
  );
  const marketStats = useMemo(() => countInstalled(official), [official]);
  const loadedCounts = useMemo(() => (isAllSources ? countBySource(official) : srcCounts), [isAllSources, official, srcCounts]);
  const srcName = useMemo(() => Object.fromEntries(sources.map((s) => [s.id, s.name])), [sources]);

  const curatedView = useMemo(
    () => filterCuratedSkills(curatedSkills, { q: mq, category: curatedCat, installed: instFilter }),
    [curatedSkills, mq, curatedCat, instFilter],
  );
  const curatedCatCounts = useMemo(() => countCuratedByCategory(curatedSkills), [curatedSkills]);

  const notInstalled = official.filter((s) => !s.installed);
  const offSettled = !!offErr || officialMeta.count !== undefined;
  const marketNoneFound = !loadingOff && offSettled && !isAllSources && official.length === 0;
  const installedIds = [...new Set(official.filter((s) => s.installed).map((s) => s.id))];
  const hasSources = Object.keys(sourcesMap).some((k) => Boolean(sourcesMap[k]?.repo));

  const filteredLocal = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = q ? local.filter((s) => `${s.id} ${s.name} ${s.description}`.toLowerCase().includes(q)) : local;
    if (Object.values(updateInfo).some((u) => u?.hasUpdate)) {
      list = [...list].sort((a, b) => (updateInfo[b.id]?.hasUpdate ? 1 : 0) - (updateInfo[a.id]?.hasUpdate ? 1 : 0));
    }
    return list;
  }, [local, query, updateInfo]);

  const filteredAgents = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? agentsSkills.filter((s) => `${s.id} ${s.name} ${s.description}`.toLowerCase().includes(q)) : agentsSkills;
  }, [agentsSkills, query]);

  const tabBtn = (id, label, count) => (
    <button
      type="button"
      onClick={() => setTab(id)}
      className={`flex items-center gap-1.5 px-3 py-1.5 text-[length:var(--fs-ui)] leading-[1.2] font-body rounded-lg transition-colors ${
        tab === id ? 'bg-accent text-on-accent' : 'text-ink-muted hover:text-ink hover:bg-canvas-deep'}`}
    >
      {label}{typeof count === 'number' && <span className="font-mono opacity-75">{count}</span>}
    </button>
  );

  const headerBtns = (
    <div className="ml-auto flex items-center gap-1">
      {((tab === 'local' && local.length > 0) || (tab === 'import' && !isCnCurated && installedIds.length > 0)) && (
        <SelModeToggle selMode={ms.selMode} onToggle={() => (ms.selMode ? ms.exit() : ms.enter())} size={14} />
      )}
      <button
        type="button"
        onClick={
          tab === 'local'
            ? () => loadLocal(true)
            : tab === 'archived'
              ? loadArchived
              : () => (isCnCurated ? loadCurated(true) : (activeRepo ? loadOfficial(null, activeRepo, activeBranch, activeHost, { force: true }) : loadOfficial(source, null, '', 'github', { force: true })))
        }
        disabled={loadingLocal || loadingOff || loadingCurated}
        className="p-1.5 text-ink-faint hover:text-ink rounded disabled:opacity-40"
        title="刷新"
      >
        <RefreshCw size={14} className={(loadingLocal || loadingOff || loadingCurated) ? 'animate-spin' : ''} />
      </button>
    </div>
  );

  return (
    <div className="px-4 py-4 space-y-4 overflow-y-auto h-full">
      {!marketOnly && (
        <div className="flex flex-wrap items-center gap-1.5">
          {tabBtn('local', '本机 Skill', local.length)}
          {tabBtn('import', '导入', null)}
          {tabBtn('archived', '已归档', archived.length)}
          {headerBtns}
        </div>
      )}

      {tab === 'local' ? (
        <>
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-ghost" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索技能（名称 / 描述）..."
              className="w-full bg-canvas border border-canvas-deep rounded-lg pl-8 pr-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink placeholder-ink-ghost focus:outline-none focus:border-accent/40 font-body"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={auditAllLocalSkills}
              disabled={auditingAll || !!manageBusy || local.length === 0}
              data-testid="skills-audit-all-btn"
              className="flex items-center gap-1.5 px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body rounded-md border border-canvas-deep text-ink-muted hover:text-ink hover:bg-canvas-deep transition-colors disabled:opacity-50"
            >
              {auditingAll ? <Loader2 size={14} className="animate-spin" /> : <Shield size={14} />}
              全部体检
            </button>
            <button
              type="button"
              onClick={checkUpdates}
              disabled={checkingUpd || !!manageBusy || !hasSources}
              title={hasSources ? undefined : (sourcesReadError
                ? '来源记录文件读取失败,当前无法比对更新。'
                : '仅通过导入页从远程仓库安装的技能有来源记录,可比对更新。')}
              className="flex items-center gap-1.5 px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body rounded-md border border-canvas-deep text-ink-muted hover:text-ink hover:bg-canvas-deep transition-colors disabled:opacity-50"
            >
              {checkingUpd ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              检查更新
            </button>
          </div>

          {notice && (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft bg-canvas-deep/60 border border-canvas-deep rounded px-2.5 py-1.5 font-body break-words">
              {notice}
            </div>
          )}

          {ms.selMode && (
            <BatchBar
              count={ms.count}
              busy={ms.busy}
              onDelete={onBatchDelete}
              onExit={ms.exit}
              noun="个技能"
              allIds={filteredLocal.map((s) => s.id)}
              onSetAll={ms.setAll}
              selectedSet={ms.selected}
            />
          )}

          {filteredLocal.length > 0 ? (
            <div className="space-y-2" data-testid="local-skills-list">
              {filteredLocal.map((s) => {
                const riskInfo = s.audit?.overallRisk ? RISK_BADGE[s.audit.overallRisk] : null;
                const RiskIcon = riskInfo?.Icon || Shield;
                return (
                  <div
                    key={s.id}
                    onClick={() => (ms.selMode ? ms.toggle(s.id) : setExpanded((p) => (p === `local:${s.id}` ? null : `local:${s.id}`)))}
                    className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 cursor-pointer"
                    title="点击展开/收起完整简介"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      {ms.selMode && <SelCheckbox checked={ms.selected.has(s.id)} onClick={() => ms.toggle(s.id)} />}
                      <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body text-ink truncate flex-1 min-w-0" title={s.id}>{s.name}</span>
                      {s.metaMissing && (
                        <span
                          className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded border cg-tone-warn font-body"
                          title="SKILL.md 缺失或 frontmatter 未解析到名称,当前以目录名显示"
                        >
                          元数据缺失
                        </span>
                      )}
                      {riskInfo && (
                        <span
                          className={`shrink-0 inline-flex items-center gap-1 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded border font-body ${riskInfo.tone}`}
                          title={s.audit?.stale ? '文件内容已变动，建议重新体检' : `最近体检评分 ${s.audit?.riskScore ?? 0}`}
                        >
                          <RiskIcon size={14} />
                          {riskInfo.label}{s.audit?.stale ? ' · 待复检' : ''}
                        </span>
                      )}
                      {s.version && <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono">v{s.version}</span>}
                      <SkillCopyBtn name={s.id} />
                      {!ms.selMode && (
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); auditSingleSkill('claude', s.id); }}
                          disabled={auditingId === `claude:${s.id}` || auditingAll}
                          className="shrink-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-2 py-0.5 rounded border border-canvas-deep text-ink-muted hover:text-ink hover:bg-canvas-deep flex items-center gap-1 disabled:opacity-50"
                          title="对该已装技能执行 5 维静态安全体检"
                        >
                          {auditingId === `claude:${s.id}` ? <Loader2 size={14} className="animate-spin" /> : <Shield size={14} />}
                          体检
                        </button>
                      )}
                      {sourcesMap[s.id]?.repo && (() => {
                        const u = updateInfo[s.id];
                        return (
                          <>
                            {u?.hasUpdate === false && <span className="shrink-0 text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">已是最新</span>}
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); updateSkill(s.id); }}
                              disabled={!!manageBusy}
                              title={u?.hasUpdate
                                ? `有新版本 v${u.remote}(本机 v${u.local})—— 点击从 ${sourcesMap[s.id].repo} 安全体检并更新`
                                : `从来源更新 —— ${sourcesMap[s.id].repo}${sourcesMap[s.id].branch ? `@${sourcesMap[s.id].branch}` : ''}`}
                              className={`relative shrink-0 p-1 rounded hover:bg-accent/10 disabled:opacity-50 ${u?.hasUpdate ? 'text-accent' : 'text-ink-faint hover:text-accent'}`}
                            >
                              {manageBusy === s.id ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                              {u?.hasUpdate === true && <span className="absolute top-0 right-0 w-1.5 h-1.5 rounded-full bg-accent" />}
                            </button>
                          </>
                        );
                      })()}
                      {!ms.selMode && (
                        <>
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); manageSkill('archive', s.id); }}
                            disabled={!!manageBusy}
                            title="归档 —— 移出加载目录停用,可在「已归档」恢复"
                            className="shrink-0 p-1 rounded text-ink-faint hover:text-ink hover:bg-canvas-deep disabled:opacity-50"
                          >
                            {manageBusy === s.id ? <Loader2 size={14} className="animate-spin" /> : <Archive size={14} />}
                          </button>
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); manageSkill('delete', s.id); }}
                            disabled={!!manageBusy}
                            title="删除 —— 永久移除,需重新下载"
                            className="shrink-0 p-1 rounded text-ink-faint hover:text-error hover:bg-error/10 disabled:opacity-50"
                          >
                            <Trash2 size={14} />
                          </button>
                        </>
                      )}
                    </div>
                    {s.description && (
                      <div className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body mt-1 ${expanded === `local:${s.id}` ? 'whitespace-pre-wrap' : 'line-clamp-2'}`}>
                        {s.description}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-6 text-center bg-canvas-warm border border-canvas-deep rounded-lg space-y-3">
              <div>{loadingLocal ? '加载中…' : query.trim() ? `没有匹配「${query.trim()}」的技能` : '~/.claude/skills 下没有 skill'}</div>
              {!loadingLocal && !query.trim() && (
                <button
                  type="button"
                  onClick={() => setTab('import')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] font-medium hover:bg-accent/90 transition-colors"
                >
                  <CloudDownload size={14} />从市场导入技能
                </button>
              )}
            </div>
          )}

          {/* 开放生态 ~/.agents/skills/ 只读识别与按需体检桥接区 */}
          {filteredAgents.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-canvas-deep" data-testid="agents-skills-section">
              <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink-muted font-body">
                <FolderOpen size={14} className="text-accent shrink-0" />
                <span>开放生态 (~/.agents/skills) · 只读识别</span>
                <span className="font-mono text-ink-faint">{filteredAgents.length}</span>
              </div>
              {filteredAgents.map((a) => {
                const syncInfo = AGENTS_SYNC_BADGE[a.syncState] || AGENTS_SYNC_BADGE.not_imported;
                return (
                  <div
                    key={a.id}
                    data-testid="agents-skill-row"
                    className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body text-ink truncate flex-1 min-w-0" title={a.id}>{a.name}</span>
                      {a.symlinkEscape ? (
                        <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded border cg-tone-err font-body">
                          符号链接逃逸 · 不可导入
                        </span>
                      ) : (
                        <span className={`shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded border font-body ${syncInfo.tone}`}>
                          {syncInfo.label}
                        </span>
                      )}
                      {a.version && <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono">v{a.version}</span>}
                      {a.importable && !a.symlinkEscape && (
                        <button
                          type="button"
                          onClick={() => stageAgentsSkill(a.id)}
                          disabled={manageBusy === `agents:${a.id}`}
                          className="shrink-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-2.5 py-1 rounded-md bg-accent/10 text-accent hover:bg-accent/20 flex items-center gap-1 font-body disabled:opacity-50"
                        >
                          {manageBusy === `agents:${a.id}` ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                          导入到 Claude
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => removeAgentsSkill(a)}
                        disabled={manageBusy === `agents-del:${a.id}`}
                        title="从开放生态目录移除"
                        className="shrink-0 p-1 rounded text-ink-faint hover:text-error hover:bg-error/10 disabled:opacity-50"
                      >
                        {manageBusy === `agents-del:${a.id}` ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                      </button>
                    </div>
                    {a.description && (
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body line-clamp-2">{a.description}</div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* 当前工作区项目技能（只读展示） */}
          {projectSkills.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-canvas-deep" data-testid="project-skills-section">
              <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink-muted font-body">
                <FolderOpen size={14} className="text-ink-faint shrink-0" />
                <span>当前项目 (.claude/skills) · 只读</span>
                <span className="font-mono text-ink-faint">{projectSkills.length}</span>
              </div>
              {projectSkills.map((p) => (
                <div key={p.id} className="bg-canvas-warm border border-canvas-deep rounded-lg p-3">
                  <div className="flex items-center gap-2">
                    <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body text-ink truncate flex-1">{p.name}</span>
                    <SkillCopyBtn name={p.id} />
                  </div>
                  {p.description && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body mt-1 line-clamp-2">{p.description}</div>}
                </div>
              ))}
            </div>
          )}
        </>
      ) : tab === 'archived' ? (
        <>
          {notice && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft bg-canvas-deep/60 border border-canvas-deep rounded px-2.5 py-1.5 font-body">{notice}</div>}
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">归档的技能已移出加载目录,claude 不再使用;恢复后重新生效。</div>
          {archived.length > 0 ? (
            <div className="space-y-2">
              {archived.map((s) => (
                <div
                  key={s.id}
                  onClick={() => setExpanded((p) => (p === `arch:${s.id}` ? null : `arch:${s.id}`))}
                  className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 cursor-pointer"
                  title="点击展开/收起完整简介"
                >
                  <div className="flex items-center gap-2">
                    <span className="text-[length:var(--fs-ui)] leading-[1.2] font-medium font-body text-ink-muted truncate flex-1" title={s.id}>{s.name}</span>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); manageSkill('restore', s.id); }}
                      disabled={!!manageBusy}
                      className="shrink-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-2 py-0.5 rounded bg-accent/10 text-accent hover:bg-accent/20 flex items-center gap-1 disabled:opacity-50"
                    >
                      {manageBusy === s.id ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}恢复
                    </button>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); manageSkill('delete', s.id); }}
                      disabled={!!manageBusy}
                      title="彻底删除归档"
                      className="shrink-0 p-1 rounded text-ink-faint hover:text-error hover:bg-error/10 disabled:opacity-50"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                  {s.description && (
                    <div className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body mt-1 ${expanded === `arch:${s.id}` ? 'whitespace-pre-wrap' : 'line-clamp-2'}`}>
                      {s.description}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-6 text-center bg-canvas-warm border border-canvas-deep rounded-lg">没有已归档的技能</div>
          )}
        </>
      ) : (
        <>
          {!marketOnly && (
            <button
              type="button"
              data-testid="skills-goto-market"
              onClick={() => window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'market' } }))}
              className="self-start text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint hover:text-accent font-body"
            >
              技能 / 插件 / MCP 一站浏览见「扩展市场」→
            </button>
          )}

          {/* 来源筹码行：国内精选置顶（离线可用），后接全部源 + 6 个海外源 */}
          <div className="flex flex-wrap items-center gap-1.5" data-testid="market-source-facet">
            <button
              type="button"
              data-testid="market-source-chip"
              data-source={CN_CURATED_SOURCE}
              onClick={() => { setActiveRepo(null); setActiveBranch(''); setCustomRepo(''); setSource(CN_CURATED_SOURCE); }}
              className={`inline-flex items-center gap-1 px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body rounded-md border transition-colors ${
                isCnCurated ? 'border-accent text-accent bg-accent/10 font-medium' : 'border-canvas-deep text-ink-muted hover:text-ink'}`}
            >
              <Sparkles size={14} />国内精选
              {curatedSkills.length > 0 && <span className="ml-0.5 font-mono opacity-75" data-testid="market-source-count">{curatedSkills.length}</span>}
            </button>
            {[{ id: ALL_SOURCES, name: '海外全部源' }, ...sources].map((s) => {
              const n = s.id === ALL_SOURCES ? (isAllSources ? official.length : undefined) : loadedCounts[s.id];
              return (
                <button
                  key={s.id}
                  type="button"
                  data-testid="market-source-chip"
                  data-source={s.id}
                  onClick={() => { setActiveRepo(null); setActiveBranch(''); setCustomRepo(''); setSource(s.id); }}
                  title={s.id === ALL_SOURCES ? '合并六个内置源(各源分别请求,单源失败不影响其它源)' : undefined}
                  className={`px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body rounded-md border transition-colors ${
                    !activeRepo && source === s.id ? 'border-accent text-accent bg-accent/10' : 'border-canvas-deep text-ink-muted hover:text-ink'}`}
                >
                  {s.name}
                  {typeof n === 'number' && <span className="ml-1 font-mono opacity-70" data-testid="market-source-count">{n}</span>}
                </button>
              );
            })}
            {marketOnly && headerBtns}
          </div>

          {/* 外部来源安全导入区：公网 Git URL + 本地 .zip / .md 上传与拖拽 */}
          <div
            data-testid="skills-external-import-box"
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const file = e.dataTransfer?.files?.[0];
              if (file) handleLocalFile(file);
            }}
            className={`rounded-lg border p-3 space-y-2 transition-colors ${
              dragOver ? 'border-accent bg-accent/5' : 'border-canvas-deep bg-canvas-warm'}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body inline-flex items-center gap-1.5">
                <ShieldCheck size={14} className="text-accent shrink-0" />
                外部技能导入（强制安装前 5 维安全体检）
              </span>
              <div className="flex items-center gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".zip,.md,application/zip"
                  data-testid="skill-archive-file-input"
                  className="sr-only"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) handleLocalFile(f);
                  }}
                />
                <button
                  type="button"
                  disabled={uploadBusy}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:border-accent hover:text-accent font-body transition-colors disabled:opacity-50"
                >
                  {uploadBusy ? <Loader2 size={14} className="animate-spin" /> : <ArrowDownToLine size={14} />}
                  上传 .zip / .md
                </button>
              </div>
            </div>

            <div className="flex gap-1.5">
              <div className="relative flex-1 min-w-0">
                <GitBranch size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-ghost" />
                <input
                  type="text"
                  data-testid="skill-git-url-input"
                  value={gitUrl}
                  onChange={(e) => setGitUrl(e.target.value)}
                  onCompositionStart={() => { gitComposingRef.current = true; }}
                  onCompositionEnd={() => { gitComposingRef.current = false; }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      if (isImeReactKeydown(e) || gitComposingRef.current) return;
                      e.preventDefault();
                      handleStageGitUrl();
                    }
                  }}
                  placeholder="输入公网 Git 仓库地址（https://... 或 git@host:owner/repo#tag）"
                  className="w-full bg-canvas border border-canvas-deep rounded-md pl-7 pr-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink placeholder-ink-ghost focus:outline-none focus:border-accent/40 font-mono"
                />
              </div>
              <button
                type="button"
                onClick={handleStageGitUrl}
                disabled={gitStaging || !gitUrl.trim()}
                className="shrink-0 px-2.5 py-1.5 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body hover:bg-accent/90 disabled:opacity-50 inline-flex items-center gap-1"
              >
                {gitStaging && <Loader2 size={14} className="animate-spin" />}
                体检导入
              </button>
            </div>

            {/* 单文件 .md 无法自动推导 ASCII ID 时的内联手输区 */}
            {pendingInlineMd && (
              <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-canvas-deep">
                <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body">
                  请为「{pendingInlineMd.filename}」指定 ASCII 技能 ID：
                </span>
                <input
                  type="text"
                  data-testid="skill-inline-md-id-input"
                  value={inlineMdId}
                  onChange={(e) => setInlineMdId(e.target.value)}
                  onCompositionStart={() => { mdIdComposingRef.current = true; }}
                  onCompositionEnd={() => { mdIdComposingRef.current = false; }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      if (isImeReactKeydown(e) || mdIdComposingRef.current) return;
                      e.preventDefault();
                      submitInlineMdId();
                    }
                  }}
                  placeholder="例如 my-cn-skill"
                  className="flex-1 min-w-[140px] bg-canvas border border-canvas-deep rounded-md px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-mono text-ink focus:outline-none focus:border-accent"
                />
                <button
                  type="button"
                  onClick={submitInlineMdId}
                  disabled={uploadBusy || !inlineMdId.trim()}
                  className="px-2.5 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] font-body disabled:opacity-50"
                >
                  开始体检
                </button>
                <button
                  type="button"
                  onClick={() => { setPendingInlineMd(null); setInlineMdId(''); }}
                  className="px-2 py-1 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body"
                >
                  取消
                </button>
              </div>
            )}
          </div>

          {notice && (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft bg-canvas-deep/60 border border-canvas-deep rounded px-2.5 py-1.5 font-body break-words">
              {notice}
            </div>
          )}

          {/* 独立市场搜索框（非统一扩展市场挂载时显示，保持 r71 锚点） */}
          {marketQuery === undefined && (
            <div className="relative">
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-ghost" />
              <input
                type="text"
                value={mq}
                onChange={(e) => setMq(e.target.value)}
                data-testid="market-search"
                placeholder="搜索市场技能（名称 / 描述，多个词需全部命中）..."
                className="w-full bg-canvas border border-canvas-deep rounded-lg pl-8 pr-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink placeholder-ink-ghost focus:outline-none focus:border-accent/40 font-body"
              />
            </div>
          )}

          {isCnCurated ? (
            /* ── 国内精选中文技能中心视图（离线直开） ── */
            <div className="space-y-3" data-testid="cn-curated-panel">
              <div className="flex flex-wrap items-center gap-1.5" data-testid="cn-curated-categories">
                <button
                  type="button"
                  onClick={() => setCuratedCat(ALL_CATEGORIES)}
                  className={`px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-body rounded-md border transition-colors ${
                    curatedCat === ALL_CATEGORIES ? 'border-accent text-accent bg-accent/10 font-medium' : 'border-canvas-deep text-ink-muted hover:text-ink'}`}
                >
                  全部<span className="ml-1 font-mono opacity-75">{curatedSkills.length}</span>
                </button>
                {curatedCategories.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setCuratedCat(c.id)}
                    className={`px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-body rounded-md border transition-colors ${
                      curatedCat === c.id ? 'border-accent text-accent bg-accent/10 font-medium' : 'border-canvas-deep text-ink-muted hover:text-ink'}`}
                  >
                    {c.label}
                    {typeof curatedCatCounts[c.id] === 'number' && (
                      <span className="ml-1 font-mono opacity-75">{curatedCatCounts[c.id]}</span>
                    )}
                  </button>
                ))}
              </div>

              {curatedErr && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded-lg border cg-tone-err px-3 py-2 font-body">{curatedErr}</div>
              )}

              {loadingCurated && curatedSkills.length === 0 ? (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-6 text-center flex items-center justify-center gap-2">
                  <Loader2 size={14} className="animate-spin" />正在加载国内精选中文技能…
                </div>
              ) : curatedView.length === 0 ? (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-6 text-center bg-canvas-warm border border-canvas-deep rounded-lg" data-testid="market-empty">
                  没有匹配的国内精选技能{mq.trim() ? `（搜索「${mq.trim()}」）` : ''}
                </div>
              ) : (
                <div className="space-y-2" data-testid="cn-curated-list">
                  {curatedView.map((sk) => (
                    <div
                      key={sk.id}
                      data-testid="cn-curated-card"
                      style={ROW_CV}
                      className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 space-y-2"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body text-ink min-w-0 flex-1 truncate" title={sk.id}>
                          {sk.title}
                        </span>
                        <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded border cg-tone-ok font-body inline-flex items-center gap-1">
                          <ShieldCheck size={14} />{sk.bundled ? '官方内置' : '镜像 · 需体检'}
                        </span>
                        {sk.version && (
                          <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono">
                            v{sk.version}
                          </span>
                        )}
                      </div>
                      <div className="text-[length:var(--fs-ui)] text-ink-muted font-body leading-relaxed">
                        {sk.summary || sk.description}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(sk.tags || []).map((t) => (
                          <span key={t} className="text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded bg-canvas-deep text-ink-faint font-body">
                            {t}
                          </span>
                        ))}
                        <div className="ml-auto flex items-center gap-1.5">
                          {sk.bundled && (
                            <button
                              type="button"
                              onClick={() => openCuratedPreview(sk)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted hover:text-ink hover:bg-canvas-deep font-body transition-colors"
                            >
                              <Eye size={14} />预览
                            </button>
                          )}
                          {sk.installed ? (
                            <button
                              type="button"
                              onClick={() => installCuratedSkill(sk)}
                              disabled={curatedBusyId === sk.id}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border cg-tone-ok text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body disabled:opacity-50"
                            >
                              {curatedBusyId === sk.id ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
                              已安装
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => installCuratedSkill(sk)}
                              disabled={curatedBusyId === sk.id}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body hover:bg-accent/90 transition-colors disabled:opacity-50"
                            >
                              {curatedBusyId === sk.id ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                              安装
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            /* ── 海外源 / 全部源 / 自定义仓库视图（全部导入走两阶段体检） ── */
            <>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={customRepo}
                  onChange={(e) => setCustomRepo(e.target.value)}
                  onCompositionStart={() => { customRepoComposingRef.current = true; }}
                  onCompositionEnd={() => { customRepoComposingRef.current = false; }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !isImeReactKeydown(e) && !customRepoComposingRef.current) {
                      e.preventDefault();
                      loadCustomRepo();
                    }
                  }}
                  placeholder="owner/repo、@分支、或 GitHub/Gitee 仓库地址(含 /tree/分支)"
                  className="flex-1 min-w-0 bg-canvas border border-canvas-deep rounded-md px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink placeholder-ink-ghost focus:outline-none focus:border-accent/40 font-mono"
                />
                <button
                  type="button"
                  onClick={loadCustomRepo}
                  disabled={loadingOff || !customRepo.trim()}
                  className="shrink-0 px-2.5 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body hover:bg-accent/90 disabled:opacity-50"
                >
                  拉取仓库
                </button>
              </div>

              {savedRepos.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {savedRepos.map((r) => {
                    const rhost = r.host || 'github';
                    const label = `${r.repo}${r.branch ? `@${r.branch}` : ''}`;
                    const active = activeRepo === r.repo && (activeBranch || '') === (r.branch || '') && activeHost === rhost;
                    return (
                      <span
                        key={`${rhost}:${label}`}
                        className={`inline-flex items-center gap-1 pl-2 pr-1 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono rounded-md border transition-colors ${
                          active ? 'border-accent text-accent bg-accent/10' : 'border-canvas-deep text-ink-muted'}`}
                      >
                        {rhost === 'gitee' && <span className="text-[length:var(--fs-ui)] leading-[1.2] px-1 rounded border cg-tone-err shrink-0">Gitee</span>}
                        <button type="button" onClick={() => openSavedRepo(r)} className="hover:text-accent max-w-[180px] truncate" title={`打开 ${rhost === 'gitee' ? 'Gitee: ' : ''}${label}`}>{label}</button>
                        <button type="button" onClick={() => deleteSavedRepo(r)} title="从列表删除(不删已装 skill)" className="p-0.5 rounded text-ink-faint hover:text-error hover:bg-error/10"><X size={14} /></button>
                      </span>
                    );
                  })}
                </div>
              )}

              {activeRepo ? (
                <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono">
                  <span className="text-accent">{activeHost === 'gitee' ? 'Gitee ' : ''}仓库:{activeRepo}{(officialMeta.branch || activeBranch) ? `@${officialMeta.branch || activeBranch}` : ''}</span>
                  <button type="button" onClick={() => { setActiveRepo(null); setActiveBranch(''); setActiveHost('github'); setCustomRepo(''); }} className="text-ink-faint hover:text-ink underline">返回内置源</button>
                </div>
              ) : sources.find((s) => s.id === source)?.url && (
                <a
                  href={sources.find((s) => s.id === source).url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint hover:text-accent font-mono"
                >
                  <ExternalLink size={14} />{officialMeta.repo || sources.find((s) => s.id === source).url}
                </a>
              )}

              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body flex items-center gap-1.5 flex-wrap">
                <span>
                  GitHub 令牌:{ghTokenSource
                    ? ({ env: '已配置(环境变量)', pat: '已配置(手动填入)', gh: '已配置(自动使用 gh 命令行登录态)' }[ghTokenSource] || '已配置')
                    : '未配置(匿名接口限 60 次/小时)'}
                </span>
                {ghTokenSource === 'pat' ? (
                  <button type="button" onClick={clearToken} disabled={tokenBusy} className="underline hover:text-error disabled:opacity-50">清除</button>
                ) : (
                  <button type="button" onClick={() => { setTokenOpen((v) => !v); setTokenMsg(''); }} className="underline hover:text-accent">
                    {tokenOpen ? '收起' : '填入令牌'}
                  </button>
                )}
                {tokenMsg && !tokenOpen && <span className="text-error">{tokenMsg}</span>}
              </div>

              {tokenOpen && ghTokenSource !== 'pat' && (
                <div className="space-y-1">
                  <div className="flex gap-1.5">
                    <input
                      type="password"
                      value={tokenInput}
                      autoComplete="off"
                      onChange={(e) => setTokenInput(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) { e.preventDefault(); saveToken(); } }}
                      placeholder="粘贴 GitHub 令牌(仅需 public_repo 读权限)"
                      className="flex-1 min-w-0 bg-canvas border border-canvas-deep rounded-md px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink placeholder-ink-ghost focus:outline-none focus:border-accent/40 font-mono"
                    />
                    <button type="button" onClick={saveToken} disabled={tokenBusy || !tokenInput.trim()} className="shrink-0 px-2.5 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] font-body hover:bg-accent/90 disabled:opacity-50">
                      {tokenBusy ? '验证中…' : '保存'}
                    </button>
                  </div>
                  {tokenMsg && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{tokenMsg}</div>}
                </div>
              )}

              {offErr && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded border cg-tone-err px-2.5 py-1.5 break-all font-body">{offErr}</div>}

              <div className="flex items-center gap-1.5 flex-wrap text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
                {[['all', '全部', marketStats.total], ['available', '未安装', marketStats.available], ['installed', '已安装', marketStats.installed]].map(([v, label, n]) => (
                  <button
                    key={v}
                    type="button"
                    data-testid="market-installed-filter"
                    data-value={v}
                    onClick={() => setInstFilter(v)}
                    className={`px-2 py-0.5 rounded-md border transition-colors ${
                      instFilter === v ? 'border-accent text-accent bg-accent/10' : 'border-canvas-deep text-ink-muted hover:text-ink'}`}
                  >
                    {label}<span className="ml-1 font-mono opacity-70">{n}</span>
                  </button>
                ))}
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value)}
                  data-testid="market-sort"
                  title="排序依据"
                  className="ml-auto bg-canvas border border-canvas-deep rounded-md px-1.5 py-0.5 text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted focus:outline-none focus:border-accent/40"
                >
                  <option value="name">名称 A→Z</option>
                  <option value="name-desc">名称 Z→A</option>
                  <option value="source">按来源</option>
                </select>
              </div>

              {(mq.trim() || instFilter !== 'all') && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body" data-testid="market-result-count">
                  命中 {marketView.length} / {official.length} 条
                </div>
              )}

              {ms.selMode && (
                <BatchBar
                  count={ms.count}
                  busy={ms.busy}
                  onDelete={onBatchDeleteImport}
                  onExit={ms.exit}
                  noun="个已装技能"
                  allIds={installedIds}
                  onSetAll={ms.setAll}
                  selectedSet={ms.selected}
                />
              )}

              {officialMeta.truncatedDesc && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
                  {isAllSources
                    ? '条目较多的源(Composio / Hermes)仅列名称,不预取描述;这些条目按名称检索,导入后可在本机查看完整描述。'
                    : '该源 skill 较多,仅列名称(不预取描述);导入后可在本机查看。'}
                </div>
              )}

              {marketNoneFound ? (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2" data-testid="market-none-found">
                  {offErr
                    ? '技能列表为空:本次加载失败,原因见上方提示;处理后可点右上角刷新重试。'
                    : '这个仓库里没有找到技能(SKILL.md):技能仓库需在根目录或某个子目录下包含 SKILL.md 文件。'}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => stageAndInstallRemote(notInstalled.map((s) => s.id), false, 'all')}
                  disabled={loadingOff || busy.size > 0 || notInstalled.length === 0 || ms.selMode || isAllSources}
                  title={isAllSources ? '合并视图不支持整批导入,请先在上方选定单个来源' : undefined}
                  className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium hover:bg-accent/90 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {busy.has('all') ? <Loader2 size={14} className="animate-spin" /> : <CloudDownload size={14} />}
                  {loadingOff ? '加载中…' : isAllSources ? '选定单个来源后可一键导入' : notInstalled.length === 0 ? '此源已全部安装' : `一键导入全部(${notInstalled.length})`}
                </button>
              )}

              {loadingOff ? (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-6 text-center flex items-center justify-center gap-2">
                  <Loader2 size={14} className="animate-spin" />加载…
                </div>
              ) : marketView.length === 0 && official.length > 0 ? (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-6 text-center bg-canvas-warm border border-canvas-deep rounded-lg" data-testid="market-empty">
                  没有匹配的技能{mq.trim() ? `（搜索「${mq.trim()}」）` : ''}
                </div>
              ) : (
                <div className="space-y-2" data-testid="market-list">
                  {marketView.map((s) => {
                    const k = marketKey(s);
                    return (
                      <div
                        key={k}
                        data-testid="market-row"
                        style={ROW_CV}
                        onClick={() => (ms.selMode ? (s.installed && ms.toggle(s.id)) : setExpanded((p) => (p === `off:${k}` ? null : `off:${k}`)))}
                        className={`bg-canvas-warm border border-canvas-deep rounded-lg p-3 cursor-pointer ${ms.selMode && !s.installed ? 'opacity-40' : ''}`}
                        title={ms.selMode ? (s.installed ? '点击勾选' : '未安装,无可删除') : '点击展开/收起完整简介'}
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          {ms.selMode && s.installed && <SelCheckbox checked={ms.selected.has(s.id)} onClick={() => ms.toggle(s.id)} />}
                          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body text-ink truncate flex-1 min-w-0" title={s.id}>{s.name}</span>
                          {isAllSources && s.source && (
                            <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-body" data-testid="market-row-source">
                              {srcName[s.source] || s.source}
                            </span>
                          )}
                          {s.version && <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono">v{s.version}</span>}
                          <SkillCopyBtn name={s.id} />
                          {ms.selMode ? null : s.installed ? (
                            <>
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); stageAndInstallRemote([s.id], true, k, true, s.source); }}
                                disabled={busy.has(k) || busy.has('all')}
                                className="shrink-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-2 py-0.5 rounded border border-canvas-deep text-ink-faint hover:text-ink hover:bg-canvas-deep flex items-center gap-1 disabled:opacity-50"
                                title="已安装 — 点击经安全体检用该源最新版本覆盖"
                              >
                                {busy.has(k) ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} className="text-success" />}已装·可更新覆盖
                              </button>
                              <button
                                type="button"
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  if (await manageSkill('delete', s.id)) {
                                    activeRepo ? loadOfficial(null, activeRepo, activeBranch, activeHost) : loadOfficial(source);
                                  }
                                }}
                                disabled={!!manageBusy || busy.has(k) || busy.has('all')}
                                className="shrink-0 p-1 rounded text-ink-faint hover:text-error hover:bg-canvas-deep disabled:opacity-50"
                                title="删除本机已装的该技能(永久移除,需重新下载)"
                              >
                                {manageBusy === s.id ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); stageAndInstallRemote([s.id], false, k, false, s.source); }}
                              disabled={busy.has(k) || busy.has('all')}
                              className="shrink-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-2 py-0.5 rounded bg-accent/10 text-accent hover:bg-accent/20 flex items-center gap-1 disabled:opacity-50"
                            >
                              {busy.has(k) ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}导入
                            </button>
                          )}
                        </div>
                        {s.description && (
                          <div className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body mt-1 ${expanded === `off:${k}` ? 'whitespace-pre-wrap' : 'line-clamp-2'}`}>
                            {s.description}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* 内置精选中文技能只读预览弹窗 */}
      {previewState && (
        <SkillPreviewModal
          skill={previewState.skill}
          content={previewState.content}
          loading={previewState.loading}
          error={previewState.error}
          onClose={closeCuratedPreview}
        />
      )}

      {/* 第三方技能安装前强制静态安全体检弹窗 */}
      {auditModal && (
        <SkillSecurityAuditModal
          stageData={auditModal.stageData}
          defaultOverwrite={auditModal.defaultOverwrite}
          onCommitted={handleAuditCommitted}
          onCancel={() => setAuditModal(null)}
        />
      )}
    </div>
  );
}
