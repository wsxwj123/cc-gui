// r347: 4 宿主共享的可视化标注零打扰状态机（稳定递增编号、全局 20 配额联动、5 级单层 Esc、漂移锁绘、关画布重绘与 Send 防空发）
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore, registerPendingCanvasRecompose } from '../stores/sessionStore.js';
import { focusedComposerKey } from '../utils/steerQueue.js';
import {
  CONTEXT_CHIP_LIMITS,
  canSendAnnotatedMessage,
  createContextChipId,
  getAvailableCanvasQuota,
  resolveCanvasEscAction,
} from '../utils/contextChips.js';
import {
  composeAnnotatedImage,
  cropRegionFromBaseBlob,
  runGuardedCanvasRecompose,
} from '../utils/canvasCompose.js';
import { isImeKeydown } from '../utils/imeGuard.js';

/**
 * 宿主模式能力分类：
 * - 'managed-canvas'：受控 Chrome 实时画布（支持多选元素 + 自由绘制 + 同帧脱敏合成图）
 * - 'image'：图片预览（隐藏选元素，支持自由绘制 + 同源原图合成图，SVG 遇 taint 降级）
 * - 'local-direct'：localhost 直连 iframe（支持多选元素 + 纯 SVG 裁图，自由绘制引导切至画布）
 * - 'sandbox-html'：沙箱内嵌本地 HTML（支持多选元素 + 纯 SVG 裁图，落盘文件自由绘制引导在浏览器打开）
 */
