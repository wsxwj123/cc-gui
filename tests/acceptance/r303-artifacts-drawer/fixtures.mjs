// r303-artifacts-drawer 公共隔离夹具工厂（纯黑盒，仅写临时 HOME 与临时工作区文件，绝不导入任何产品源码）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pretrustWorkspace } from '../pretrust.mjs';

export function encodeProjectHash(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

export function sha256Short16(text) {
  const normalized = String(text).endsWith('\n') ? String(text).slice(0, -1) : String(text);
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
}

export function registerTrustedWorkspace(homeDir, wsPath) {
  fs.mkdirSync(wsPath, { recursive: true });
  const realWs = fs.realpathSync(wsPath);
  const hash = encodeProjectHash(realWs);
  const projDir = path.join(homeDir, '.claude', 'projects', hash);
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, '.cgui-meta.json'), JSON.stringify({ cwd: realWs, addedAt: Date.now() }));
  pretrustWorkspace(homeDir, realWs);

  const trustFile = path.join(homeDir, '.claude-gui', 'workspace-trust.json');
  fs.mkdirSync(path.dirname(trustFile), { recursive: true });
  let cur = { trusted: [] };
  try { cur = JSON.parse(fs.readFileSync(trustFile, 'utf8')); } catch {}
  const list = Array.isArray(cur?.trusted) ? cur.trusted : [];
  if (!list.includes(realWs)) list.push(realWs);
  fs.writeFileSync(trustFile, JSON.stringify({ ...cur, trusted: list }, null, 2));

  return { wsPath: realWs, wsName: path.basename(realWs), hash, projDir };
}

