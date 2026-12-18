// r244 补充用例(清单 12 / 13 / 15)用的夹具:工作流内助手。沿用 fixtures.mjs / transcripts.mjs 的写法,不改它们。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pretrustWorkspace } from '../../pretrust.mjs';
import { workspaceDir, projectDir, homeDir } from './fixtures.mjs';
import { recordsFromEvents, writeJsonl, MODEL } from './transcripts.mjs';

const sidFor = (tag, n) => `a244${n}000-0000-4000-8000-${crypto.createHash('sha1').update(`s${tag}${n}`).digest('hex').slice(0, 12)}`;

export const WF_HINT = '工作流内的单个助手无法单独停止;可停止整个工作流。';

/**
 * 铺一个「主会话(调用 Workflow 工具)+ 工作流里的一个助手」。目录形态照接口文件「补充事实」与 r232 套件:
 *   <会话目录>/<主会话编号>/subagents/workflows/wf_<编号>/agent-<编号>.jsonl(+ .meta.json、journal.jsonl)
 *   <会话目录>/<主会话编号>/workflows/wf_<编号>.json(工作流脚本)
 * 返回 ctx:seed(主会话,标记 R244W…)、runId、agentId。
 */
export function seedWorkflow(tag, { events }) {
  const hex = crypto.createHash('sha1').update(`r244-wf-${tag}`).digest('hex');
  const runId = `wf_${hex.slice(0, 8)}-001`;
  const agentId = `a${hex.slice(8, 23)}`;
  const callId = `toolu_r244_wf_${tag}`;
  const cwd = workspaceDir(tag);
  pretrustWorkspace(homeDir(), cwd); // r249c:工作区登记为已信任
  const pdir = projectDir(tag);
  const sid = sidFor(tag, 4);
  const marker = `R244W${tag}`;
  const base0 = Date.now() - 3_600_000;
  const ts = (s) => new Date(base0 + s * 1000).toISOString();
  const b = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.328', gitBranch: '' };
  const usage = { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const script = "export const meta = { name: 'r244-wf' }\nawait agent('R244 工作流任务')";
  const lines = [{ type: 'summary', summary: `${marker} 主会话`, leafUuid: `leaf-${sid}` }];
  let prev = null;
  const add = (rec, s) => { const uuid = crypto.randomUUID(); lines.push({ ...b, parentUuid: prev, ...rec, uuid, timestamp: ts(s) }); prev = uuid; };
  add({ promptId: 'r244-prompt', type: 'user', isMeta: false, message: { role: 'user', content: `${marker} 请开始` }, permissionMode: 'default', promptSource: 'sdk' }, 1);
  add({ type: 'assistant', effort: 'high', requestId: `req_${tag}_w1`, message: { model: MODEL, id: `msg_r244_${tag}_w1`, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: callId, name: 'Workflow', input: { script } }], stop_reason: 'tool_use', stop_sequence: null, stop_details: null, usage } }, 2);
  add({
    type: 'user', message: { role: 'user', content: [{ tool_use_id: callId, type: 'tool_result', content: [{ type: 'text', text: 'Workflow launched in background.' }] }] },
    toolUseResult: { status: 'async_launched', taskId: 't0a1b2c3d', taskType: 'local_workflow', workflowName: 'r244-wf', runId, summary: 'R244 工作流', transcriptDir: path.join(pdir, sid, 'subagents', 'workflows', runId) },
  }, 3);
  add({ type: 'assistant', effort: 'high', requestId: `req_${tag}_w2`, message: { model: MODEL, id: `msg_r244_${tag}_w2`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'R244-WF-MAIN-DONE' }], stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage } }, 4);
  writeJsonl(path.join(pdir, `${sid}.jsonl`), lines);
  const wfDir = path.join(pdir, sid, 'subagents', 'workflows', runId);
  writeJsonl(path.join(wfDir, `agent-${agentId}.jsonl`), recordsFromEvents(events, { tag, sid, cwd, base0, sidechain: true, agentId }));
  fs.writeFileSync(path.join(wfDir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', spawnDepth: 1 }));
  writeJsonl(path.join(wfDir, 'journal.jsonl'), [{ type: 'journal', runId, agentId, timestamp: ts(3) }]);
  fs.mkdirSync(path.join(pdir, sid, 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(pdir, sid, 'workflows', `${runId}.json`), JSON.stringify({ name: 'r244-wf', script }));
  return { seed: { sid, marker }, tag, workspace: cwd, workspaceName: `r244-ws-${tag}`, runId, agentId, doneText: 'R244-WF-MAIN-DONE', home: homeDir() };
}
