// 接口 DELETE /api/sessions/:sessionId?projectHash= 的主路径、反向与边界(磁盘上哪些在哪些不在)。
// 夹具:每条用例在隔离家目录的 .claude/projects/ 下自建一个 r220-<tag> 目录(或按命令行规则换算出的目录名),
// 外部文件(符号链接指向的对象)放在 <tmp 物理路径>/r220-<tag>/ 下;用例收尾自己删。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  del, newSid, uniqueTag, makeBase, cleanup, put, exists, snapshot, projectsRoot, sessionsRegDir,
} from './helpers/env.mjs';

const projDir = (hash) => path.join(projectsRoot(), hash);
const line = (o) => `${JSON.stringify(o)}\n`;
/** 在 dir 下写一条会话记录 <sid>.jsonl;withAttach 时再放一整套附属目录 <sid>/(子代理记录、工具输出、标题文件)。 */
function mkSession(dir, sid, { withAttach = true } = {}) {
  put(path.join(dir, `${sid}.jsonl`), line({ type: 'user', message: { role: 'user', content: `q-${sid}` } }));
  if (withAttach) {
    put(path.join(dir, sid, 'subagents', 'agent-a1.jsonl'), line({ type: 'user' }));
    put(path.join(dir, sid, 'tool-results', 'out-1.txt'), `BIG OUTPUT ${sid}\n`);
    put(path.join(dir, sid, 'custom-title.json'), '{"title":"t"}\n');
  }
}

test('A1 删除会话:200 {deleted:true},会话记录与整个附属目录(subagents、tool-results、custom-title.json)都消失', async () => {
  const hash = `r220-${uniqueTag()}`;
  const dir = projDir(hash);
  const sid = newSid();
  try {
    mkSession(dir, sid);
    const res = await del(sid, hash);
    expect(res.status, `应 200(${res.text.slice(0, 200)})`).toBe(200);
    expect(res.body, '响应体').toEqual({ deleted: true });
    expect(exists(path.join(dir, `${sid}.jsonl`)), '会话记录已删').toBe(false);
    expect(exists(path.join(dir, sid)), '同名附属目录整个已删').toBe(false);
  } finally { cleanup({ hashes: [hash] }); }
});

test('A2 反向:同目录里别的会话(含它的附属目录)、memory/、<编号>.jsonl.bak、名字相近的目录一个字节都不动', async () => {
  const hash = `r220-${uniqueTag()}`;
  const dir = projDir(hash);
  const sid = newSid();
  const other = newSid();
  try {
    mkSession(dir, sid);
    mkSession(dir, other);
    put(path.join(dir, 'memory', 'MEMORY.md'), '# mem\n');
    put(path.join(dir, 'memory', 'notes', 'n1.md'), 'n1\n');
    put(path.join(dir, `${sid}.jsonl.bak`), 'old backup\n');
    put(path.join(dir, `${sid}-extra`, 'x.txt'), 'x\n');
    put(path.join(dir, `x${sid}`, 'y.txt'), 'y\n');
    const keep = [`${other}.jsonl`, other, 'memory', `${sid}.jsonl.bak`, `${sid}-extra`, `x${sid}`];
    const before = Object.fromEntries(keep.map((n) => [n, snapshot(path.join(dir, n))]));
    const res = await del(sid, hash);
    expect(res.status, `应 200(${res.text.slice(0, 200)})`).toBe(200);
    expect(exists(path.join(dir, `${sid}.jsonl`)), '目标会话记录确已删(否则下面的"不动"没意义)').toBe(false);
    for (const n of keep) expect(snapshot(path.join(dir, n)), `${n.replace(sid, '<编号>').replace(other, '<别的编号>')} 应原样还在`).toEqual(before[n]);
  } finally { cleanup({ hashes: [hash] }); }
});

