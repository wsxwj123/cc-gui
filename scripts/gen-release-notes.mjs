// 把仓库根的 CHANGELOG.md 切成前端能按需读的 JSON —— 应用内「更新说明」弹窗的数据源。
//
// 为什么在构建期切、而不是运行时拉 GitHub Release:
//   弹窗只需要"本次装的这一版做了什么",这份内容在打包那一刻就完全确定,没有任何理由
//   放到运行时去问网络。切进 bundle 后墙内/断网/GitHub 限流全部与这条路径无关。
//   (GitHub Release body 只喂 Tauri updater,与本弹窗无关。)
//
// 产物(全部进仓,构建不产生脏 diff —— 见下面的内容哈希跳过):
//   client/src/generated/release-notes/index.json        [{ version, date }] 新→旧,轻量
//   client/src/generated/release-notes/<version>.json    单版正文 { version, date, groups }
//   client/src/generated/release-notes/_source-hash.json { hash } 源文件哈希,用于跳过重写
//
// 用法: node scripts/gen-release-notes.mjs [CHANGELOG.md 路径] [输出目录]
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const DEFAULT_CHANGELOG = join(ROOT, 'CHANGELOG.md');
export const DEFAULT_OUT_DIR = join(ROOT, 'client', 'src', 'generated', 'release-notes');
const INDEX_FILE = 'index.json';
const HASH_FILE = '_source-hash.json';

// `## 0.2.313`、`## v0.2.313`、`## 0.2.313 (2026-08-19)`、`## 0.2.313 — 2026-08-19` 都收。
// 不匹配的二级标题(如文件开头的说明段落标题)不属于任何版本,直接丢弃,不抛错。
const VERSION_HEADING = /^##\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?)\b(.*)$/;
const DATE_IN_HEADING = /(\d{4}-\d{2}-\d{2})/;
const GROUP_HEADING = /^###\s+(.*)$/;
const BULLET = /^[-*]\s+(.*)$/;
const SUB_BULLET = /^\s+[-*]\s+(.*)$/;

const STRICT_SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const LOOSE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const DIGITS_ONLY_RE = /^\d+$/;

function parseSemver(v) {
  const s = String(v ?? '').trim();
  const m = s.match(STRICT_SEMVER_RE) || s.match(LOOSE_SEMVER_RE);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : null,
  };
}

function compareAsciiDesc(a, b) {
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

// 语义化版本降序比较（更新返回 < 0，更旧返回 > 0，相等或仅 +build 元数据不同返回 0）。
export function compareVersions(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  const pa = parseSemver(sa);
  const pb = parseSemver(sb);
  if (!pa || !pb) {
    return compareAsciiDesc(sa, sb);
  }
  if (pa.major !== pb.major) return pb.major - pa.major;
  if (pa.minor !== pb.minor) return pb.minor - pa.minor;
  if (pa.patch !== pb.patch) return pb.patch - pa.patch;
  // 同主次修订号：正式版优先（排在前面）于预发布版
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease) return -1;
  if (!pb.prerelease) return 1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return 1;  // 标识符更短的预发布版更旧
    if (ib === undefined) return -1;
    if (ia === ib) continue;
    const aNum = DIGITS_ONLY_RE.test(ia);
    const bNum = DIGITS_ONLY_RE.test(ib);
    if (aNum && bNum) {
      const diff = Number(ib) - Number(ia);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      // SemVer 2.0.0 §11：数字标识符优先级低于字母标识符
      return aNum ? 1 : -1;
    } else {
      return compareAsciiDesc(ia, ib);
    }
  }
  return 0;
}

