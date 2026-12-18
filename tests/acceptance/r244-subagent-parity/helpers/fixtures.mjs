#!/usr/bin/env node
// r244-subagent-parity 的夹具(全部落在本套件 .artifacts/runtime-data 与系统临时目录下,不读用户 profile)。
//   seedWorkspace(tag)      只放一条普通历史会话(直播用例:点开它再「新建会话」,由假命令行跑一回合)
//   seedStatic(tag, spec)   把「主会话(派一个子代理)+ 子代理转写」铺成文件;spec.twin = true 时再铺一条「孪生主会话」,
//                           它的消息内容与子代理转写用同一份事件(逐条相同的文字、时间、用量),用来逐项比对。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';
import { subIds, recordsFromEvents, writeJsonl, writeSubagentFiles, MODEL } from './transcripts.mjs';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function suitePath(...parts) { return path.join(suiteDir, ...parts); }
export function dataRoot() { return suitePath('.artifacts', 'runtime-data'); }
export function homeDir() { return path.join(dataRoot(), 'home'); }
export function guiConfigDir() { return path.join(homeDir(), '.claude-gui'); }
// 工作区不能放 /tmp、/private/tmp 下(应用不列),也不能放在工作树里:用系统临时目录(物理路径)下的 r244-ws-<标记>。
export function workspaceDir(tag = 'seed') { return path.join(fs.realpathSync(os.tmpdir()), `r244-ws-${tag}`); }
export function fakebinDir() { return suitePath('.artifacts', 'fakebin'); }
export function fakeCtlDir() { return path.join(homeDir(), 'fake-claude'); }
export function manifestPath() { return suitePath('.artifacts', 'fixture-manifest.json'); }
export function scenarioPath(workspaceName) { return path.join(fakeCtlDir(), `scenario-${workspaceName}.json`); }

export const SEED = { sid: 'a2440000-0000-4000-8000-000000000001', marker: 'R244SEEDX' };
const encodeProjectDir = (cwd) => cwd.replace(/[/\\]/g, '-');
export function projectDir(tag = 'seed') { return path.join(homeDir(), '.claude', 'projects', encodeProjectDir(workspaceDir(tag))); }
const sidFor = (tag, n) => `a244${n}000-0000-4000-8000-${crypto.createHash('sha1').update(`s${tag}${n}`).digest('hex').slice(0, 12)}`;
const baseOf = (cwd, sid) => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.328', gitBranch: '' });