test('A3 附带清理:.jsonl.archived、sessions/<编号>.json 登记、三种备份后缀都删;别的会话的同类文件不动', async () => {
  const hash = `r220-${uniqueTag()}`;
  const dir = projDir(hash);
  const sid = newSid();
  const other = newSid();
  const ts = Date.now() - 3_600_000;
  const mine = [`${sid}.jsonl.archived`, `${sid}.jsonl.histbak-${ts}-${'a'.repeat(24)}`, `${sid}.jsonl.histbak-${ts}`, `${sid}.jsonl.bak-${ts}`];
  const theirs = [`${other}.jsonl.archived`, `${other}.jsonl.histbak-${ts}-${'b'.repeat(24)}`, `${other}.jsonl.histbak-${ts}`, `${other}.jsonl.bak-${ts}`];
  try {
    mkSession(dir, sid, { withAttach: false });
    mkSession(dir, other, { withAttach: false });
    for (const n of [...mine, ...theirs]) put(path.join(dir, n), `bk ${n}\n`);
    put(path.join(sessionsRegDir(), `${sid}.json`), JSON.stringify({ sessionId: sid }));
    put(path.join(sessionsRegDir(), `${other}.json`), JSON.stringify({ sessionId: other }));
    const res = await del(sid, hash);
    expect(res.status, `应 200(${res.text.slice(0, 200)})`).toBe(200);
    for (const n of mine) expect(exists(path.join(dir, n)), `${n.replace(sid, '<编号>').replace(/\d{10,}/, '<时刻>')} 应已删`).toBe(false);
    expect(exists(path.join(sessionsRegDir(), `${sid}.json`)), 'sessions/<编号>.json 登记应已删').toBe(false);
    for (const n of theirs) expect(exists(path.join(dir, n)), `别的会话的 ${n.replace(other, '<别的编号>').replace(/\d{10,}/, '<时刻>')} 应还在`).toBe(true);
    expect(exists(path.join(sessionsRegDir(), `${other}.json`)), '别的会话的登记应还在').toBe(true);
  } finally { cleanup({ hashes: [hash], regIds: [sid, other] }); }
});

test('B1 编号不是标准格式(memory):只删 memory.jsonl,同名的 memory/ 目录原样还在', async () => {
  const hash = `r220-${uniqueTag()}`;
  const dir = projDir(hash);
  try {
    put(path.join(dir, 'memory.jsonl'), line({ type: 'user' }));
    put(path.join(dir, 'memory', 'MEMORY.md'), '# mem\n');
    put(path.join(dir, 'memory', 'notes', 'n1.md'), 'n1\n');
    const before = snapshot(path.join(dir, 'memory'));
    const res = await del('memory', hash);
    expect(res.status, `应 200(${res.text.slice(0, 200)})`).toBe(200);
    expect(res.body).toEqual({ deleted: true });
    expect(exists(path.join(dir, 'memory.jsonl')), 'memory.jsonl 已删').toBe(false);
    expect(snapshot(path.join(dir, 'memory')), 'memory/ 目录原样还在').toEqual(before);
  } finally { cleanup({ hashes: [hash] }); }
});

test('B2 目录名为 "."(记录直接放在 projects 根下):只删记录文件,projects 根下与编号同名的目录与邻居目录不动', async () => {
  const tag = uniqueTag();
  const sid = newSid();
  const neighbor = `r220-${tag}-neighbor`;
  try {
    mkSession(projectsRoot(), sid, { withAttach: false });
    put(path.join(projectsRoot(), sid, 'keep.txt'), 'must stay\n');
    put(path.join(projDir(neighbor), 'n.jsonl'), line({ type: 'user' }));
    const beforeDir = snapshot(path.join(projectsRoot(), sid));
    const beforeNeighbor = snapshot(projDir(neighbor));
    const res = await del(sid, '.');
    expect(res.status, `应 200(${res.text.slice(0, 200)})`).toBe(200);
    expect(res.body).toEqual({ deleted: true });
    expect(exists(path.join(projectsRoot(), `${sid}.jsonl`)), '记录文件已删').toBe(false);
    expect(snapshot(path.join(projectsRoot(), sid)), '与编号同名的目录(这里其实是另一个工作区目录)不能删').toEqual(beforeDir);
    expect(snapshot(projDir(neighbor)), '邻居工作区目录不动').toEqual(beforeNeighbor);
  } finally { cleanup({ hashes: [sid, neighbor] }); }
});

