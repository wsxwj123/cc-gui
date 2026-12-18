// 行为清单 15–22:项目钩子、内置终端、远程控制、git、斜杠命令。23–25 只能在 Windows 真机验证,21 需要局域网来源(见报告)。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { test, expect } from '@playwright/test';
import {
  MSG, homeDir, oldName, makeBase, makeOutside, snapshot, register, cleanup, uniqueTag, homeEntry, projectsRoot,
  api, rejectInfo, git, seedSession, openWs, termOpen, termClose, addProject, callsLog,
} from './helpers/env.mjs';
import { pretrustWorkspace } from '../pretrust.mjs';

const HOOKS = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo r243' }] }] };

test('T15 项目钩子写入:W6(.claude 指向外部)400 链接越界,O/dc 下不出现 settings.json;cwd=H/lnk 400 path outside $HOME', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag); const lnk = `lnk-r243-${tag}`;
  const W6 = path.join(base, 'w6'); fs.mkdirSync(W6);
  fs.symlinkSync(path.join(O, 'dc'), path.join(W6, '.claude'));
  try {
    await register(W6);
    const before = snapshot(O);
    const a = await api('PUT', '/api/project-hooks', { cwd: W6, hooks: HOOKS });
    expect(rejectInfo(a, 400, MSG.link, [O, base]), 'cwd=W6').toBe('');
    expect(fs.existsSync(path.join(O, 'dc', 'settings.json')), 'O/dc 下不应出现 settings.json').toBe(false);
    const L = homeEntry('link', lnk, O);
    const b = await api('PUT', '/api/project-hooks', { cwd: L, hooks: HOOKS });
    expect(rejectInfo(b, 400, 'path outside $HOME', [O, base]), 'cwd=H/lnk').toBe('');
    expect(snapshot(O)).toEqual(before);
  } finally { cleanup({ base, homeNames: [lnk], hashes: [oldName(W6)] }); }
});

test('T16 内置终端·已登记工作区内指向外部的链接:term-error TERM_FORBIDDEN_CWD 带链接越界文案,无 term-opened', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag);
  const W = path.join(base, 'ws'); fs.mkdirSync(W); fs.symlinkSync(O, path.join(W, 'lnk'));
  const ws = await openWs();
  try {
    await register(W);
    const id = `r243_t16_${tag}`;
    const r = await termOpen(ws, id, path.join(W, 'lnk'));
    expect(r.opened, '不应出现 term-opened').toBeNull();
    expect(r.error && r.error.code, `应有 term-error(实际 ${JSON.stringify(r.all)})`).toBe('TERM_FORBIDDEN_CWD');
    expect(JSON.stringify(r.error), '带链接越界文案').toContain(MSG.link);
    expect(JSON.stringify(r.error), '不回显路径').not.toContain(base);
  } finally { ws.close(); cleanup({ base, hashes: [oldName(W)] }); }
});

test('T17 内置终端·登记家目录后:H/lnk(指向外部)TERM_FORBIDDEN_CWD;按链接路径登记的 R 可打开', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag); const lnk = `lnk-r243-${tag}`;
  const W2 = path.join(base, 'w2'); fs.mkdirSync(W2);
  const R = path.join(base, 'r-link'); fs.symlinkSync(W2, R);
  const hashH = oldName(homeDir()); const hashR = oldName(R);
  const hPreexisted = fs.existsSync(path.join(projectsRoot(), hashH));
  const ws = await openWs(); let opened = null;
  try {
    const L = homeEntry('link', lnk, O);
    const regH = await addProject(homeDir());
    expect(regH.status, `夹具自检:登记家目录应 200(实际 ${regH.status}:${regH.text.slice(0, 200)})`).toBe(200);
    fs.mkdirSync(path.join(projectsRoot(), hashR), { recursive: true });
    seedSession(hashR, R, tag);
    const bad = await termOpen(ws, `r243_t17a_${tag}`, L);
    expect(bad.opened, 'H/lnk 不应出现 term-opened').toBeNull();
    expect(bad.error && bad.error.code, `H/lnk 应 term-error(实际 ${JSON.stringify(bad.all)})`).toBe('TERM_FORBIDDEN_CWD');
    const good = await termOpen(ws, `r243_t17b_${tag}`, R);
    opened = good.opened;
    expect(good.error, `R 不应报错(实际 ${JSON.stringify(good.error)})`).toBeNull();
    expect(good.opened, 'R 应 term-opened').not.toBeNull();
  } finally {
    await termClose(ws, opened); ws.close();
    cleanup({ base, homeNames: [lnk], hashes: [hashR, hPreexisted ? '' : hashH] });
  }
});

