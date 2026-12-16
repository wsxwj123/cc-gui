// 行为清单 8–14:记忆与自动记忆条目。被拒的用例同时核对外部目录 O 内容没变、没有新文件。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  MSG, homeDir, oldName, makeBase, makeOutside, snapshot, register, cleanup, uniqueTag, homeEntry, projectsRoot,
  filesList, listProjects, memEntriesGet, memEntryPut, memGet, memPut, rejectInfo,
} from './helpers/env.mjs';

const LINK_OR_OOB = [MSG.link, MSG.oob];

test('T08 自动记忆写入·家目录外未登记目录:403,不登记新工作区,文件浏览 O 仍 403', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag);
  try {
    const before = snapshot(O);
    const res = await memEntryPut('a.md', O, 'x');
    expect(rejectInfo(res, 403, MSG.oob, [O, base]), '写入应被拒').toBe('');
    const proj = await listProjects();
    expect(proj.body.some((p) => p.path === O), `工作区列表不应出现 O(实际 ${proj.text.slice(0, 200)})`).toBe(false);
    expect(fs.existsSync(path.join(projectsRoot(), oldName(O))), 'projects 下不应建出 O 的目录').toBe(false);
    const list = await filesList(O);
    expect(rejectInfo(list, 403, MSG.oob, [O, base]), '文件浏览 O 仍应 403').toBe('');
    expect(snapshot(O)).toEqual(before);
  } finally { cleanup({ base, hashes: [oldName(O)] }); }
});

test('T09 自动记忆写入·家目录内未登记的 H/sub:403 未登记文案,不登记', async () => {
  const tag = uniqueTag(); const hsub = `sub-r243-${tag}`;
  try {
    const H = homeEntry('dir', hsub);
    const res = await memEntryPut('a.md', H, 'x');
    expect(rejectInfo(res, 403, MSG.unregistered, [H])).toBe('');
    const proj = await listProjects();
    expect(proj.body.some((p) => p.path === H), '工作区列表不应出现 H/sub').toBe(false);
    expect(fs.existsSync(path.join(projectsRoot(), oldName(H))), 'projects 下不应建出 H/sub 的目录').toBe(false);
  } finally { cleanup({ homeNames: [hsub], hashes: [oldName(path.join(homeDir(), hsub))] }); }
});

test('T10 自动记忆写入·已登记工作区 W:200,随后条目列表里有 a.md', async () => {
  const tag = uniqueTag(); const base = makeBase(tag);
  const W = path.join(base, 'ws'); fs.mkdirSync(W);
  const hash = oldName(W);
  try {
    await register(W);
    const put = await memEntryPut('a.md', W, 'x');
    expect(put.status, `写入应 200(实际 ${put.status}:${put.text.slice(0, 200)})`).toBe(200);
    const list = await memEntriesGet(W);
    expect(list.status).toBe(200);
    expect(list.text, '条目列表里应有 a.md').toContain('a.md');
    expect(fs.readFileSync(path.join(projectsRoot(), hash, 'memory', 'a.md'), 'utf8').trimEnd(), '落盘内容').toBe('x');
  } finally { cleanup({ base, hashes: [hash] }); }
});

test('T11 自动记忆列表:cwd=H/sub(合规未登记)200 且 entries 为空;cwd=O 403', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag); const hsub = `sub-r243-${tag}`;
  try {
    const H = homeEntry('dir', hsub);
    const ok = await memEntriesGet(H);
    expect(ok.status, `H/sub 应 200(实际 ${ok.status}:${ok.text.slice(0, 200)})`).toBe(200);
    expect(ok.body.entries, 'entries 应为空数组').toEqual([]);
    const bad = await memEntriesGet(O);
    expect(rejectInfo(bad, 403, MSG.oob, [O, base])).toBe('');
  } finally { cleanup({ base, homeNames: [hsub] }); }
});

test('T12 记忆文件写入·local 层 cwd=H/lnk:403,O 下不出现 CLAUDE.local.md', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag); const lnk = `lnk-r243-${tag}`;
  try {
    const L = homeEntry('link', lnk, O);
    const before = snapshot(O);
    const res = await memPut('local', L, 'x');
    expect(rejectInfo(res, 403, LINK_OR_OOB, [O, base])).toBe('');
    expect(fs.existsSync(path.join(O, 'CLAUDE.local.md')), 'O 下不应出现 CLAUDE.local.md').toBe(false);
    expect(snapshot(O)).toEqual(before);
  } finally { cleanup({ base, homeNames: [lnk] }); }
});

test('T13 记忆文件·project 层 W6(CLAUDE.md 与 .claude 都指向外部):PUT 与 GET 都 403 链接越界,O/t.md 不变', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag);
  const W6 = path.join(base, 'w6'); fs.mkdirSync(W6);
  fs.symlinkSync(path.join(O, 't.md'), path.join(W6, 'CLAUDE.md')); fs.symlinkSync(path.join(O, 'dc'), path.join(W6, '.claude'));
  try {
    await register(W6);
    const before = snapshot(O);
    const put = await memPut('project', W6, 'x');
    expect(rejectInfo(put, 403, MSG.link, [O, base]), 'PUT').toBe('');
    expect(fs.readFileSync(path.join(O, 't.md'), 'utf8'), 'O/t.md 内容不变').toBe(`ORIGINAL-${tag}`);
    const get = await memGet('project', W6);
    expect(rejectInfo(get, 403, MSG.link, [O, base]), 'GET').toBe('');
    expect(snapshot(O)).toEqual(before);
  } finally { cleanup({ base, hashes: [oldName(W6)] }); }
});

test('T14 记忆文件·project 层 W5(CLAUDE.md 是指向同目录 AGENTS.md 的内部链接):PUT 200,AGENTS.md 内容变为 x', async () => {
  const tag = uniqueTag(); const base = makeBase(tag);
  const W5 = path.join(base, 'w5'); fs.mkdirSync(W5);
  fs.writeFileSync(path.join(W5, 'AGENTS.md'), 'orig'); fs.symlinkSync('AGENTS.md', path.join(W5, 'CLAUDE.md'));
  try {
    await register(W5);
    const put = await memPut('project', W5, 'x');
    expect(put.status, `PUT 应 200(实际 ${put.status}:${put.text.slice(0, 200)})`).toBe(200);
    expect(fs.readFileSync(path.join(W5, 'AGENTS.md'), 'utf8').trimEnd(), 'AGENTS.md 内容').toBe('x');
    expect(fs.lstatSync(path.join(W5, 'CLAUDE.md')).isSymbolicLink(), 'CLAUDE.md 仍是链接').toBe(true);
  } finally { cleanup({ base, hashes: [oldName(W5)] }); }
});
