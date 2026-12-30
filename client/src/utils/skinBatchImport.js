// r359 P1-SKIN-BATCH-01: 皮肤批量导入纯函数（多选归档 / 单或多皮肤父目录分组 / 拖拽分拣 / 结果汇总）。
// 客户端前置校验口径与 server/routes/skins-packs.js 的 DIR_LIMITS 与 server/utils/skin-validate.js 保持一致；
// 服务端仍独立执行硬校验。

export const DIR_MAX_FILES = 40;
export const DIR_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const DIR_MAX_TOTAL_BYTES = 30 * 1024 * 1024;
export const DIR_MAX_DEPTH = 3;
export const DIR_MAX_PATH_LEN = 128;
// 与 server/utils/skin-validate.js 的 WIN_JUNK_RE 同表: 改一处必须同步另一处。
export const WIN_JUNK_RE = /^(thumbs\.db|desktop\.ini|ehthumbs\.db)$/i;
export const SKIN_ARCHIVE_RE = /\.(?:zip|cguiskin)$/i;

/** 跨平台路径归一化：统一正斜杠并去除前导 ./ 与 /。 */
export function normalizeRelPath(raw) {
  return String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
}

/** 过滤隐藏点文件（.DS_Store/.git 等）、macOS 元目录与 Windows 资源管理器副产物。 */
export function isJunkRelPath(relPath) {
  const clean = normalizeRelPath(relPath);
  if (!clean) return true;
  return clean.split('/').some((seg) => !seg || seg.startsWith('.') || seg === '__MACOSX' || WIN_JUNK_RE.test(seg));
}

/** 判断文件名是否为支持的皮肤压缩包（.zip / .cguiskin）。 */
export function isSkinArchiveName(name) {
  const base = String(name || '').split(/[/\\]/).pop() || '';
  return SKIN_ARCHIVE_RE.test(base);
}

/**
 * 拖拽投放文件分拣：分离可导入的 .zip/.cguiskin 文件与被忽略的非目标文件。
 */
export function partitionDroppedSkinFiles(fileList) {
  const list = Array.from(fileList || []).filter(Boolean);
  const archives = [];
  const ignored = [];
  for (const f of list) {
    if (isSkinArchiveName(f.name)) archives.push(f);
    else ignored.push(f);
  }
  return { archives, ignored };
}

/**
 * 智能规划文件夹导入任务：
 * 1. 顶层直含 skin.json -> 单个 dir 任务（保持原单目录导入行为）；
 * 2. 顶层无 skin.json：
 *    - 识别含 skin.json 的直接子目录（支持 sub/skin.json 或 sub/<wrap>/skin.json）；
 *    - 识别未归属皮肤子目录的 .zip / .cguiskin 归档文件；
 *    - 仅 1 个含 skin.json 的子目录且无其他归档包 -> 保持单目录导入（剥掉外层包装目录名或原样）；
 *    - 多个含 skin.json 子目录，或含多个/混合归档包 -> 拆分为多份独立皮肤任务逐个串行导入；
 * 3. 均无皮肤包 -> 返回明确错误提示。
 */