// CHANGELOG 文本 → [{ version, date, groups:[{ title, items:[string] }] }],新→旧。
// 容错口径(任何一条都不许抛):空文件/无版本标题 → []; 缺 `###` 分组 → 落进 title:''
// 的匿名组; 版本号格式异常的二级标题 → 整段忽略; 同版本重复出现 → 保留首次。
export function parseChangelog(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const entries = [];
  let cur = null;
  let group = null;
  const openGroup = (title) => {
    group = { title, items: [] };
    cur.groups.push(group);
  };
  for (const line of lines) {
    const vh = line.match(VERSION_HEADING);
    if (vh) {
      cur = { version: vh[1], date: (vh[2].match(DATE_IN_HEADING) || [])[1] || null, groups: [] };
      group = null;
      entries.push(cur);
      continue;
    }
    if (/^##\s/.test(line)) { cur = null; group = null; continue; } // 非版本的二级标题 → 离开当前版本
    if (!cur) continue;
    const gh = line.match(GROUP_HEADING);
    if (gh) { openGroup(gh[1].trim()); continue; }
    const b = line.match(BULLET);
    if (b) {
      const item = b[1].trim();
      if (!item) continue;
      if (!group) openGroup(''); // 缺分组标题:条目照收,渲染时不显组名
      group.items.push(item);
      continue;
    }
    const sb = line.match(SUB_BULLET);
    if (sb && group && group.items.length > 0) {
      const sub = sb[1].trim();
      if (sub) group.items[group.items.length - 1] += `\n  - ${sub}`;
    }
  }
  const seen = new Set();
  return entries
    .filter((e) => { if (seen.has(e.version)) return false; seen.add(e.version); return true; })
    .map((e) => ({ ...e, groups: e.groups.filter((g) => g.items.length) }))
    .sort((a, b) => compareVersions(a.version, b.version));
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

// 切片并落盘。返回 { skipped, versions, written }。
// 内容哈希跳过:源文件没变就一个字节都不重写 —— 否则每次 build 都会让产物 mtime/内容
// 抖动出脏 diff(产物是进仓的)。force:true 可绕过(测试用)。
export function generate({ changelogPath = DEFAULT_CHANGELOG, outDir = DEFAULT_OUT_DIR, force = false } = {}) {
  let text = '';
  try { text = readFileSync(changelogPath, 'utf8'); } catch { text = ''; } // 缺文件 = 空 index,不炸构建
  const normalizedText = text.replace(/\r\n?/g, '\n');
  const hash = sha256(normalizedText);
  const hashPath = join(outDir, HASH_FILE);
  const indexPath = join(outDir, INDEX_FILE);
  if (!force && existsSync(hashPath) && existsSync(indexPath)) {
    try {
      if (JSON.parse(readFileSync(hashPath, 'utf8')).hash === hash) {
        return { skipped: true, versions: JSON.parse(readFileSync(indexPath, 'utf8')).map((v) => v.version), written: [] };
      }
    } catch { /* 哈希文件坏了 → 照常重写 */ }
  }
  const entries = parseChangelog(text);
  mkdirSync(outDir, { recursive: true });
  const written = [];
  const keep = new Set([INDEX_FILE, HASH_FILE]);
  for (const e of entries) {
    const name = `${e.version}.json`;
    keep.add(name);
    writeFileSync(join(outDir, name), `${JSON.stringify(e, null, 2)}\n`);
    written.push(name);
  }
  // 清掉 CHANGELOG 里已不存在的版本(否则被删版本的 chunk 永远留在 bundle 里)。
  for (const f of readdirSync(outDir)) {
    if (f.endsWith('.json') && !keep.has(f)) rmSync(join(outDir, f));
  }
  writeFileSync(indexPath, `${JSON.stringify(entries.map((e) => ({ version: e.version, date: e.date })), null, 2)}\n`);
  writeFileSync(hashPath, `${JSON.stringify({ hash }, null, 2)}\n`);
  written.push(INDEX_FILE, HASH_FILE);
  return { skipped: false, versions: entries.map((e) => e.version), written };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const r = generate({
    changelogPath: process.argv[2] || DEFAULT_CHANGELOG,
    outDir: process.argv[3] || DEFAULT_OUT_DIR,
  });
  console.log(r.skipped
    ? `release-notes: 源未变,跳过(${r.versions.length} 版)`
    : `release-notes: 生成 ${r.versions.length} 版 → ${r.versions.slice(0, 3).join(', ')}${r.versions.length > 3 ? ' …' : ''}`);
}
