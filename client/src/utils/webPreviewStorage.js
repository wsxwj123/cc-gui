// r331: 最近访问的合法本机回环预览 URL 的 localStorage 强校验读写（上限 8 条，仅白名单合法 URL）。
import { validatePreviewUrl } from '../../../server/utils/web-preview-guard.js';

export const STORAGE_KEY_RECENT_PREVIEW_URLS = 'cgui-web-preview-recent';
export const MAX_RECENT_PREVIEW_URLS = 8;
export const BROWSER_RECENT_URLS_CHANGED_EVENT = 'cgui:browser-recent-urls-changed';

function emitRecentUrlsChanged(list) {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(BROWSER_RECENT_URLS_CHANGED_EVENT, { detail: { urls: list } }));
    }
  } catch {}
}

export const COMMON_DEV_PORTS = Object.freeze([
  Object.freeze({ label: 'Vite (5173)', url: 'http://localhost:5173' }),
  Object.freeze({ label: 'Next / React (3000)', url: 'http://localhost:3000' }),
  Object.freeze({ label: 'Vite Preview (4173)', url: 'http://localhost:4173' }),
  Object.freeze({ label: 'Web Dev (8080)', url: 'http://localhost:8080' }),
  Object.freeze({ label: 'Python / FastAPI (8000)', url: 'http://localhost:8000' }),
]);

function defaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function getBrowserDynamicProtectedPorts() {
  const out = [];
  try {
    if (typeof window !== 'undefined' && window.location) {
      const p = window.location.port ? Number(window.location.port) : (window.location.protocol === 'https:' ? 443 : 80);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) out.push(p);
    }
  } catch {}
  return out;
}

export function sanitizeRecentPreviewUrls(rawList, dynamicProtectedPorts = getBrowserDynamicProtectedPorts()) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const clean = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const verdict = validatePreviewUrl(item, { dynamicProtectedPorts });
    if (!verdict.ok) continue;
    if (seen.has(verdict.targetUrl)) continue;
    seen.add(verdict.targetUrl);
    clean.push(verdict.targetUrl);
    if (clean.length >= MAX_RECENT_PREVIEW_URLS) break;
  }
  return clean;
}

export function readRecentPreviewUrls(storage = defaultStorage(), dynamicProtectedPorts = getBrowserDynamicProtectedPorts()) {
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY_RECENT_PREVIEW_URLS);
    if (!raw) return [];
    return sanitizeRecentPreviewUrls(JSON.parse(raw), dynamicProtectedPorts);
  } catch {
    return [];
  }
}

export function recordRecentPreviewUrl(url, storage = defaultStorage(), dynamicProtectedPorts = getBrowserDynamicProtectedPorts()) {
  const verdict = validatePreviewUrl(url, { dynamicProtectedPorts });
  if (!verdict.ok) return readRecentPreviewUrls(storage, dynamicProtectedPorts);
  const existing = readRecentPreviewUrls(storage, dynamicProtectedPorts).filter((u) => u !== verdict.targetUrl);
  const next = [verdict.targetUrl, ...existing].slice(0, MAX_RECENT_PREVIEW_URLS);
  if (storage) {
    try {
      storage.setItem(STORAGE_KEY_RECENT_PREVIEW_URLS, JSON.stringify(next));
    } catch {}
  }
  emitRecentUrlsChanged(next);
  return next;
}

export function removeRecentPreviewUrl(url, storage = defaultStorage(), dynamicProtectedPorts = getBrowserDynamicProtectedPorts()) {
  const next = readRecentPreviewUrls(storage, dynamicProtectedPorts).filter((u) => u !== url);
  if (storage) {
    try {
      if (next.length === 0) storage.removeItem(STORAGE_KEY_RECENT_PREVIEW_URLS);
      else storage.setItem(STORAGE_KEY_RECENT_PREVIEW_URLS, JSON.stringify(next));
    } catch {}
  }
  emitRecentUrlsChanged(next);
  return next;
}

export function clearRecentPreviewUrls(storage = defaultStorage()) {
  if (storage) {
    try {
      storage.removeItem(STORAGE_KEY_RECENT_PREVIEW_URLS);
    } catch {}
  }
  emitRecentUrlsChanged([]);
  return [];
}