test('B4 附属目录里有符号链接(指向外部文件与外部目录):只删链接本身,外部文件与目录内容原样还在', async () => {
  const tag = uniqueTag();
  const hash = `r220-${tag}`;
  const dir = projDir(hash);
  const sid = newSid();
  const base = makeBase(tag);
  try {
    put(path.join(base, 'ext', 'secret.txt'), 'external file\n');
    put(path.join(base, 'ext', 'dirX', 'deep.txt'), 'external deep\n');
    mkSession(dir, sid);
    fs.symlinkSync(path.join(base, 'ext', 'secret.txt'), path.join(dir, sid, 'tool-results', 'link-file'));
    fs.symlinkSync(path.join(base, 'ext', 'dirX'), path.join(dir, sid, 'link-dir'));
    const before = snapshot(path.join(base, 'ext'));
    const res = await del(sid, hash);
    expect(res.status, `应 200(${res.text.slice(0, 200)})`).toBe(200);
    expect(exists(path.join(dir, sid)), '附属目录(连同里面的链接)已删').toBe(false);
    expect(snapshot(path.join(base, 'ext')), '链接指向的外部文件与目录一个字节都没动').toEqual(before);
  } finally { cleanup({ base, hashes: [hash] }); }
});

test('B5 <编号> 本身是符号链接(指向外部目录):只删链接,外部目录与里面的文件原样还在', async () => {
  const tag = uniqueTag();
  const hash = `r220-${tag}`;
  const dir = projDir(hash);
  const sid = newSid();
  const base = makeBase(tag);
  try {
    put(path.join(base, 'extdir', 'precious.txt'), 'precious\n');
    put(path.join(base, 'extdir', 'sub', 'p2.txt'), 'p2\n');
    mkSession(dir, sid, { withAttach: false });
    fs.symlinkSync(path.join(base, 'extdir'), path.join(dir, sid));
    const before = snapshot(path.join(base, 'extdir'));
    const res = await del(sid, hash);
    expect(res.status, `应 200(${res.text.slice(0, 200)})`).toBe(200);
    expect(exists(path.join(dir, `${sid}.jsonl`)), '记录文件已删').toBe(false);
    expect(exists(path.join(dir, sid)), '作为链接的 <编号> 已删').toBe(false);
    expect(snapshot(path.join(base, 'extdir')), '外部目录与里面的文件原样还在').toEqual(before);
  } finally { cleanup({ base, hashes: [hash] }); }
});

test('F1 幂等:同一会话连发两次,第一次 200,第二次 404 {error:"session not found"} 且不动任何文件(包括只剩 <编号>/ 残留的情形)', async () => {
  const hash = `r220-${uniqueTag()}`;
  const dir = projDir(hash);
  const sid = newSid();
  const other = newSid();
  try {
    mkSession(dir, sid);
    mkSession(dir, other);
    put(path.join(dir, 'memory', 'MEMORY.md'), '# mem\n');
    const first = await del(sid, hash);
    expect(first.status, `第一次应 200(${first.text.slice(0, 200)})`).toBe(200);
    expect(exists(path.join(dir, `${sid}.jsonl`)), '第一次删掉了记录文件').toBe(false);
    put(path.join(dir, sid, 'leftover', 'x.txt'), 'residual after first delete\n');
    const before = snapshot(dir);
    const second = await del(sid, hash);
    expect(second.status, `第二次应 404(${second.text.slice(0, 200)})`).toBe(404);
    expect(second.body, '第二次响应体').toEqual({ error: 'session not found' });
    expect(snapshot(dir), '第二次没动任何文件(残留的 <编号>/ 保持原样)').toEqual(before);
  } finally { cleanup({ hashes: [hash] }); }
});