export function createSessionBuilder({ homeDir, wsPath, label = 'R303 Session', sid = crypto.randomUUID(), baseMs = Date.UTC(2026, 11, 23, 8, 0, 0) }) {
  const ws = registerTrustedWorkspace(homeDir, wsPath);
  const lines = [];
  let seq = 0;
  let toolSeq = 0;
  let lastUuid = null;

  const iso = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();
  const nextTs = () => iso(++seq * 5);
  const common = {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'cli',
    cwd: ws.wsPath,
    sessionId: sid,
    version: '2.1.341',
    gitBranch: 'main',
  };
  const usage = { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  function pushRaw(obj) {
    lines.push(obj);
    return obj;
  }

  function addUser(text, { parentUuid = lastUuid, uuid = crypto.randomUUID(), timestamp = nextTs() } = {}) {
    const rec = {
      ...common,
      type: 'user',
      uuid,
      parentUuid,
      timestamp,
      isMeta: false,
      promptId: `p-${uuid.slice(0, 8)}`,
      permissionMode: 'default',
      promptSource: 'sdk',
      message: { role: 'user', content: text },
    };
    lines.push(rec);
    lastUuid = uuid;
    return uuid;
  }

  function addAssistantBlocks(blocks, { parentUuid = lastUuid, uuid = crypto.randomUUID(), timestamp = nextTs(), stopReason = null } = {}) {
    const hasTool = blocks.some((b) => b.type === 'tool_use');
    const rec = {
      ...common,
      type: 'assistant',
      uuid,
      parentUuid,
      timestamp,
      requestId: `req-${uuid.slice(0, 12)}`,
      message: {
        id: `msg_${uuid.replace(/-/g, '').slice(0, 16)}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: blocks,
        stop_reason: stopReason || (hasTool ? 'tool_use' : 'end_turn'),
        stop_sequence: null,
        usage,
      },
    };
    lines.push(rec);
    lastUuid = uuid;
    return uuid;
  }

  function addAssistantText(text, opts = {}) {
    return addAssistantBlocks([{ type: 'text', text }], { ...opts, stopReason: 'end_turn' });
  }

  function addToolCall(name, input, {
    parentUuid = lastUuid,
    isError = false,
    resultContent = 'ok',
    toolUseResult = undefined,
    toolId = `toolu_r303_${++toolSeq}`,
    timestamp = nextTs(),
  } = {}) {
    const aUuid = addAssistantBlocks(
      [{ type: 'tool_use', id: toolId, name, input }],
      { parentUuid, timestamp, stopReason: 'tool_use' },
    );
    const trUuid = crypto.randomUUID();
    const trRec = {
      ...common,
      type: 'user',
      uuid: trUuid,
      parentUuid: aUuid,
      timestamp: nextTs(),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolId, content: resultContent, ...(isError ? { is_error: true } : {}) }],
      },
      ...(toolUseResult ? { toolUseResult } : {}),
    };
    lines.push(trRec);
    lastUuid = trUuid;
    return { toolId, assistantUuid: aUuid, resultUuid: trUuid };
  }

  function addWrite(filePath, content, opts = {}) {
    return addToolCall('Write', { file_path: filePath, content }, {
      ...opts,
      toolUseResult: opts.isError ? undefined : { type: 'create', filePath },
    });
  }

  function addEdit(filePath, oldString, newString, { replaceAll = false, ...opts } = {}) {
    const input = { file_path: filePath, old_string: oldString, new_string: newString };
    if (replaceAll) input.replace_all = true;
    return addToolCall('Edit', input, opts);
  }

  function addMultiEdit(filePath, edits, opts = {}) {
    return addToolCall('MultiEdit', { file_path: filePath, edits }, opts);
  }

  function addPlan(planMarkdown, { approved = true, ...opts } = {}) {
    return addToolCall('ExitPlanMode', { plan: planMarkdown }, {
      ...opts,
      isError: !approved,
      resultContent: approved ? 'User approved the plan.' : 'User requested revisions.',
    });
  }

  function addFileHistoryBackup(turnUserUuid, relPath, backupContent, { backupFileName = `${crypto.createHash('sha1').update(`${turnUserUuid}:${relPath}`).digest('hex').slice(0, 16)}@v1`, version = 1, timestamp = nextTs() } = {}) {
    const histDir = path.join(homeDir, '.claude', 'file-history', sid);
    fs.mkdirSync(histDir, { recursive: true });
    fs.writeFileSync(path.join(histDir, backupFileName), backupContent, 'utf8');
    lines.push({
      type: 'file-history-snapshot',
      messageId: turnUserUuid,
      snapshot: {
        messageId: turnUserUuid,
        trackedFileBackups: {
          [relPath]: { backupFileName, version, backupTime: timestamp },
        },
        timestamp,
      },
      isSnapshotUpdate: false,
    });
    return backupFileName;
  }

  function writeSubagent(agentId, toolUseId, events, { description = `Subagent ${agentId}`, dirSuffix = '' } = {}) {
    const subDir = path.join(ws.projDir, sid, 'subagents', dirSuffix);
    fs.mkdirSync(subDir, { recursive: true });
    const subLines = [];
    let prev = null;
    for (const ev of events) {
      const t = ev.timestamp || nextTs();
      if (ev.type === 'write' || ev.type === 'edit') {
        const tid = `toolu_sub_${agentId}_${++toolSeq}`;
        const aId = crypto.randomUUID();
        const input = ev.type === 'write'
          ? { file_path: ev.filePath, content: ev.content }
          : { file_path: ev.filePath, old_string: ev.oldString, new_string: ev.newString };
        subLines.push({
          ...common,
          isSidechain: true,
          agentId,
          type: 'assistant',
          uuid: aId,
          parentUuid: prev,
          timestamp: t,
          message: {
            id: `msg_sub_${aId.slice(0, 12)}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'tool_use', id: tid, name: ev.type === 'write' ? 'Write' : 'Edit', input }],
            stop_reason: 'tool_use',
            usage,
          },
        });
        const rId = crypto.randomUUID();
        subLines.push({
          ...common,
          isSidechain: true,
          agentId,
          type: 'user',
          uuid: rId,
          parentUuid: aId,
          timestamp: nextTs(),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok' }] },
          ...(ev.type === 'write' ? { toolUseResult: { type: 'create', filePath: ev.filePath } } : {}),
        });
        prev = rId;
      }
    }
    const subFile = path.join(subDir, `agent-${agentId}.jsonl`);
    fs.writeFileSync(subFile, `${subLines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    fs.writeFileSync(path.join(subDir, `agent-${agentId}.meta.json`), JSON.stringify({
      agentType: 'general-purpose',
      description,
      toolUseId,
      model: 'sonnet',
      spawnDepth: 1,
    }));
    return { subFile, subLines };
  }

  function flush({ leafUuid = lastUuid } = {}) {
    const out = [{ type: 'summary', summary: label, leafUuid }, ...lines];
    const jsonlPath = path.join(ws.projDir, `${sid}.jsonl`);
    fs.mkdirSync(ws.projDir, { recursive: true });
    fs.writeFileSync(jsonlPath, `${out.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    return {
      sid,
      hash: ws.hash,
      wsPath: ws.wsPath,
      wsName: ws.wsName,
      projDir: ws.projDir,
      jsonlPath,
      label,
    };
  }

  return {
    sid,
    ws,
    get lastUuid() { return lastUuid; },
    setLastUuid(u) { lastUuid = u; },
    nextTs,
    pushRaw,
    addUser,
    addAssistantBlocks,
    addAssistantText,
    addToolCall,
    addWrite,
    addEdit,
    addMultiEdit,
    addPlan,
    addFileHistoryBackup,
    writeSubagent,
    flush,
  };
}

export function writeDiskFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}