export function planDirectoryImport(fileList) {
  const picked = Array.from(fileList || []).filter(Boolean);
  if (!picked.length) return { tasks: [], error: null };

  let topDir = '';
  const entries = [];
  for (const f of picked) {
    const rawRel = normalizeRelPath(f.webkitRelativePath || f.name);
    const segs = rawRel.split('/').filter(Boolean);
    if (!segs.length) continue;
    if (!topDir && segs.length > 1) topDir = segs[0];
    const relPath = segs.length > 1 ? segs.slice(1).join('/') : segs[0];
    if (!relPath || isJunkRelPath(relPath)) continue;
    entries.push({ f, path: relPath });
  }

  if (!entries.length) {
    return { tasks: [], error: '所选文件夹为空或仅包含系统隐藏文件，没有可导入的皮肤包。' };
  }

  // 情形 A：顶层直含 skin.json -> 单个皮肤目录
  if (entries.some((e) => e.path === 'skin.json')) {
    return {
      tasks: [{ kind: 'dir', label: topDir || '所选文件夹', name: topDir, entries }],
      error: null,
    };
  }

  // 按直接子目录分桶，识别所有含 skin.json 的直接子目录（允许 sub/skin.json 或 sub/<wrap>/skin.json）
  const byFirstSeg = new Map();
  const topLevelFiles = [];
  for (const e of entries) {
    const slashIdx = e.path.indexOf('/');
    if (slashIdx < 0) {
      topLevelFiles.push(e);
    } else {
      const sub = e.path.slice(0, slashIdx);
      const rest = e.path.slice(slashIdx + 1);
      let bucket = byFirstSeg.get(sub);
      if (!bucket) {
        bucket = [];
        byFirstSeg.set(sub, bucket);
      }
      bucket.push({ f: e.f, path: rest });
    }
  }

  const skinSubNames = [];
  const otherSubEntries = [];
  for (const [sub, subEntries] of byFirstSeg) {
    const hasSkinJson = subEntries.some((e) => e.path === 'skin.json' || /^[^/]+\/skin\.json$/.test(e.path));
    if (hasSkinJson) skinSubNames.push(sub);
    else {
      for (const se of subEntries) otherSubEntries.push({ f: se.f, path: `${sub}/${se.path}` });
    }
  }

  // 非皮肤子目录归档扫描仅限顶层或 1 层子目录（段数 <= 2），避免无限深扫无关深层目录里的 zip 文件
  const archiveEntries = [
    ...topLevelFiles.filter((e) => isSkinArchiveName(e.path)),
    ...otherSubEntries.filter((e) => isSkinArchiveName(e.path) && e.path.split('/').length <= 2),
  ];

  // 情形 B1：单层外壳包裹的单个皮肤目录（仅有 1 个含 skin.json 子目录且无其他归档包）
  if (skinSubNames.length === 1 && archiveEntries.length === 0) {
    const onlySub = skinSubNames[0];
    return {
      tasks: [{ kind: 'dir', label: onlySub, name: onlySub, entries: byFirstSeg.get(onlySub) }],
      error: null,
    };
  }

  // 情形 B2：多皮肤父目录（多个皮肤子目录，或含 .zip/.cguiskin 归档文件）
  skinSubNames.sort((a, b) => a.localeCompare(b, 'zh'));
  archiveEntries.sort((a, b) => a.path.localeCompare(b.path, 'zh'));

  const tasks = [];
  for (const sub of skinSubNames) {
    tasks.push({
      kind: 'dir',
      label: sub,
      name: sub,
      entries: byFirstSeg.get(sub),
    });
  }
  for (const ae of archiveEntries) {
    tasks.push({
      kind: 'archive',
      label: ae.path,
      file: ae.f,
    });
  }

  if (!tasks.length) {
    return {
      tasks: [],
      error: '所选文件夹内没有 skin.json 或 .zip / .cguiskin 皮肤包，不是可导入的皮肤目录。',
    };
  }
  return { tasks, error: null };
}

/**
 * 检查字节前缀是否为有效 ZIP 本地文件头魔数（PK\x03\x04，与服务端 installSkinPackage 一致）。
 */
export function isZipMagicHeader(bytes) {
  if (!bytes || bytes.length < 4) return false;
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/**
 * 读取 Blob/File 前 4 字节做客户端快速前置校验（大小 <=30MB 且符合 ZIP 魔数）。
 * 快速挡下非 ZIP/损坏文件以节省上传带宽并避免无谓 400 请求；服务端仍独立硬校验。
 * 返回 null 表示通过，否则返回可读失败原因。
 */
export async function validateArchiveFile(file) {
  if (!file) return '导入文件无效';
  const size = Number(file.size) || 0;
  if (size > DIR_MAX_TOTAL_BYTES) return '皮肤包超过 30MB 上限';
  if (size < 4) return '导入文件不是有效的 zip 或 .cguiskin 压缩包';
  try {
    const headBlob = typeof file.slice === 'function' ? file.slice(0, 4) : null;
    if (!headBlob) return null;
    let buf;
    if (typeof headBlob.arrayBuffer === 'function') {
      buf = new Uint8Array(await headBlob.arrayBuffer());
    } else if (typeof FileReader !== 'undefined') {
      buf = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(new Uint8Array(fr.result));
        fr.onerror = () => reject(fr.error || new Error('文件读取失败'));
        fr.readAsArrayBuffer(headBlob);
      });
    } else {
      return null;
    }
    if (!isZipMagicHeader(buf)) return '导入文件不是有效的 zip 或 .cguiskin 压缩包';
  } catch {
    return '文件读取失败';
  }
  return null;
}