export function useVisualAnnotationSession({
  groupKey,
  hostType = 'managed-canvas',
  filePath = '',
  pageUrl = '',
  pageTitle = '',
  captureBaseFn = null, // async () => { cleanBaseBlob, cleanBaseWidth, cleanBaseHeight, viewportWidth, viewportHeight } | { failClosed: true } | { tainted: true }
  onSwitchToCanvas = null,
  onClearExternalBadges = null,
}) {
  const remoteAccessProfile = useStore((s) => s.remoteAccessProfile);
  const isReadonlyTunnel = remoteAccessProfile === 'readonly-approve';
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const [toolbarOpen, setToolbarOpen] = useState(false);
  const [activeTool, setActiveTool] = useState(null); // null | 'select' | 'brush' | 'rect' | 'text'
  const [items, setItems] = useState([]); // Array<{ id, chipId, badgeIndex, toolType, normRect, points, canvasLabel, note, selector, tagName, elementLabel, computedStyles, sensitive, snippet, cropPreviewUrl, cropBlob, url, pageTitle }>
  const [activeItemId, setActiveItemId] = useState(null);
  const [pendingTextAnchor, setPendingTextAnchor] = useState(null); // { normX, normY } | null
  const [viewportDrifted, setViewportDrifted] = useState(false);
  const [driftReason, setDriftReason] = useState('');
  const [failClosedNotice, setFailClosedNotice] = useState('');
  const [hostSwitchNotice, setHostSwitchNotice] = useState('');
  const [readonlyNotice, setReadonlyNotice] = useState('');

  const nextBadgeIndexRef = useRef(1);
  const frozenBaseRef = useRef(null); // { cleanBaseBlob, cleanBaseWidth, cleanBaseHeight, viewportWidth, viewportHeight }
  const hasFreehandRef = useRef(false);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const groupKeyRef = useRef(groupKey);
  groupKeyRef.current = groupKey;
  const pageUrlRef = useRef(pageUrl);
  pageUrlRef.current = pageUrl;
  const pageTitleRef = useRef(pageTitle);
  pageTitleRef.current = pageTitle;
  const toolbarOpenRef = useRef(toolbarOpen);
  toolbarOpenRef.current = toolbarOpen;
  const activeToolRef = useRef(activeTool);
  activeToolRef.current = activeTool;
  const activeItemIdRef = useRef(activeItemId);
  activeItemIdRef.current = activeItemId;
  const pendingTextRef = useRef(pendingTextAnchor);
  pendingTextRef.current = pendingTextAnchor;

  const isPixelHost = hostType === 'managed-canvas' || hostType === 'image';
  const supportsElementSelect = hostType !== 'image';

  const getPermKey = useCallback(() => focusedComposerKey(useStore.getState()), []);

  // 根据当前 items 同步到 sessionStore.draftContextChips 与 draftCanvasSnapshots
  const syncItemsToStore = useCallback((nextItems, { skipComposite = false } = {}) => {
    const gk = groupKeyRef.current;
    if (!gk) return;
    const permKey = getPermKey();
    const store = useStore.getState();

    const chipList = nextItems.map((it) => ({
      id: it.chipId || it.id,
      kind: it.toolType === 'select' ? 'element' : 'canvas',
      badgeIndex: it.badgeIndex,
      groupKey: gk,
      title: it.toolType === 'select'
        ? (it.elementLabel || it.tagName || '元素')
        : (it.toolType === 'text' ? (it.canvasLabel || '文字标注') : (it.toolType === 'brush' ? '画笔标注' : '框选区域')),
      tagName: it.tagName || '',
      selector: it.selector || '',
      elementLabel: it.elementLabel || '',
      computedStyles: it.computedStyles || [],
      sensitive: Boolean(it.sensitive),
      snippet: it.snippet || '',
      note: it.note || '',
      toolType: it.toolType,
      canvasLabel: it.canvasLabel || '',
      filePath: filePath || '',
      url: it.url || pageUrl || '',
      pageTitle: it.pageTitle || pageTitle || '',
      cropPreviewUrl: it.sensitive ? '' : (it.cropPreviewUrl || ''),
      cropBlob: it.sensitive ? null : (it.cropBlob || null),
    }));

    store.replaceDraftContextChipGroup(permKey, gk, chipList);

    if (nextItems.length === 0) {
      store.removeDraftCanvasSnapshot(permKey, gk);
      return;
    }

    const base = frozenBaseRef.current;
    if (!skipComposite && base?.cleanBaseBlob) {
      const snapshotItems = nextItems.map((it) => ({
        id: it.id,
        chipId: it.chipId || it.id,
        badgeIndex: it.badgeIndex,
        toolType: it.toolType,
        normRect: it.normRect ? { ...it.normRect } : null,
        points: Array.isArray(it.points) ? it.points.map((p) => ({ ...p })) : null,
        canvasLabel: it.canvasLabel || '',
        note: it.note || '',
      }));
      const recomposeP = runGuardedCanvasRecompose({
        key: permKey,
        groupKey: gk,
        cleanBaseBlob: base.cleanBaseBlob,
        nextItems: snapshotItems,
        composeFn: composeAnnotatedImage,
        isStillValid: () => {
          if (!mountedRef.current) return false;
          const curChips = useStore.getState().draftContextChips?.[permKey] || [];
          return curChips.some((c) => c?.groupKey === gk);
        },
        onApply: (composed, gen) => {
          useStore.getState().setDraftCanvasSnapshot(permKey, gk, {
            cleanBaseBlob: base.cleanBaseBlob,
            cleanBaseWidth: base.cleanBaseWidth,
            cleanBaseHeight: base.cleanBaseHeight,
            itemsSnapshot: snapshotItems,
            compositeBlob: composed.blob,
            compositeObjectUrl: composed.objectUrl,
            updatedAt: Date.now(),
          }, { expectedGen: gen });
        },
      });
      registerPendingCanvasRecompose(permKey, recomposeP);
    }
  }, [filePath, pageUrl, pageTitle, getPermKey]);

  // 左侧芯片被用户删除或清空时反向同步画布
  useEffect(() => {
    const onChipRemoved = (ev) => {
      const detail = ev?.detail;
      if (!detail || detail.groupKey !== groupKeyRef.current) return;
      const cid = detail.chipId;
      setItems((prev) => {
        const filtered = prev.filter((it) => (it.chipId || it.id) !== cid);
        if (filtered.length === prev.length) return prev;
        if (activeItemIdRef.current === cid) setActiveItemId(null);
        return filtered;
      });
    };
    const onChipsCleared = (ev) => {
      const gk = groupKeyRef.current;
      if (!gk) return;
      if (ev?.detail?.groupKey && ev.detail.groupKey !== gk) return;
      setItems([]);
      setActiveItemId(null);
      setPendingTextAnchor(null);
      setViewportDrifted(false);
      setDriftReason('');
      setFailClosedNotice('');
      frozenBaseRef.current = null;
      hasFreehandRef.current = false;
      nextBadgeIndexRef.current = 1;
      onClearExternalBadges?.();
    };
    window.addEventListener('cgui:context-chip-removed', onChipRemoved);
    window.addEventListener('cgui:context-chips-cleared', onChipsCleared);
    return () => {
      window.removeEventListener('cgui:context-chip-removed', onChipRemoved);
      window.removeEventListener('cgui:context-chips-cleared', onChipsCleared);
    };
  }, [onClearExternalBadges]);

  // 宿主 groupKey 切换时：清空旧引用，若 store 中有该新 groupKey 残留芯片则恢复
  useEffect(() => {
    const permKey = getPermKey();
    const existingChips = (useStore.getState().draftContextChips?.[permKey] || [])
      .filter((c) => c?.groupKey === groupKey);
    const snap = useStore.getState().draftCanvasSnapshots?.[permKey]?.[groupKey];

    if (existingChips.length > 0) {
      const snapById = new Map((snap?.itemsSnapshot || []).map((s) => [s.chipId || s.id, s]));
      const restored = existingChips.map((c) => {
        const s = snapById.get(c.id);
        return {
          id: c.id,
          chipId: c.id,
          badgeIndex: c.badgeIndex || 1,
          toolType: c.toolType || (c.kind === 'element' ? 'select' : 'rect'),
          normRect: s?.normRect || null,
          points: s?.points || null,
          canvasLabel: c.canvasLabel || '',
          note: c.note || '',
          selector: c.selector || '',
          tagName: c.tagName || '',
          elementLabel: c.elementLabel || c.title || '',
          computedStyles: c.computedStyles || [],
          sensitive: Boolean(c.sensitive),
          snippet: c.snippet || '',
          cropPreviewUrl: c.cropPreviewUrl || '',
          cropBlob: c.cropBlob || null,
          url: c.url || pageUrlRef.current || '',
          pageTitle: c.pageTitle || pageTitleRef.current || '',
        };
      });
      setItems(restored);
      const maxIdx = restored.reduce((m, it) => Math.max(m, it.badgeIndex || 0), 0);
      nextBadgeIndexRef.current = Math.max(1, maxIdx + 1);
      if (snap?.cleanBaseBlob) {
        frozenBaseRef.current = {
          cleanBaseBlob: snap.cleanBaseBlob,
          cleanBaseWidth: snap.cleanBaseWidth,
          cleanBaseHeight: snap.cleanBaseHeight,
          viewportWidth: snap.cleanBaseWidth,
          viewportHeight: snap.cleanBaseHeight,
        };
      } else {
        frozenBaseRef.current = null;
      }
    } else {
      setItems([]);
      nextBadgeIndexRef.current = 1;
      frozenBaseRef.current = null;
    }
    setActiveTool(null);
    setActiveItemId(null);
    setPendingTextAnchor(null);
    setViewportDrifted(false);
    setDriftReason('');
    setFailClosedNotice('');
    setHostSwitchNotice('');
    hasFreehandRef.current = false;
  }, [groupKey, getPermKey]);

  // 监测发送完成后左侧芯片归零时同步重置画布（保留工具条静息态，不强行关面板）
  const chipsForCurrentGroup = useStore((s) => {
    const pk = focusedComposerKey(s);
    const list = s.draftContextChips?.[pk];
    if (!Array.isArray(list) || !groupKey) return 0;
    let n = 0;
    for (let i = 0; i < list.length; i += 1) {
      if (list[i]?.groupKey === groupKey) n += 1;
    }
    return n;
  });

  useEffect(() => {
    if (chipsForCurrentGroup === 0 && itemsRef.current.length > 0) {
      setItems([]);
      setActiveItemId(null);
      setPendingTextAnchor(null);
      setViewportDrifted(false);
      setDriftReason('');
      setFailClosedNotice('');
      frozenBaseRef.current = null;
      hasFreehandRef.current = false;
      nextBadgeIndexRef.current = 1;
      onClearExternalBadges?.();
    }
  }, [chipsForCurrentGroup, onClearExternalBadges]);

  // 打开/关闭工具条（点 × 隐藏圆标保留左侧芯片；再次打开无缝从 store 恢复）
  const openToolbar = useCallback(() => {
    if (isReadonlyTunnel) {
      setReadonlyNotice('当前为公网只读模式（readonly-approve），禁止标注上传与发送');
      useStore.getState().setContextChipNotice({
        level: 'warning',
        text: '当前公网访问模式（只读观摩 + 审批）不允许执行标注上传与发送',
      });
    }
    // 从 store 无缝恢复该组既有芯片（若本地已空但 store 仍在）
    const gk = groupKeyRef.current;
    if (gk && itemsRef.current.length === 0) {
      const pk = getPermKey();
      const existing = (useStore.getState().draftContextChips?.[pk] || []).filter((c) => c?.groupKey === gk);
      if (existing.length > 0) {
        const snap = useStore.getState().draftCanvasSnapshots?.[pk]?.[gk];
        const snapById = new Map((snap?.itemsSnapshot || []).map((s) => [s.chipId || s.id, s]));
        const restored = existing.map((c) => {
          const s = snapById.get(c.id);
          return {
            id: c.id,
            chipId: c.id,
            badgeIndex: c.badgeIndex || 1,
            toolType: c.toolType || (c.kind === 'element' ? 'select' : 'rect'),
            normRect: s?.normRect || null,
            points: s?.points || null,
            canvasLabel: c.canvasLabel || '',
            note: c.note || '',
            selector: c.selector || '',
            tagName: c.tagName || '',
            elementLabel: c.elementLabel || c.title || '',
            computedStyles: c.computedStyles || [],
            sensitive: Boolean(c.sensitive),
            snippet: c.snippet || '',
            cropPreviewUrl: c.cropPreviewUrl || '',
            cropBlob: c.cropBlob || null,
            url: c.url || pageUrl || '',
            pageTitle: c.pageTitle || pageTitle || '',
          };
        });
        setItems(restored);
        const maxIdx = restored.reduce((m, it) => Math.max(m, it.badgeIndex || 0), 0);
        nextBadgeIndexRef.current = Math.max(nextBadgeIndexRef.current, maxIdx + 1);
      }
    }
    setToolbarOpen(true);
  }, [isReadonlyTunnel, getPermKey, pageUrl, pageTitle]);

  const closeToolbar = useCallback(() => {
    setActiveItemId(null);
    setPendingTextAnchor(null);
    setActiveTool(null);
    setHostSwitchNotice('');
    setToolbarOpen(false);
  }, []);

  const toggleToolbar = useCallback(() => {
    if (toolbarOpenRef.current) closeToolbar();
    else openToolbar();
  }, [openToolbar, closeToolbar]);

  // 选择工具（在隔离宿主点画笔/矩形/T 弹出切画布引导，绝不伪造底图）
  const selectTool = useCallback((tool) => {
    setHostSwitchNotice('');
    if (tool === activeToolRef.current) {
      setActiveTool(null);
      return;
    }
    if (tool === 'select' && !supportsElementSelect) return;
    if (!isPixelHost && (tool === 'brush' || tool === 'rect' || tool === 'text')) {
      setHostSwitchNotice(
        hostType === 'local-direct'
          ? '本地直连预览仅支持选元素与纯 SVG 裁图，自由绘制与整页合成需切换至实时画布模式'
          : '沙箱 HTML 预览仅支持选元素与纯 SVG 裁图，自由绘制与整页合成请在内置浏览器实时画布中打开',
      );
      return;
    }
    setActiveTool(tool);
  }, [supportsElementSelect, isPixelHost, hostType]);

  // 确认全局 20 芯片配额是否仍有余量
  const checkQuotaAvailable = useCallback(() => {
    const pk = getPermKey();
    const allChips = useStore.getState().draftContextChips?.[pk] || [];
    const avail = getAvailableCanvasQuota(allChips, groupKeyRef.current);
    if (itemsRef.current.length >= avail) {
      useStore.getState().setContextChipNotice({
        level: 'warning',
        text: `上下文芯片已达全局上限（最多 ${CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE} 张），请先删除部分芯片再继续标注`,
      });
      return false;
    }
    return true;
  }, [getPermKey]);

  // 截帧并锁存已脱敏底图（首次绘制或选元素裁图调用）
  const ensureCleanBase = useCallback(async ({ forceFresh = false } = {}) => {
    if (!isPixelHost || typeof captureBaseFn !== 'function') return null;
    if (!forceFresh && frozenBaseRef.current?.cleanBaseBlob) {
      return frozenBaseRef.current;
    }
    const res = await captureBaseFn();
    if (!res) return null;
    if (res.failClosed) {
      setFailClosedNotice('页面节点过多、敏感区域超预算或截帧超时，已跳过像素截帧保护隐私（仍保留纯文本脱敏定位）');
      return { failClosed: true };
    }
    if (res.tainted) {
      setFailClosedNotice('当前静态 SVG 受浏览器画布安全限制，已平滑降级为纯矢量编号标注');
      return { tainted: true };
    }
    if (res.cleanBaseBlob) {
      setFailClosedNotice('');
      if (!frozenBaseRef.current) {
        frozenBaseRef.current = res;
      }
      return res;
    }
    return null;
  }, [isPixelHost, captureBaseFn]);

  // 添加元素标注（来自受控 Chrome / localhost 直连 / 沙箱 HTML）：0ms 同步入列并弹气泡，受控 Chrome 后台异步完成同帧原子截帧裁图并在发送前统一 await
  const addElementItem = useCallback(async (hit, { normRect = null, openBubble = true } = {}) => {
    if (!hit) return null;
    if (isReadonlyTunnel) {
      const msg = '当前为公网只读模式（readonly-approve），禁止标注上传与发送';
      setReadonlyNotice(msg);
      useStore.getState().setContextChipNotice({ level: 'warning', text: msg });
      return null;
    }
    if (!checkQuotaAvailable()) return null;

    const id = createContextChipId('anno');
    const badgeIndex = nextBadgeIndexRef.current;
    nextBadgeIndexRef.current += 1;

    const sensitive = Boolean(hit.sensitive);
    const newItem = {
      id,
      chipId: id,
      badgeIndex,
      toolType: 'select',
      normRect,
      points: null,
      canvasLabel: '',
      note: '',
      selector: sensitive ? (hit.tagName || 'element') : (hit.selector || hit.tagName || 'element'),
      tagName: hit.tagName || 'element',
      elementLabel: sensitive ? (hit.tagName || 'element') : (hit.elementLabel || hit.label || hit.selector || hit.tagName || '元素'),
      computedStyles: sensitive ? [] : (Array.isArray(hit.computedStyles) ? hit.computedStyles : []),
      sensitive,
      snippet: hit.snippet || hit.text || '',
      cropPreviewUrl: '',
      cropBlob: null,
      url: hit.url || pageUrl || '',
      pageTitle: hit.title || pageTitle || '',
    };

    const nextItems = [...itemsRef.current, newItem];
    itemsRef.current = nextItems;
    setItems(nextItems);
    syncItemsToStore(nextItems, { skipComposite: hostType === 'managed-canvas' });
    if (openBubble) setActiveItemId(id);

    // 受控 Chrome 实时画布：后台异步执行同帧原子截帧并完成敏感遮蔽后再裁图（不受后续滚动影响）
    if (hostType === 'managed-canvas') {
      const pk = getPermKey();
      const bgTask = (async () => {
        const cap = await ensureCleanBase({ forceFresh: true });
        let cropPreviewUrl = '';
        let cropBlob = null;
        if (cap && !cap.failClosed && !cap.tainted && cap.cleanBaseBlob) {
          if (!frozenBaseRef.current) frozenBaseRef.current = cap;
          if (!sensitive && normRect && normRect.w > 0 && normRect.h > 0) {
            const cropped = await cropRegionFromBaseBlob(cap.cleanBaseBlob, normRect);
            if (cropped) {
              cropPreviewUrl = cropped.previewUrl;
              cropBlob = cropped.blob;
            }
          }
        }
        const revokeOrphanCrop = () => {
          if (cropPreviewUrl && cropPreviewUrl.startsWith('blob:')) {
            try { URL.revokeObjectURL(cropPreviewUrl); } catch { /* ignore */ }
          }
        };
        if (!mountedRef.current) {
          revokeOrphanCrop();
          return;
        }
        const latest = itemsRef.current;
        if (!latest.some((it) => it.id === id)) {
          revokeOrphanCrop();
          return;
        }
        const updated = latest.map((it) => (
          it.id === id ? { ...it, cropPreviewUrl: cropPreviewUrl || it.cropPreviewUrl, cropBlob: cropBlob || it.cropBlob } : it
        ));
        itemsRef.current = updated;
        setItems(updated);
        syncItemsToStore(updated);
      })().catch(() => {});
      registerPendingCanvasRecompose(pk, bgTask);
    }

    return newItem;
  }, [isReadonlyTunnel, checkQuotaAvailable, hostType, ensureCleanBase, getPermKey, pageUrl, pageTitle, syncItemsToStore]);

  // 异步回填纯 SVG 局部裁图（沙箱 HTML / localhost 直连用）
  const attachSvgCropBySelector = useCallback((selector, dataUrl) => {
    if (!selector || !dataUrl) return;
    // 转 Blob 以便发送时统一上传
    let blob = null;
    try {
      const comma = dataUrl.indexOf(',');
      if (comma > 0) {
        const bin = atob(dataUrl.slice(comma + 1));
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
        blob = new Blob([arr], { type: 'image/png' });
      }
    } catch { blob = null; }

    setItems((prev) => {
      let changed = false;
      const next = prev.map((it) => {
        if (!it.sensitive && it.selector === selector && !it.cropPreviewUrl) {
          changed = true;
          return { ...it, cropPreviewUrl: dataUrl, cropBlob: blob };
        }
        return it;
      });
      if (changed) syncItemsToStore(next, { skipComposite: true });
      return changed ? next : prev;
    });
  }, [syncItemsToStore]);

  // 添加自由绘制标注（brush / rect / text）：先 0ms 同步入列并弹出气泡，后台异步完成脱敏裁图与整页合成（发送前统一 await）
  const addFreehandItem = useCallback(async ({ toolType, normRect, points = null, canvasLabel = '', openBubble = false }) => {
    if (isReadonlyTunnel) {
      const msg = '当前为公网只读模式（readonly-approve），禁止标注上传与发送';
      setReadonlyNotice(msg);
      useStore.getState().setContextChipNotice({ level: 'warning', text: msg });
      return null;
    }
    if (viewportDrifted) {
      setDriftReason('页面已滚动或尺寸变化，已锁定禁止向旧快照追加绘制；请先发送或清空重标');
      return null;
    }
    if (!checkQuotaAvailable()) return null;

    hasFreehandRef.current = true;
    const id = createContextChipId('anno');
    const badgeIndex = nextBadgeIndexRef.current;
    nextBadgeIndexRef.current += 1;

    const newItem = {
      id,
      chipId: id,
      badgeIndex,
      toolType,
      normRect,
      points,
      canvasLabel: String(canvasLabel || '').trim(),
      note: '',
      selector: '',
      tagName: '',
      elementLabel: toolType === 'text' ? (String(canvasLabel || '').trim() || '文字标注') : (toolType === 'brush' ? '画笔标注' : '框选区域'),
      computedStyles: [],
      sensitive: false,
      snippet: '',
      cropPreviewUrl: '',
      cropBlob: null,
      url: pageUrl || '',
      pageTitle: pageTitle || '',
    };

    const nextItems = [...itemsRef.current, newItem];
    itemsRef.current = nextItems;
    setItems(nextItems);
    syncItemsToStore(nextItems, { skipComposite: true });
    if (openBubble) setActiveItemId(id);

    const pk = getPermKey();
    const bgTask = (async () => {
      const base = await ensureCleanBase({ forceFresh: false });
      let cropPreviewUrl = '';
      let cropBlob = null;
      if (base && !base.failClosed && !base.tainted && base.cleanBaseBlob && normRect && normRect.w > 0 && normRect.h > 0) {
        const cropped = await cropRegionFromBaseBlob(base.cleanBaseBlob, normRect);
        if (cropped) {
          cropPreviewUrl = cropped.previewUrl;
          cropBlob = cropped.blob;
        }
      }
      const revokeOrphanCrop = () => {
        if (cropPreviewUrl && cropPreviewUrl.startsWith('blob:')) {
          try { URL.revokeObjectURL(cropPreviewUrl); } catch { /* ignore */ }
        }
      };
      if (!mountedRef.current) {
        revokeOrphanCrop();
        return;
      }
      const latest = itemsRef.current;
      if (!latest.some((it) => it.id === id)) {
        revokeOrphanCrop();
        return;
      }
      const updated = latest.map((it) => (
        it.id === id ? { ...it, cropPreviewUrl: cropPreviewUrl || it.cropPreviewUrl, cropBlob: cropBlob || it.cropBlob } : it
      ));
      itemsRef.current = updated;
      setItems(updated);
      syncItemsToStore(updated);
    })().catch(() => {});
    registerPendingCanvasRecompose(pk, bgTask);

    return newItem;
  }, [isReadonlyTunnel, viewportDrifted, checkQuotaAvailable, ensureCleanBase, getPermKey, pageUrl, pageTitle, syncItemsToStore]);

  // 更新单条标注批注文字（轻量文字更新不重绘整页大画布）
  const updateItemNote = useCallback((itemId, note) => {
    const nextItems = itemsRef.current.map((it) => (it.id === itemId ? { ...it, note } : it));
    setItems(nextItems);
    syncItemsToStore(nextItems, { skipComposite: true });
  }, [syncItemsToStore]);

  // 删除单条标注（稳定编号不重排，重合成大图）
  const removeItem = useCallback((itemId) => {
    const nextItems = itemsRef.current.filter((it) => it.id !== itemId);
    if (nextItems.length === itemsRef.current.length) return;
    if (activeItemIdRef.current === itemId) setActiveItemId(null);
    setItems(nextItems);
    syncItemsToStore(nextItems);
  }, [syncItemsToStore]);

  // 撤销最近一笔标注（Cmd/Ctrl+Z）
  const undoLastItem = useCallback(() => {
    if (itemsRef.current.length === 0) return;
    const last = itemsRef.current[itemsRef.current.length - 1];
    removeItem(last.id);
  }, [removeItem]);

  // 清空全部标注（归零编号与漂移态）
  const clearAll = useCallback(() => {
    setItems([]);
    setActiveItemId(null);
    setPendingTextAnchor(null);
    setViewportDrifted(false);
    setDriftReason('');
    setFailClosedNotice('');
    frozenBaseRef.current = null;
    hasFreehandRef.current = false;
    nextBadgeIndexRef.current = 1;
    syncItemsToStore([]);
    onClearExternalBadges?.();
  }, [syncItemsToStore, onClearExternalBadges]);

  // 标记视口滚动/导航/宽变漂移
  const markViewportDrifted = useCallback((reason = '') => {
    if (itemsRef.current.length === 0) return;
    setViewportDrifted(true);
    setDriftReason(
      reason || (hasFreehandRef.current
        ? '页面已发生滚动或视口变化，已锁定旧快照禁止追加绘制；可直接发送或清空重标'
        : '已选元素跨滚动分布，整页合成图仅覆盖当前锚定快照（各元素独立局部裁图与选择器已完整保留），可继续发送或清空重选'),
    );
  }, []);

  // 点击底部 Send 按钮（只读拦截 + 防空发拦截聚焦左侧输入框 + 纯 T 文字放行）
  const sendAnnotations = useCallback(() => {
    if (isReadonlyTunnel) {
      const msg = '当前为公网只读模式（readonly-approve），禁止标注上传与发送';
      setReadonlyNotice(msg);
      useStore.getState().setContextChipNotice({ level: 'warning', text: msg });
      return false;
    }
    const pk = getPermKey();
    const allChips = useStore.getState().draftContextChips?.[pk] || [];
    // 读取左侧输入框实时文本
    let composerText = '';
    try {
      const el = document.querySelector('[data-cgui="chat-input"] textarea, [data-cgui="composer"] textarea, textarea[data-cgui="home-input"], [data-cgui="home-input"] textarea, main textarea');
      if (el && typeof el.value === 'string') composerText = el.value;
    } catch { /* ignore */ }

    if (!canSendAnnotatedMessage({ text: composerText, chips: allChips })) {
      useStore.getState().setContextChipNotice({
        level: 'info',
        text: '请先补充批注、画布文字或左侧修改指令后再发送',
      });
      try {
        window.dispatchEvent(new CustomEvent('cgui:focus-composer', { detail: { key: pk } }));
      } catch { /* ignore */ }
      return false;
    }

    try {
      window.dispatchEvent(new CustomEvent('cgui:send-composer', { detail: { key: pk } }));
    } catch { /* ignore */ }
    return true;
  }, [isReadonlyTunnel, getPermKey]);

  // 5 级单层 Esc 退场优先级链 + Cmd/Ctrl+Z 撤销
  useEffect(() => {
    if (!toolbarOpen && !activeItemId && !pendingTextAnchor) return undefined;
    const onKeyDown = (e) => {
      if (isImeKeydown(e)) return;

      // Cmd/Ctrl+Z 撤销最近一笔标注（焦点不在输入框时生效）
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && String(e.key || '').toLowerCase() === 'z') {
        const tag = String(e.target?.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return;
        if (itemsRef.current.length > 0 && toolbarOpenRef.current) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation?.();
          undoLastItem();
        }
        return;
      }

      if (e.key !== 'Escape') return;
      const action = resolveCanvasEscAction({
        hasModalDialog: Boolean(document.querySelector('[role="dialog"][aria-modal="true"]')),
        hasPendingText: Boolean(pendingTextRef.current),
        hasActiveBubble: Boolean(activeItemIdRef.current),
        hasChipPopover: Boolean(document.querySelector('[data-cgui-chip-popover="1"]')),
        hasActiveTool: activeToolRef.current !== null,
        toolbarOpen: Boolean(toolbarOpenRef.current),
      });
      if (!action) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      if (action === 'close-text') {
        setPendingTextAnchor(null);
      } else if (action === 'close-bubble') {
        setActiveItemId(null);
      } else if (action === 'deactivate-tool') {
        setActiveTool(null);
      } else if (action === 'close-toolbar') {
        setHostSwitchNotice('');
        setToolbarOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [toolbarOpen, activeItemId, pendingTextAnchor, undoLastItem]);

  const activeItem = useMemo(
    () => (activeItemId ? items.find((it) => it.id === activeItemId) || null : null),
    [items, activeItemId],
  );

  return {
    toolbarOpen,
    openToolbar,
    closeToolbar,
    toggleToolbar,
    activeTool,
    setActiveTool,
    selectTool,
    items,
    activeItem,
    activeItemId,
    setActiveItemId,
    pendingTextAnchor,
    setPendingTextAnchor,
    viewportDrifted,
    driftReason,
    markViewportDrifted,
    failClosedNotice,
    setFailClosedNotice,
    hostSwitchNotice,
    setHostSwitchNotice,
    readonlyNotice,
    isReadonlyTunnel,
    isPixelHost,
    supportsElementSelect,
    addElementItem,
    attachSvgCropBySelector,
    addFreehandItem,
    updateItemNote,
    removeItem,
    undoLastItem,
    clearAll,
    sendAnnotations,
    onSwitchToCanvas,
  };
}
