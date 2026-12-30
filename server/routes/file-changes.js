import { Router } from 'express';
import { parseJsonl } from '../utils/jsonl-parser.js';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { join, dirname, relative, sep, basename, posix as posixPath } from 'path';
import { homedir } from 'os';
import { constants as fsConstants } from 'fs';
import { stat, lstat, open, unlink } from 'fs/promises';
import { checkWorkspacePath, isWindowsNetworkPath } from '../utils/safe-path.js';
import { isCuaRuntimePath } from '../computer-use/cu-common.js';
import { isManagedBrowserProtectedPath } from '../utils/managed-browser-guard.js';
import { isLocalReq } from '../services/auth.js';
import {
  isRemoteSensitiveHomePath,
  rejectTunnelRestrictedReadQuery,
  sendSensitiveLocalOnly,
} from '../services/local-only-gate.js';
import { gitIn } from '../services/launch-gate.js';
import { workspaceTrustGate } from '../services/workspace-trust.js';
import { listSubagentTranscripts } from '../services/subagent-usage.js';
import { readFileHistory, BACKUP_NAME_RE } from '../services/file-history-restore.js';
import { cwdFromHead } from '../services/session-reader.js';
import { lineDiff, unifiedDiff, diffStats } from '../utils/line-diff.js';

const execFileP = promisify(execFile);

const router = Router();
// 动态求值 homedir()，避免顶层静态固化导致运行时切换 HOME / 测试隔离失配。
const projectsDir = () => join(homedir(), '.claude', 'projects');
const claudeConfigDir = () => join(homedir(), '.claude');

export const MAX_BACKUP_READ_BYTES = 2 * 1024 * 1024;
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
// 内部元数据映射：保存每个 Write 条目的完整新内容与旧内容解析状态，避免向返回对象注入额外字段破坏契约。
const writeMetaByChange = new WeakMap();

const WIN_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const WIN_DRIVE_ROOT_RE = /^[a-zA-Z]:\/$/;

function isWindowsPathShape(p) {
  return typeof p === 'string' && (WIN_DRIVE_RE.test(p) || p.includes('\\'));
}

function normalizePosixSlashes(p) {
  const replaced = String(p).replace(/\\/g, '/');
  let norm = posixPath.normalize(replaced);
  if (norm.length > 1 && !WIN_DRIVE_ROOT_RE.test(norm)) {
    norm = norm.replace(/\/+$/, '');
  }
  return norm;
}

// macOS 上 /tmp -> /private/tmp 与 /var -> /private/var 为系统软链别名，
// 仅做轻量字面规范化（零 I/O），使带/不带 /private 的路径可互相匹配。
function normalizeDarwinAlias(normPath, platform) {
  if (platform !== 'darwin' || typeof normPath !== 'string') return normPath;
  if (normPath === '/private/tmp' || normPath.startsWith('/private/tmp/')) {
    return normPath.slice('/private'.length);
  }
  if (normPath === '/private/var' || normPath.startsWith('/private/var/')) {
    return normPath.slice('/private'.length);
  }
  return normPath;
}

// 跨平台路径归一化键：反斜杠统一为 '/'，macOS/Windows 或 Windows 路径形态按大小写无关折叠。
function normalizeFileKey(filePath, { platform = process.platform, foldCase = null } = {}) {
  if (typeof filePath !== 'string' || !filePath) return '';
  const norm = normalizePosixSlashes(filePath);
  const shouldFold = typeof foldCase === 'boolean'
    ? foldCase
    : (platform === 'darwin' || platform === 'win32' || isWindowsPathShape(filePath));
  const cased = shouldFold ? norm.toLowerCase() : norm;
  return normalizeDarwinAlias(cased, platform);
}

function normalizeRelPath(relPath, foldCase) {
  if (typeof relPath !== 'string' || !relPath) return '';
  let norm = normalizePosixSlashes(relPath);
  while (norm.startsWith('./')) norm = norm.slice(2);
  return foldCase ? norm.toLowerCase() : norm;
}

function isAbsoluteAnyPlatform(p) {
  return typeof p === 'string' && (p.startsWith('/') || WIN_DRIVE_RE.test(p));
}

function baseNameAnyPlatform(p) {
  if (typeof p !== 'string' || !p) return '';
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

// 基于会话启动目录 headCwd 统一展开相对路径后再求归一化键，使相对 input.file_path 与绝对 tur.filePath 同口径匹配。
function normalizeSessionFileKey(filePath, headCwd, platform) {
  if (typeof filePath !== 'string' || !filePath) return '';
  const validHeadCwd = typeof headCwd === 'string' && headCwd && !isWindowsNetworkPath(headCwd, platform)
    ? headCwd
    : '';
  const foldCase = platform === 'darwin'
    || platform === 'win32'
    || isWindowsPathShape(filePath)
    || isWindowsPathShape(validHeadCwd);

  if (!isAbsoluteAnyPlatform(filePath) && validHeadCwd && !isWindowsNetworkPath(filePath, platform)) {
    const normCwd = normalizeFileKey(validHeadCwd, { platform, foldCase });
    if (normCwd) {
      return normalizeFileKey(`${normCwd}/${filePath}`, { platform, foldCase });
    }
  }
  return normalizeFileKey(filePath, { platform, foldCase });
}

// projectHash / sessionId arrive from the request and get concatenated into an
// fs path under PROJECTS_DIR. A crafted `../../` would escape it. Real values
// have no slashes / dots-dots / colons / single-dot. (Mirrors safeId in sessions.js.)
function safeId(s) {
  if (typeof s !== 'string' || !s) return false;
  if (s === '.' || s.includes('/') || s.includes('\\') || s.includes('..') || s.includes('\0') || s.includes(':')) return false;
  return true;
}

/**
 * Extract file changes from a session's tool calls.
 * Looks for Edit, Write, and Bash commands that modify files.
 */
// 行级 diff / unifiedDiff / diffStats 已抽离至 ../utils/line-diff.js 共用。
export { lineDiff, unifiedDiff, diffStats };

// 取一条 user 记录里真正的"用户输入文本"。CLI 会把工具结果也写成 type:'user' 记录
// (content 里是 tool_result),那不是新回合的开始,返回空串以便跳过。
function userInputText(record) {
  const c = record.message?.content;
  if (typeof c === 'string') return c.trim();
  if (Array.isArray(c)) {
    return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text).join('\n').trim();
  }
  return '';
}

