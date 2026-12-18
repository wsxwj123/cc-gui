// 行为清单 2:符号链接 · 发消息。以链接 L 为工作目录经 CC-GUI 发一条消息,假命令行(PATH 里的 claude)按命令行规则把会话写进 projects/N(R)/,
// 记录的 cwd 为真实路径 R;WebSocket 的 turn-complete 带 projectHash = N(R),回合结束后会话列表列出这条会话。
// 在当前代码上应因断言失败而红(复现)。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { nameOf, oldName } from './helpers/nname.mjs';
import { api, wsUrl, makeBase, cleanup, uniqueTag, projectsRoot, sessionIds, homeDir } from './helpers/env.mjs';
import { pretrustWorkspace } from '../pretrust.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openWs() {
  const msgs = [];
  const ws = new WebSocket(wsUrl());
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS 连接超时')), 10_000);
    ws.onopen = () => { clearTimeout(t); resolve(); };
    ws.onerror = (e) => { clearTimeout(t); reject(new Error(`WS 连接失败:${e.message || e.type}`)); };
  });
  ws.onmessage = (e) => { try { msgs.push(JSON.parse(String(e.data))); } catch { /* 非 JSON */ } };
  await sleep(300);
  return { msgs, close: () => { try { ws.close(); } catch { /* */ } } };
}

test('T02 符号链接·发消息:turn-complete 的 projectHash 是真实目录的 N(R),回合结束后会话列表列出这条会话', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const R = path.join(base, 'real-dir');
  const L = path.join(base, 'link-dir');
  fs.mkdirSync(R);
  fs.symlinkSync(R, L);
  pretrustWorkspace(homeDir(), L); // r249c:工作区(链接指向的真实目录)登记为已信任,否则发送被 403 挡下
  const hashReal = nameOf(R);
  const hashOldLink = oldName(L);
  const sid = crypto.randomUUID();
  const ws = await openWs();
  try {
    expect(hashReal, '夹具自检:符号链接上 N(R) 与旧(L) 不同').not.toBe(hashOldLink);
    const send = await api('POST', '/api/chat', { sessionId: sid, cwd: L, permissionMode: 'default', promptSuggestions: false, prompt: `R219 发消息 ${tag}` });
    expect(send.status, `POST /api/chat 应 200(实际 ${send.status}:${send.text.slice(0, 300)})`).toBe(200);
    const deadline = Date.now() + 40_000;
    let done = null;
    while (Date.now() < deadline && !done) {
      done = ws.msgs.find((m) => m && m.type === 'turn-complete' && m.sessionId === sid) || null;
      if (!done) await sleep(100);
    }
    expect(done, `40 秒内应收到该会话的 turn-complete(收到的 WS 消息类型:${JSON.stringify(ws.msgs.map((m) => m && m.type))})`).not.toBeNull();
    expect(done.projectHash, 'turn-complete 的 projectHash 应是 N(R)').toBe(hashReal);
    const file = path.join(projectsRoot(), hashReal, `${sid}.jsonl`);
    expect(fs.existsSync(file), '夹具自检:假命令行按命令行规则把会话写进了 projects/N(R)/').toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8').split('\n').find((l) => l.includes('"type":"user"'))).cwd, '夹具自检:记录里的 cwd 是真实路径 R').toBe(R);
    const sessions = await api('GET', `/api/projects/${encodeURIComponent(hashReal)}/sessions`);
    expect(sessions.status).toBe(200);
    expect(sessionIds(sessions.body), '回合结束后会话列表应列出这条会话').toContain(sid);
  } finally {
    ws.close();
    cleanup(base, [hashReal, hashOldLink]);
  }
});