/**
 * 单份目录皮肤任务前置限额校验（40 文件 / 单文件 20MB / 总量 30MB / 路径深度 <=3 / 路径长 <=128 / 含 skin.json）。
 * 返回 null 表示通过，否则返回可读失败原因。
 */
export function validateDirTask(task) {
  const entries = Array.isArray(task?.entries) ? task.entries : [];
  const hasManifest = entries.some((e) => e.path === 'skin.json' || /^[^/]+\/skin\.json$/.test(e.path));
  if (!hasManifest) return '未找到 skin.json，不是可导入的皮肤包';
  if (entries.length > DIR_MAX_FILES) return `含 ${entries.length} 个文件，超过 ${DIR_MAX_FILES} 个上限`;
  let total = 0;
  for (const e of entries) {
    const p = String(e.path || '');
    if (p.length > DIR_MAX_PATH_LEN) return `文件路径 ${p} 超过 ${DIR_MAX_PATH_LEN} 字符上限`;
    if (p.split('/').length > DIR_MAX_DEPTH) return `文件路径 ${p} 目录深度超过 ${DIR_MAX_DEPTH} 层上限`;
    const size = Number(e.f?.size) || 0;
    if (size > DIR_MAX_FILE_BYTES) return `文件 ${p} 超过单文件 20MB 上限`;
    total += size;
  }
  if (total > DIR_MAX_TOTAL_BYTES) return '文件夹总体积超过 30MB 上限';
  return null;
}

/**
 * 汇总单次或批量导入结果：
 * - 单包场景保持简洁单条反馈；
 * - 批量场景明确列出成功数、失败数及每项失败文件名与原因；
 * - 若拖拽时忽略了非目标文件，附加忽略说明。
 */
export function summarizeBatchResults(results = [], { ignoredNames = [] } = {}) {
  const list = Array.isArray(results) ? results : [];
  const succeeded = list.filter((r) => r && r.ok);
  const failed = list.filter((r) => r && !r.ok);
  const ignoredSuffix = ignoredNames.length > 0
    ? `；已忽略 ${ignoredNames.length} 个非皮肤包文件（${ignoredNames.slice(0, 3).join('、')}${ignoredNames.length > 3 ? ' 等' : ''}）`
    : '';

  if (list.length === 1) {
    const item = list[0];
    if (item.ok) {
      const warn = item.warningsText ? `。提示：${item.warningsText}` : '';
      return {
        ok: true,
        tone: ignoredNames.length ? 'partial' : 'ok',
        text: `已导入「${item.name || item.label}」${warn}${ignoredSuffix}`,
        succeeded,
        failed,
      };
    }
    return {
      ok: false,
      tone: 'error',
      text: `${item.error || '导入失败'}${ignoredSuffix}`,
      succeeded,
      failed,
    };
  }

  const failDetails = failed.map((f) => `${f.label}（${f.error || '导入失败'}）`).join('；');
  if (failed.length === 0) {
    const names = succeeded.map((s) => `「${s.name || s.label}」`).slice(0, 5).join('、');
    const more = succeeded.length > 5 ? ` 等 ${succeeded.length} 套` : '';
    return {
      ok: true,
      tone: ignoredNames.length ? 'partial' : 'ok',
      text: `批量导入完成：成功 ${succeeded.length} 个（${names}${more}）${ignoredSuffix}`,
      succeeded,
      failed,
    };
  }
  if (succeeded.length === 0) {
    return {
      ok: false,
      tone: 'error',
      text: `批量导入失败：成功 0 个，失败 ${failed.length} 个。失败明细：${failDetails}${ignoredSuffix}`,
      succeeded,
      failed,
    };
  }
  return {
    ok: true,
    tone: 'partial',
    text: `批量导入完成：成功 ${succeeded.length} 个，失败 ${failed.length} 个。失败明细：${failDetails}${ignoredSuffix}`,
    succeeded,
    failed,
  };
}