// r228(接口 3.2.4):一行 file-history-snapshot 登记的提问编号。取法与 services/file-history-restore.js 的 readFileHistory
// 一致(snapshot.messageId 优先,没有取行上的 messageId):单文件恢复拿这个编号去查那一轮的登记,两边取法不同就对不上。
function snapshotMessageIdOf(record) {
  const id = record.snapshot?.messageId || record.messageId;
  return typeof id === 'string' && id ? id : null;
}

// 判断 toolUseResult 是否携带明显 Edit/MultiEdit 特征，避免被误绑定到 Write。
function isNonWriteToolUseResult(tur) {
  if (!tur || typeof tur !== 'object' || Array.isArray(tur)) return false;
  if (tur.type === 'create' || tur.type === 'update') return false;
  return Boolean(
    tur.structuredPatch !== undefined
    || tur.oldString !== undefined
    || tur.edits !== undefined
  );
}

// 判断 toolUseResult 是否具备 Write 结果特征（create/update 或字符串 originalFile）。
function hasWriteResultShape(tur) {
  if (!tur || typeof tur !== 'object' || Array.isArray(tur)) return false;
  return tur.type === 'create' || tur.type === 'update' || typeof tur.originalFile === 'string';
}

// 预扫 assistant 中的 tool_use 与 user 中的 toolUseResult：
// 支持单条 user 记录内多个 tool_result 块按显式 tool_use_id / filePath / Write 唯一性精准配对，
// 并严格拦截 Edit/MultiEdit 与其他非 Write 工具及不同文件路径结果的跨工具/跨文件误绑定。
function indexWriteToolResults(records, platform, headCwd) {
  const toolUseById = new Map();
  for (const record of records) {
    if (record?.type !== 'assistant') continue;
    const content = record.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type !== 'tool_use' || typeof block.id !== 'string' || !block.id) continue;
      const fp = typeof block.input?.file_path === 'string'
        ? block.input.file_path
        : (typeof block.input?.notebook_path === 'string' ? block.input.notebook_path : '');
      toolUseById.set(block.id, {
        name: block.name,
        filePath: fp,
        fileKey: fp ? normalizeSessionFileKey(fp, headCwd, platform) : '',
      });
    }
  }

  const writeIsNew = new Map();
  const writeOriginalFile = new Map();
  const failedToolUseIds = new Set();

  const applyTur = (tid, tur) => {
    if (typeof tid !== 'string' || !tid || !tur || typeof tur !== 'object' || Array.isArray(tur)) return;
    if (isNonWriteToolUseResult(tur) || !hasWriteResultShape(tur)) return;
    if (toolUseById.has(tid) && toolUseById.get(tid).name !== 'Write') return;
    if (tur.type === 'create' || tur.type === 'update') {
      writeIsNew.set(tid, tur.type === 'create');
    }
    if (tur.type !== 'create' && typeof tur.originalFile === 'string') {
      writeOriginalFile.set(tid, tur.originalFile);
    }
  };

  const resolveTargetId = (tur, resultBlocks, usedIds, { arrayItem = false, idxBlock = null } = {}) => {
    const explicitId = typeof tur.tool_use_id === 'string' && tur.tool_use_id
      ? tur.tool_use_id
      : (typeof tur.toolUseId === 'string' && tur.toolUseId ? tur.toolUseId : null);
    if (explicitId) {
      if (
        isNonWriteToolUseResult(tur)
        || !hasWriteResultShape(tur)
        || (toolUseById.has(explicitId) && toolUseById.get(explicitId).name !== 'Write')
      ) {
        usedIds.add(explicitId);
        return null;
      }
      return explicitId;
    }

    const available = resultBlocks.filter((b) => !usedIds.has(b.tool_use_id));
    if (!available.length) return null;

    const hasFilePath = typeof tur.filePath === 'string' && tur.filePath.length > 0;
    const targetKey = hasFilePath ? normalizeSessionFileKey(tur.filePath, headCwd, platform) : '';

    // 明显属于 Edit/MultiEdit 或不具备 Write 结果特征的项，绝不绑定或占用 Write 槽位；
    // 数组场景下消费对应的非 Write 块防位置错位。
    if (isNonWriteToolUseResult(tur) || !hasWriteResultShape(tur)) {
      if (arrayItem) {
        let nonWriteMatch = null;
        if (hasFilePath) {
          nonWriteMatch = available.find((b) => {
            const meta = toolUseById.get(b.tool_use_id);
            return meta && meta.name !== 'Write' && meta.fileKey === targetKey;
          }) || null;
        }
        if (!nonWriteMatch && idxBlock && !usedIds.has(idxBlock.tool_use_id)) {
          const idxMeta = toolUseById.get(idxBlock.tool_use_id);
          if (idxMeta && idxMeta.name !== 'Write') nonWriteMatch = idxBlock;
        }
        if (!nonWriteMatch) {
          const nonWriteBlocks = available.filter((b) => {
            const meta = toolUseById.get(b.tool_use_id);
            return meta && meta.name !== 'Write';
          });
          if (nonWriteBlocks.length === 1) nonWriteMatch = nonWriteBlocks[0];
        }
        if (nonWriteMatch) usedIds.add(nonWriteMatch.tool_use_id);
      }
      return null;
    }

    if (hasFilePath) {
      const writeByPath = available.find((b) => {
        const meta = toolUseById.get(b.tool_use_id);
        return meta?.name === 'Write' && meta.fileKey === targetKey;
      });
      if (writeByPath) return writeByPath.tool_use_id;

      const nonWriteByPath = available.find((b) => {
        const meta = toolUseById.get(b.tool_use_id);
        return meta && meta.name !== 'Write' && meta.fileKey === targetKey;
      });
      if (nonWriteByPath) {
        usedIds.add(nonWriteByPath.tool_use_id);
        return null;
      }

      // 已知路径未命中任何 Write 时，若唯一剩余 Write 已有不同路径，严禁跨路径回落。
      const writeBlocks = available.filter((b) => toolUseById.get(b.tool_use_id)?.name === 'Write');
      if (writeBlocks.length === 1) {
        const meta = toolUseById.get(writeBlocks[0].tool_use_id);
        if (meta?.fileKey && meta.fileKey !== targetKey) return null;
        if (!meta?.fileKey) return writeBlocks[0].tool_use_id;
      }
      // 无对应 assistant 记录的单块合成数据保留向后兼容
      if (available.length === 1 && resultBlocks.length === 1 && !toolUseById.has(available[0].tool_use_id)) {
        return available[0].tool_use_id;
      }
      return null;
    }

    // 数组无显式 ID 且无 filePath 时，先核对同索引槽位：非 Write 槽位必须原地消费，严禁越位抢占其他 Write。
    if (arrayItem && idxBlock && !usedIds.has(idxBlock.tool_use_id)) {
      const idxMeta = toolUseById.get(idxBlock.tool_use_id);
      if (idxMeta && idxMeta.name !== 'Write') {
        usedIds.add(idxBlock.tool_use_id);
        return null;
      }
      return idxBlock.tool_use_id;
    }

    const writeBlocks = available.filter((b) => toolUseById.get(b.tool_use_id)?.name === 'Write');
    // 多块场景下无显式 ID 且无 filePath 时，仅允许带明确 create/update 的对象进入唯一 Write 兜底，拒绝无 type 盲绑。
    if (resultBlocks.length > 1) {
      if ((tur.type === 'create' || tur.type === 'update') && writeBlocks.length === 1) {
        return writeBlocks[0].tool_use_id;
      }
      return null;
    }

    if (writeBlocks.length === 1) return writeBlocks[0].tool_use_id;
    if (available.length === 1) {
      const meta = toolUseById.get(available[0].tool_use_id);
      if (!meta || meta.name === 'Write') return available[0].tool_use_id;
    }
    return null;
  };

  for (const record of records) {
    if (record?.type !== 'user') continue;
    const c = record.message?.content;
    const resultBlocks = Array.isArray(c)
      ? c.filter((b) => b?.type === 'tool_result' && typeof b.tool_use_id === 'string' && b.tool_use_id)
      : [];

    const blockMatchedIds = new Set();
    for (const b of resultBlocks) {
      if (b.is_error === true) failedToolUseIds.add(b.tool_use_id);
      if (b.toolUseResult && typeof b.toolUseResult === 'object') {
        blockMatchedIds.add(b.tool_use_id);
        applyTur(b.tool_use_id, b.toolUseResult);
      }
    }

    const tur = record.toolUseResult;
    if (!tur || typeof tur !== 'object') continue;
    if (Array.isArray(tur)) {
      const usedIds = new Set(blockMatchedIds);
      tur.forEach((item, idx) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return;
        const idxBlock = tur.length === resultBlocks.length ? resultBlocks[idx] : null;
        const tid = resolveTargetId(item, resultBlocks, usedIds, { arrayItem: true, idxBlock });
        if (tid) {
          usedIds.add(tid);
          applyTur(tid, item);
        }
      });
    } else {
      const tid = resolveTargetId(tur, resultBlocks, new Set(blockMatchedIds));
      if (tid) applyTur(tid, tur);
    }
  }

  return { writeIsNew, writeOriginalFile, failedToolUseIds };
}

