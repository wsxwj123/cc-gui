import path from 'node:path';

const IMMUTABLE_DIR_RE = /(?:^|[/\\])(?:assets|fonts)[/\\]/i;
const ICONS_DIR_RE = /(?:^|[/\\])icons[/\\]/i;

export function applyStaticAssetCacheHeaders(res, filePath, { rootDir = null } = {}) {
  const normalized = String(filePath || '');
  if (!normalized) return;

  if (/(?:^|[/\\])index\.html$/i.test(normalized)) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    return;
  }

  if (rootDir) {
    const rel = path.relative(rootDir, normalized);
    const firstSegment = rel.split(/[/\\]/)[0]?.toLowerCase() || '';
    if (firstSegment === 'assets' || firstSegment === 'fonts') {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return;
    }
    if (firstSegment === 'icons') {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return;
    }
    return;
  }

  if (IMMUTABLE_DIR_RE.test(normalized)) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return;
  }
  if (ICONS_DIR_RE.test(normalized)) {
    res.setHeader('Cache-Control', 'public, max-age=86400');
  }
}