function writeHistorySession({ sid, marker, tag, base0 }) {
  const cwd = workspaceDir(tag);
  pretrustWorkspace(homeDir(), cwd); // r249c:工作区登记为已信任,否则发送被 403 挡下
  const b = baseOf(cwd, sid);
  const ts = (s) => new Date(base0 + s * 1000).toISOString();
  writeJsonl(path.join(projectDir(tag), `${sid}.jsonl`), [
    { type: 'summary', summary: `${marker} 种子`, leafUuid: `leaf-${sid}` },
    { ...b, parentUuid: null, promptId: 'r244-prompt', type: 'user', isMeta: false, message: { role: 'user', content: `${marker} 历史第 1 条` }, uuid: `u-${sid}`, timestamp: ts(1), permissionMode: 'default', promptSource: 'sdk' },
    { ...b, parentUuid: `u-${sid}`, type: 'assistant', uuid: `a-${sid}`, timestamp: ts(2), effort: 'high', requestId: `req_${sid}`, message: { model: 'claude-sonnet-4-6', id: `hist_${sid.slice(-12)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'R244 历史回复。' }], stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage: { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
  ]);
}

/** 直播用例的工作区:只含一条种子历史会话。 */
export function seedWorkspace(tag) {
  const seed = { sid: sidFor(tag, 1), marker: `R244S${tag}` };
  writeHistorySession({ ...seed, tag, base0: Date.now() - 900_000 });
  return { seed, tag, workspace: workspaceDir(tag), workspaceName: `r244-ws-${tag}`, ...subIds(tag) };
}

/**
 * 静态用例。spec = { events, nested?: { events }, twin?: boolean }
 *   events      子代理转写的事件(见 transcripts.mjs)。第一个事件应是子代理收到的委派提示(用户消息)。
 *   nested      子代理里 Agent 调用派出的嵌套子代理的转写事件(事件里须自带 Agent 调用,id 用 ids.nestedToolUseId)
 *   twin        再铺一条孪生主会话:同一份 events 直接作为主会话的消息(第一条用户消息即委派提示)
 * 返回 ctx:seed(派子代理的主会话,标记 R244H…)、twin(孪生主会话,标记 R244T…)。
 */
export function seedStatic(tag, spec) {
  const ids = subIds(tag);
  const cwd = workspaceDir(tag);
  pretrustWorkspace(homeDir(), cwd); // r249c:工作区登记为已信任
  const base0 = Date.now() - 3_600_000;
  const mainSid = sidFor(tag, 2);
  const marker = `R244H${tag}`;
  const pdir = projectDir(tag);
  const b = baseOf(cwd, mainSid);
  const ts = (s) => new Date(base0 + s * 1000).toISOString();
  const lines = [{ type: 'summary', summary: `${marker} 主会话`, leafUuid: `leaf-${mainSid}` }];
  let prev = null;
  const add = (rec, s) => { const uuid = crypto.randomUUID(); lines.push({ ...b, parentUuid: prev, ...rec, uuid, timestamp: ts(s) }); prev = uuid; };
  add({ promptId: 'r244-prompt', type: 'user', isMeta: false, message: { role: 'user', content: `${marker} 请开始` }, permissionMode: 'default', promptSource: 'sdk' }, 1);
  const usage = { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const toolUse = { type: 'tool_use', id: ids.toolUseId, name: 'Agent', input: { description: ids.description, prompt: ids.prompt, subagent_type: 'general-purpose', run_in_background: false } };
  add({ type: 'assistant', effort: 'high', requestId: `req_${tag}_1`, message: { model: MODEL, id: `msg_r244_${tag}_p1`, type: 'message', role: 'assistant', content: [toolUse], stop_reason: 'tool_use', stop_sequence: null, stop_details: null, usage } }, 2);
  add({
    type: 'user', message: { role: 'user', content: [{ tool_use_id: ids.toolUseId, type: 'tool_result', content: [{ type: 'text', text: 'R244-SUB-RESULT' }] }] },
    toolUseResult: { status: 'completed', agentId: ids.agentId, agentType: 'general-purpose', content: [{ type: 'text', text: 'R244-SUB-RESULT' }] },
  }, 3000);
  add({ type: 'assistant', effort: 'high', requestId: `req_${tag}_2`, message: { model: MODEL, id: `msg_r244_${tag}_p2`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'R244-MAIN-DONE' }], stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage } }, 3001);
  writeJsonl(path.join(pdir, `${mainSid}.jsonl`), lines);
  writeSubagentFiles({ projectDir: pdir, sid: mainSid, cwd, tag, base0, events: spec.events, agentId: ids.agentId, toolUseId: ids.toolUseId, description: ids.description });
  if (spec.nested) {
    writeSubagentFiles({ projectDir: pdir, sid: mainSid, cwd, tag, base0, events: spec.nested.events, agentId: ids.nestedAgentId, toolUseId: ids.nestedToolUseId, description: ids.nestedDescription, spawnDepth: 2 });
  }
  const ctx = { seed: { sid: mainSid, marker }, tag, workspace: cwd, workspaceName: `r244-ws-${tag}`, doneText: 'R244-MAIN-DONE', ...ids };
  if (spec.twin) {
    const twinSid = sidFor(tag, 3);
    const twinMarker = `R244T${tag}`;
    const evs = spec.events.map((e, i) => (i === 0 && e.u !== undefined ? { ...e, u: `${twinMarker} ${e.u}` } : e));
    const recs = recordsFromEvents(evs, { tag, sid: twinSid, cwd, base0, sidechain: false });
    writeJsonl(path.join(pdir, `${twinSid}.jsonl`), [{ type: 'summary', summary: `${twinMarker} 孪生`, leafUuid: `leaf-${twinSid}` }, ...recs]);
    ctx.twin = { sid: twinSid, marker: twinMarker };
  }
  return ctx;
}

export function writeScenario(workspaceName, scenario) {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  fs.writeFileSync(scenarioPath(workspaceName), `${JSON.stringify(scenario)}\n`);
}

function writeOverlayState() {
  const version = JSON.parse(fs.readFileSync(suitePath('..', '..', '..', 'package.json'), 'utf8')).version;
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
}

function writeFakeClaudeShim() {
  fs.mkdirSync(fakebinDir(), { recursive: true });
  const shim = path.join(fakebinDir(), 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${path.join(suiteDir, 'helpers', 'fake-claude.mjs')}" "$@"\n`);
  fs.chmodSync(shim, 0o755);
}

export function ensureFixtures() {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  writeOverlayState();
  writeFakeClaudeShim();
  writeHistorySession({ ...SEED, tag: 'seed', base0: Date.now() - 900_000 });
  writeScenario('r244-ws-seed', { form: 'normal', text: '好的' });
  const manifest = { dataRoot: dataRoot(), home: homeDir(), workspace: workspaceDir('seed'), fakebin: fakebinDir(), seed: SEED };
  fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
  fs.writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
}