// 在已缓存的同会话 Write 文本上按字面同步 Edit 替换（免疫 String.replace 的 $&/$$ 展开）。
function applyCachedEdit(currentText, oldStr, newStr, replaceAll = false) {
  if (typeof currentText !== 'string' || typeof oldStr !== 'string' || typeof newStr !== 'string') {
    return null;
  }
  if (!oldStr.length) {
    return currentText === '' ? newStr : null;
  }
  if (replaceAll) {
    if (!currentText.includes(oldStr)) return null;
    return currentText.split(oldStr).join(newStr);
  }
  const idx = currentText.indexOf(oldStr);
  if (idx === -1) return null;
  return `${currentText.slice(0, idx)}${newStr}${currentText.slice(idx + oldStr.length)}`;
}

export function extractFileChanges(records, options = {}) {
  const platform = options?.platform || process.platform;
  const list = Array.isArray(records) ? records : [];
  const changes = [];
  const seen = new Set();
  // 回合追踪:每条"真用户输入"开启一个新回合,后续文件变更都归到这个回合 —— 让前端
  // 能按"第几轮对话 + 你那条消息"分组,区分同一文件在不同回合里的多次修改。
  let turnIndex = 0;
  let turnPrompt = '';
  let turnTs = null;
  // r228(接口 3.2.4):改动所属那一轮 = 该助手记录之前最近一行 file-history-snapshot 的编号(命令行在提问交给模型前写这一行;
  // 回合中途并入的消息不单独建行,改动归到之前最近那一行)。最近一行取不到编号就是 null,不退回更早的一行:
  // 退回去会把改动算到更早一轮,单文件恢复就会写回错的版本。
  let snapshotMessageId = null;

  const headCwd = cwdFromHead(list);
  // 预扫 Write 的执行结果:isNewFile (create/update)、originalFile 与失败状态。
  const { writeIsNew, writeOriginalFile, failedToolUseIds } = indexWriteToolResults(list, platform, headCwd);
  // 第二优先：同会话按顺序追踪每个文件最近一次写入/编辑后的文本（跨平台路径键）。
  const lastWrittenContentByFile = new Map();
  // 记录每个快照轮次内已被 Write/Edit/MultiEdit 同步更新过的文件键，
  // 防止同轮后续无 originalFile 的 Write 被轮初过时原生备份覆写。
  const writtenFilesBySnapshot = new Map();
  const markFileUpdatedInTurn = (fileKey, turnBucketKey) => {
    if (!fileKey) return;
    let bucket = writtenFilesBySnapshot.get(turnBucketKey);
    if (!bucket) {
      bucket = new Set();
      writtenFilesBySnapshot.set(turnBucketKey, bucket);
    }
    bucket.add(fileKey);
  };

  for (const record of list) {
    if (record.type === 'file-history-snapshot') {
      snapshotMessageId = snapshotMessageIdOf(record);
      continue;
    }
    if (record.type === 'user') {
      const text = userInputText(record);
      // CLI 元记录不是新回合:isMeta(caveat 等)、slash 回显(<command-name>)、
      // 本地命令输出(<local-command-*)、compact 续传摘要 —— 当回合会让变更归到
      // "回合 N:<local-command-stdout>Compacted" 这类假 prompt 下。
      const isMetaRecord = record.isMeta === true
        || /^(<command-name>|<local-command-|<system-reminder)/.test(text)
        || text.startsWith('This session is being continued from a previous conversation');
      if (text && !isMetaRecord) { turnIndex += 1; turnPrompt = text.slice(0, 120); turnTs = record.timestamp; }
      continue;
    }
    if (record.type !== 'assistant') continue;
    const content = record.message?.content;
    if (!Array.isArray(content)) continue;

    const turnMeta = { turnIndex, turnPrompt, turnTs };
    // 写文件、改文件工具的条目带所属那一轮的编号;Bash 条目恒为 null(命令行不为 Bash 改的文件存备份)
    const fileMeta = { ...turnMeta, messageUuid: snapshotMessageId };
    const turnBucketKey = snapshotMessageId || `turn:${turnIndex}`;
    for (const block of content) {
      if (block.type !== 'tool_use') continue;
      const { name, input, id: toolUseId } = block;

      if (name === 'Edit' && input?.file_path) {
        const key = `edit:${toolUseId || record.uuid}:${input.file_path}:0`;
        if (!seen.has(key)) {
          seen.add(key);
          const diff = unifiedDiff(input.file_path, input.old_string ?? '', input.new_string ?? '');
          changes.push({
            id: key,
            ...fileMeta,
            type: 'edit',
            toolUseId,
            file: input.file_path,
            timestamp: record.timestamp,
            model: record.message?.model,
            uuid: record.uuid,
            diff,
            ...diffStats(diff),
            preview: input.new_string?.slice(0, 200) || '',
            oldPreview: input.old_string?.slice(0, 200) || '',
          });
          // 同步更新同会话前序 Write 缓存并登记本轮（防止跨轮先 Edit 后 Write 被轮初旧备份覆写）
          if (!toolUseId || !failedToolUseIds.has(toolUseId)) {
            const fileKey = normalizeSessionFileKey(input.file_path, headCwd, platform);
            if (fileKey && lastWrittenContentByFile.has(fileKey)) {
              const updated = applyCachedEdit(
                lastWrittenContentByFile.get(fileKey),
                input.old_string,
                input.new_string,
                input.replace_all === true,
              );
              if (updated !== null) {
                lastWrittenContentByFile.set(fileKey, updated);
                markFileUpdatedInTurn(fileKey, turnBucketKey);
              }
            }
          }
        }
      } else if (name === 'MultiEdit' && input?.file_path && Array.isArray(input.edits)) {
        const fileKey = normalizeSessionFileKey(input.file_path, headCwd, platform);
        const canSyncCache = Boolean(
          fileKey
          && input.edits.length > 0
          && lastWrittenContentByFile.has(fileKey)
          && (!toolUseId || !failedToolUseIds.has(toolUseId))
        );
        let cachedText = canSyncCache ? lastWrittenContentByFile.get(fileKey) : null;
        let allEditsApplied = canSyncCache;
        input.edits.forEach((edit, editIndex) => {
          const key = `multiedit:${toolUseId || record.uuid}:${input.file_path}:${editIndex}`;
          if (seen.has(key)) return;
          seen.add(key);
          const diff = unifiedDiff(input.file_path, edit.old_string ?? '', edit.new_string ?? '', `edit-${editIndex + 1}`);
          changes.push({
            id: key,
            ...fileMeta,
            type: 'edit',
            toolName: 'MultiEdit',
            toolUseId,
            editIndex,
            file: input.file_path,
            timestamp: record.timestamp,
            model: record.message?.model,
            uuid: record.uuid,
            diff,
            ...diffStats(diff),
            preview: edit.new_string?.slice(0, 200) || '',
            oldPreview: edit.old_string?.slice(0, 200) || '',
          });
          if (allEditsApplied && typeof cachedText === 'string') {
            const nextText = applyCachedEdit(cachedText, edit.old_string, edit.new_string, edit.replace_all === true);
            if (nextText !== null) {
              cachedText = nextText;
            } else {
              allEditsApplied = false;
            }
          }
        });
        // MultiEdit 保持原子语义：仅当全部子编辑均命中时才提交缓存并登记本轮。
        if (allEditsApplied && typeof cachedText === 'string') {
          lastWrittenContentByFile.set(fileKey, cachedText);
          markFileUpdatedInTurn(fileKey, turnBucketKey);
        }
      } else if (name === 'Write' && input?.file_path) {
        const key = `write:${toolUseId || record.uuid}:${input.file_path}:0`;
        if (!seen.has(key)) {
          seen.add(key);
          const isNewFile = writeIsNew.has(toolUseId) ? writeIsNew.get(toolUseId) : null;
          const newContent = typeof input.content === 'string' ? input.content : '';
          const fileKey = normalizeSessionFileKey(input.file_path, headCwd, platform);
          const writtenInThisTurn = writtenFilesBySnapshot.get(turnBucketKey);
          const alreadyWrittenInTurn = Boolean(fileKey && writtenInThisTurn?.has(fileKey));

          let oldContent = null;
          let resolvedByOriginal = false;
          if (isNewFile !== true) {
            if (toolUseId && writeOriginalFile.has(toolUseId)) {
              oldContent = writeOriginalFile.get(toolUseId);
              resolvedByOriginal = true;
            } else if (fileKey && lastWrittenContentByFile.has(fileKey)) {
              oldContent = lastWrittenContentByFile.get(fileKey);
            }
          }

          const hasOldContent = typeof oldContent === 'string';
          const diff = hasOldContent
            ? unifiedDiff(input.file_path, oldContent, newContent)
            : unifiedDiff(input.file_path, null, newContent, 'new-file');
          const change = {
            id: key,
            ...fileMeta,
            type: 'write',
            toolUseId,
            // isNewFile:仅当 Write 真的新建了文件(toolUseResult.type==='create')才为
            // true。Write 也能【覆写】已存在文件(type==='update'),此时回滚不能当新建
            // 直接删——CLAUDE.local.md / .env 等 gitignored 文件被覆写后若按"新建"删除
            // 就把用户原文件销毁了。null=jsonl 无结果记录(保守当非新建,不授权删除)。
            isNewFile,
            file: input.file_path,
            timestamp: record.timestamp,
            model: record.message?.model,
            uuid: record.uuid,
            diff,
            ...diffStats(diff),
            preview: newContent.slice(0, 200),
            ...(hasOldContent ? { oldPreview: oldContent.slice(0, 200) } : {}),
          };
          writeMetaByChange.set(change, {
            newContent,
            hasOldContent,
            // 仅当非新建、无 originalFile、且为本轮首次改动该文件时，路由层可尝试用本轮原生备份提供写前外部旧内容。
            canUpgradeFromTurnBackup: isNewFile !== true && !resolvedByOriginal && !alreadyWrittenInTurn,
          });
          changes.push(change);

          if (fileKey) {
            if (!toolUseId || !failedToolUseIds.has(toolUseId)) {
              lastWrittenContentByFile.set(fileKey, newContent);
              markFileUpdatedInTurn(fileKey, turnBucketKey);
            } else if (resolvedByOriginal) {
              lastWrittenContentByFile.set(fileKey, oldContent);
            }
          }
        }
      } else if (name === 'NotebookEdit' && input?.notebook_path) {
        // .ipynb 单元格编辑:old 内容不在 input 里拿不到,diff 只展示新内容(insert/
        // replace)或标记删除;重点是别让 notebook 改动在审查面板整体隐身。
        const key = `nbedit:${toolUseId || record.uuid}:${input.notebook_path}:${input.cell_id || '0'}`;
        if (!seen.has(key)) {
          seen.add(key);
          const newSrc = input.edit_mode === 'delete' ? '' : (input.new_source ?? '');
          const diff = unifiedDiff(input.notebook_path, input.edit_mode === 'delete' ? '(已删除单元格)' : null, newSrc, 'notebook-cell');
          changes.push({
            id: key,
            ...fileMeta,
            type: 'edit',
            toolName: 'NotebookEdit',
            toolUseId,
            file: input.notebook_path,
            timestamp: record.timestamp,
            model: record.message?.model,
            uuid: record.uuid,
            diff,
            ...diffStats(diff),
            preview: newSrc.slice(0, 200),
          });
        }
      } else if (name === 'Bash' && input?.command) {
        // Detect file-modifying bash commands
        const cmd = input.command;
        if (/\b(mv|cp|rm|mkdir|touch|chmod|chown|tee|sed -i)\b/.test(cmd)) {
          const key = `bash:${cmd.slice(0, 100)}:${record.timestamp}`;
          if (!seen.has(key)) {
            seen.add(key);
            changes.push({
              id: key,
              ...turnMeta,
              messageUuid: null,
              type: 'bash',
              toolUseId,
              command: cmd,
              timestamp: record.timestamp,
              model: record.message?.model,
              uuid: record.uuid,
            });
          }
        }
      }
    }
  }

  return changes;
}