test('T18a 内置终端·cwd 不存在:TERM_INVALID_CWD「cwd 不存在或不可访问」', async () => {
  const tag = uniqueTag(); const base = makeBase(tag);
  const W = path.join(base, 'ws'); fs.mkdirSync(W);
  const ws = await openWs();
  try {
    await register(W);
    const r = await termOpen(ws, `r243_t18a_${tag}`, path.join(W, 'nope'));
    expect(r.opened).toBeNull();
    expect(r.error && r.error.code, `实际 ${JSON.stringify(r.all)}`).toBe('TERM_INVALID_CWD');
    expect(JSON.stringify(r.error)).toContain('cwd 不存在或不可访问');
  } finally { ws.close(); cleanup({ base, hashes: [oldName(W)] }); }
});

test('T18b 内置终端·cwd 是普通文件:TERM_INVALID_CWD「cwd 不是目录」', async () => {
  const tag = uniqueTag(); const base = makeBase(tag);
  const W = path.join(base, 'ws'); fs.mkdirSync(W); fs.writeFileSync(path.join(W, 'f.txt'), 'f');
  const ws = await openWs();
  try {
    await register(W);
    const r = await termOpen(ws, `r243_t18b_${tag}`, path.join(W, 'f.txt'));
    expect(r.opened).toBeNull();
    expect(r.error && r.error.code, `实际 ${JSON.stringify(r.all)}`).toBe('TERM_INVALID_CWD');
    expect(JSON.stringify(r.error)).toContain('cwd 不是目录');
  } finally { ws.close(); cleanup({ base, hashes: [oldName(W)] }); }
});

test('T19 远程控制:cwd=W/lnk 400 链接越界或越界文案,不起进程', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag);
  const W = path.join(base, 'ws'); fs.mkdirSync(W); fs.symlinkSync(O, path.join(W, 'lnk'));
  // r249c:远程控制先查命令行里的信任记录(排在路径检查之前);工作区与链接指向的目录都登记为已信任,用例才测得到原本的路径拒绝
  pretrustWorkspace(homeDir(), W); pretrustWorkspace(homeDir(), O);
  try {
    await register(W);
    const before = snapshot(O);
    const res = await api('POST', '/api/remote-control', { sessionId: crypto.randomUUID(), cwd: path.join(W, 'lnk') });
    expect(rejectInfo(res, 400, [MSG.link, MSG.oob], [O, base])).toBe('');
    await new Promise((r) => setTimeout(r, 1000));
    const calls = fs.existsSync(callsLog()) ? fs.readFileSync(callsLog(), 'utf8') : '';
    expect(calls, '假 claude 不应在 O 或 W 下被起过').not.toContain(base);
    expect(snapshot(O)).toEqual(before);
  } finally { cleanup({ base, hashes: [oldName(W)] }); }
});

test('T20 git 状态:cwd=W/lnk 400 cwd outside $HOME;cwd=W(git 仓库)200', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag);
  const W = path.join(base, 'ws'); fs.mkdirSync(W); fs.symlinkSync(O, path.join(W, 'lnk'));
  git(W, ['init', '-q']);
  try {
    await register(W);
    const before = snapshot(O);
    const bad = await api('GET', `/api/git/status?cwd=${encodeURIComponent(path.join(W, 'lnk'))}`);
    expect(rejectInfo(bad, 400, 'cwd outside $HOME', [O, base])).toBe('');
    const ok = await api('GET', `/api/git/status?cwd=${encodeURIComponent(W)}`);
    expect(ok.status, `cwd=W 应 200(实际 ${ok.status}:${ok.text.slice(0, 200)})`).toBe(200);
    expect(snapshot(O)).toEqual(before);
  } finally { cleanup({ base, hashes: [oldName(W)] }); }
});

test('T22 斜杠命令:cwd=W/lnk 200,带 error「工作区路径不可用,已按中立目录读取」', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag);
  const W = path.join(base, 'ws'); fs.mkdirSync(W); fs.symlinkSync(O, path.join(W, 'lnk'));
  try {
    await register(W);
    const res = await api('GET', `/api/slash-commands?cwd=${encodeURIComponent(path.join(W, 'lnk'))}`);
    expect(res.status, `实际 ${res.status}:${res.text.slice(0, 200)}`).toBe(200);
    expect(res.body && res.body.error).toBe(MSG.slash);
  } finally { cleanup({ base, hashes: [oldName(W)] }); }
});