// 在本轮 file-history 登记中查找与目标文件匹配的合法 backupFileName（兼容绝对/相对 targetFile、相对 cwd、realParentDir 及 macOS /private 别名）。
function matchTrackedBackupName(registration, targetFile, headCwd, platform) {
  if (!registration || typeof targetFile !== 'string' || !targetFile || targetFile.includes('\0')) return null;
  if (isWindowsNetworkPath(targetFile, platform)) return null;

  const validHeadCwd = typeof headCwd === 'string' && headCwd && !isWindowsNetworkPath(headCwd, platform)
    ? headCwd
    : null;
  const foldCase = platform === 'darwin'
    || platform === 'win32'
    || isWindowsPathShape(targetFile)
    || isWindowsPathShape(validHeadCwd);

  const normCwd = validHeadCwd ? normalizeFileKey(validHeadCwd, { platform, foldCase }) : '';
  const targetIsAbs = isAbsoluteAnyPlatform(targetFile);
  let normTargetAbs = '';
  let normTargetRel = '';
  if (targetIsAbs) {
    normTargetAbs = normalizeFileKey(targetFile, { platform, foldCase });
    if (normCwd) {
      const prefix = normCwd.endsWith('/') ? normCwd : `${normCwd}/`;
      if (normTargetAbs.startsWith(prefix)) {
        normTargetRel = normTargetAbs.slice(prefix.length);
      }
    }
  } else {
    normTargetRel = normalizeRelPath(targetFile, foldCase);
    if (normCwd) {
      normTargetAbs = normalizeFileKey(`${normCwd}/${targetFile}`, { platform, foldCase });
    }
  }

  for (const [trackingPath, entry] of registration) {
    if (!entry || typeof entry.backupFileName !== 'string' || !BACKUP_NAME_RE.test(entry.backupFileName)) continue;
    if (typeof trackingPath !== 'string' || !trackingPath || trackingPath.includes('\0')) continue;
    if (isWindowsNetworkPath(trackingPath, platform)) continue;

    if (isAbsoluteAnyPlatform(trackingPath)) {
      if (normTargetAbs && normalizeFileKey(trackingPath, { platform, foldCase }) === normTargetAbs) {
        return entry.backupFileName;
      }
      continue;
    }

    const normRelTp = normalizeRelPath(trackingPath, foldCase);
    if (normTargetRel && normRelTp === normTargetRel) {
      return entry.backupFileName;
    }
    if (normCwd && normTargetAbs) {
      const joined = normalizeFileKey(`${normCwd}/${trackingPath}`, { platform, foldCase });
      if (joined === normTargetAbs) return entry.backupFileName;
    }
    if (normTargetAbs && typeof entry.realParentDir === 'string' && entry.realParentDir && !isWindowsNetworkPath(entry.realParentDir, platform)) {
      const base = baseNameAnyPlatform(trackingPath);
      if (base) {
        const byRealParent = normalizeFileKey(`${entry.realParentDir}/${base}`, { platform, foldCase });
        if (byRealParent === normTargetAbs) return entry.backupFileName;
      }
    }
  }
  return null;
}

async function isNonSymlinkDir(dirPath) {
  try {
    const st = await lstat(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

// 安全读取原生备份文本：强校验 sessionId/backupFileName、逐级目录与目标文件 lstat 非软链、
// O_NOFOLLOW|O_NONBLOCK 打开 + fd.stat() 与 ino/dev TOCTOU 复核、字节上限与二进制拦截。
async function readSafeNativeBackupText(sessionId, backupFileName, { maxBytes = MAX_BACKUP_READ_BYTES } = {}) {
  if (!safeId(sessionId) || typeof backupFileName !== 'string' || !BACKUP_NAME_RE.test(backupFileName)) {
    return null;
  }
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.min(maxBytes, MAX_BACKUP_READ_BYTES) : MAX_BACKUP_READ_BYTES;
  const configDir = claudeConfigDir();
  const historyRoot = join(configDir, 'file-history');
  const sessionDir = join(historyRoot, sessionId);
  const backupPath = join(sessionDir, backupFileName);

  if (!(await isNonSymlinkDir(configDir))) return null;
  if (!(await isNonSymlinkDir(historyRoot))) return null;
  if (!(await isNonSymlinkDir(sessionDir))) return null;

  let lst;
  try {
    lst = await lstat(backupPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > limit) return null;
  } catch {
    return null;
  }

  let fh = null;
  try {
    fh = await open(backupPath, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const fst = await fh.stat();
    if (!fst.isFile() || fst.size > limit) return null;
    if (typeof lst.ino === 'number' && lst.ino > 0 && (fst.ino !== lst.ino || fst.dev !== lst.dev)) {
      return null;
    }

    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(65536, Math.max(1024, limit));
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, chunkSize, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > limit) return null;
      const slice = Buffer.from(buf.subarray(0, bytesRead));
      if (slice.includes(0)) return null; // 含 NUL 字节疑似二进制，跳过回查
      chunks.push(slice);
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

// 第三优先：对仍缺少旧内容（或本轮首次覆写可按本轮快照升级）的 Write 覆写条目异步安全回查原生备份并重算 diff。
export async function hydrateWriteOverwriteDiffs(changes, records, sessionId, options = {}) {
  if (!Array.isArray(changes) || !changes.length || !safeId(sessionId)) return changes;
  const candidates = changes.filter((change) => {
    if (!change || change.type !== 'write' || change.isNewFile === true || !change.messageUuid) return false;
    const meta = writeMetaByChange.get(change);
    return Boolean(meta && (!meta.hasOldContent || meta.canUpgradeFromTurnBackup));
  });
  if (!candidates.length) return changes;

  const platform = options?.platform || process.platform;
  const maxBytes = options?.maxBytes ?? MAX_BACKUP_READ_BYTES;
  const turns = readFileHistory(records);
  if (!turns.size) return changes;
  const headCwd = cwdFromHead(Array.isArray(records) ? records : []);
  const backupCache = new Map();

  for (const change of candidates) {
    const registration = turns.get(change.messageUuid);
    if (!registration) continue;
    const backupFileName = matchTrackedBackupName(registration, change.file, headCwd, platform);
    if (!backupFileName) continue;

    let oldContent;
    if (backupCache.has(backupFileName)) {
      oldContent = backupCache.get(backupFileName);
    } else {
      oldContent = await readSafeNativeBackupText(sessionId, backupFileName, { maxBytes });
      backupCache.set(backupFileName, oldContent);
    }
    if (typeof oldContent !== 'string') continue;

    const meta = writeMetaByChange.get(change);
    const newContent = meta?.newContent ?? '';
    const diff = unifiedDiff(change.file, oldContent, newContent);
    Object.assign(change, {
      diff,
      ...diffStats(diff),
      oldPreview: oldContent.slice(0, 200),
    });
    if (meta) {
      meta.hasOldContent = true;
      meta.canUpgradeFromTurnBackup = false;
    }
  }
  return changes;
}

// GET /api/sessions/:sessionId/file-changes — file changes in a session
router.get('/sessions/:sessionId/file-changes', async (req, res) => {
  try {
    if (rejectTunnelRestrictedReadQuery(req, res)) return;
    const { projectHash } = req.query;
    if (!projectHash) {
      return res.status(400).json({ error: 'projectHash required' });
    }
    if (!safeId(projectHash) || !safeId(req.params.sessionId)) {
      return res.status(400).json({ error: 'invalid id' });
    }
    const baseProjectsDir = projectsDir();
    const filePath = join(baseProjectsDir, projectHash, `${req.params.sessionId}.jsonl`);
    const records = await parseJsonl(filePath);
    const changes = extractFileChanges(records);
    try {
      await hydrateWriteOverwriteDiffs(changes, records, req.params.sessionId);
    } catch { /* 备份回查异常静默降级为原 diff，绝不令接口 500 */ }
    // 子代理(Task)的改动落在 <sid>/subagents/agent-*.jsonl,工作流起的子代理落在
    // <sid>/subagents/workflows/wf_*/agent-*.jsonl,都不在主 jsonl —— 漏掉它们=派发出去的
    // 文件修改在审查面板完全隐身。列举与用量统计共用 listSubagentTranscripts(两处位置都列,
    // 只收 agent- 开头的普通文件,目录不存在时返回空)。每个子代理单独提取(忽略其内部
    // 回合划分),按时间戳归入主时间线的对应回合,带 subagent 字段标来源。
    try {
      const subDir = join(baseProjectsDir, projectHash, req.params.sessionId, 'subagents');
      const transcripts = await listSubagentTranscripts(subDir);
      if (transcripts.length) {
        const turns = [];
        for (const c of changes) {
          if (!turns.length || turns[turns.length - 1].turnIndex !== c.turnIndex) {
            turns.push({ turnIndex: c.turnIndex, turnPrompt: c.turnPrompt, turnTs: c.turnTs });
          }
        }
        for (const { filePath: transcriptPath } of transcripts) {
          // 直属与工作流子代理同一取法:subagent = 文件名去掉 agent- 与 .jsonl,id 以文件名开头
          const fileName = basename(transcriptPath);
          const subRecords = await parseJsonl(transcriptPath).catch(() => []);
          for (const c of extractFileChanges(subRecords)) {
            const t = Date.parse(c.timestamp || '') || 0;
            let owner = null;
            for (const turn of turns) {
              const ts = Date.parse(turn.turnTs || '') || 0;
              if (ts && ts <= t) owner = turn;
              else if (ts > t) break;
            }
            changes.push({
              ...c,
              turnIndex: owner ? owner.turnIndex : 0,
              turnPrompt: owner ? owner.turnPrompt : '',
              turnTs: owner ? owner.turnTs : c.turnTs,
              subagent: fileName.replace(/^agent-|\.jsonl$/g, ''),
              id: `${fileName}:${c.id}`,
              // r228(接口 3.2.4):子代理改的文件命令行不存备份,恒为 null(子代理记录里即使有快照行也不认)
              messageUuid: null,
            });
          }
        }
      }
    } catch { /* 提取中的意外异常:已收集的条目照常返回(目录不存在时列举返回空,不走这里) */ }
    res.json(changes);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Make sure callers can't reach outside the user's home with a crafted path.
// r243:路径门禁 = 按真实路径在家目录内或已登记工作区内(HOME 外项目/tmp 会话文件回滚曾报 "path outside $HOME",用户实报;
// 工作区里指向外部的链接不放行);允许不存在(撤回已删除的文件);.. / . 段仍一律拒绝。返回字面路径;被拒抛带 status 的错误。
async function assertSafePath(p, req = null) {
  const remote = Boolean(req && !isLocalReq(req));
  if (remote && typeof p === 'string' && await isRemoteSensitiveHomePath(p, null)) {
    throw Object.assign(new Error('敏感配置与密钥目录仅限电脑本机访问'), { status: 403, code: 'LOCAL_ONLY' });
  }
  const g = await checkWorkspacePath(p, { requireCanonical: true, legacy: true, mustExist: false });
  if (!g.ok) throw Object.assign(new Error(g.message), { status: g.status });
  if (remote && await isRemoteSensitiveHomePath(p, g.real)) {
    throw Object.assign(new Error('敏感配置与密钥目录仅限电脑本机访问'), { status: 403, code: 'LOCAL_ONLY' });
  }
  // r250 安全修复(第 2 轮建议 6):电脑操控运行目录整棵子树同样拒绝(与通用文件接口同一判定)。
  if (isCuaRuntimePath(g.real)) {
    throw Object.assign(new Error('该路径属于电脑操控运行目录,不提供访问'), { status: 403 });
  }
  if (isManagedBrowserProtectedPath(p) || isManagedBrowserProtectedPath(g.real)) {
    throw Object.assign(new Error('该路径属于受管浏览器保护目录,不提供访问'), { status: 403 });
  }
  return g.lexical;
}

/**
 * POST /api/file/revert  { file }
 * `git checkout HEAD -- <file>` from the file's enclosing repo. Reverts the
 * file to whatever HEAD has — same semantics a user would type at the shell.
 */
router.post('/file/revert', async (req, res) => {
  try {
    const file = await assertSafePath(req.body?.file, req);
    const allowDeleteUntracked = req.body?.allowDeleteUntracked === true;
    // Find the git root by climbing parents until `.git` appears.
    // 终止条件用 dirname(cwd)===cwd(平台无关的文件系统根):Windows 上根是 `C:\`
    // 而非 `/`,原 `cwd !== '/'` 恒真只靠 24 次上限退出(空转);盘符根本身是仓库时
    // gitRoot='C:\' 带尾分隔符,slice(length+1) 会把 rel 切错一位。
    let cwd = dirname(file);
    let gitRoot = null;
    for (let i = 0; i < 24; i++) {
      try {
        const st = await stat(join(cwd, '.git'));
        if (st) { gitRoot = cwd; break; }
      } catch {}
      const parent = dirname(cwd);
      if (parent === cwd) break;
      cwd = parent;
    }
    if (!gitRoot) return res.status(400).json({ error: 'file is not inside a git repo' });
    // r249a:工作区未信任 → 403(还原要跑 git ls-files / checkout,会执行仓库配置里的过滤器)
    { const deny = await workspaceTrustGate(gitRoot); if (deny) return res.status(deny.status).json(deny.body); }

    const rel = relative(gitRoot, file).split(sep).join('/');
    let tracked = true;
    try {
      await gitIn(gitRoot, ['ls-files', '--error-unmatch', '--', rel], { timeout: 5000 });
    } catch {
      tracked = false;
    }
    if (!tracked) {
      if (!allowDeleteUntracked) {
        return res.status(409).json({ error: 'file is untracked; pass allowDeleteUntracked to delete it' });
      }
      await unlink(file);
      return res.json({ ok: true, file, gitRoot, deletedUntracked: true });
    }
    await gitIn(gitRoot, ['checkout', 'HEAD', '--', rel], { timeout: 10000 });
    res.json({ ok: true, file, gitRoot });
  } catch (err) {
    if (err?.code === 'LOCAL_ONLY') {
      return sendSensitiveLocalOnly(req, res, 'POST /api/file/revert (sensitive dir)');
    }
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * POST /api/file/open  { file }
 * Hand off to the OS to open the file in the default editor.
 */
router.post('/file/open', async (req, res) => {
  try {
    const file = await assertSafePath(req.body?.file, req);
    const opener = process.platform === 'darwin' ? 'open'
                 : process.platform === 'win32' ? 'explorer'
                 : 'xdg-open';
    // `--`:文件名以 `-` 开头时 open/xdg-open 会当选项解析(explorer 无此语义,不加)。
    const openArgs = process.platform === 'win32' ? [file] : ['--', file];
    await execFileP(opener, openArgs, { timeout: 5000 }).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    if (err?.code === 'LOCAL_ONLY') {
      return sendSensitiveLocalOnly(req, res, 'POST /api/file/open (sensitive dir)');
    }
    res.status(err.status || 500).json({ error: err.message });
  }
});

export default router;
