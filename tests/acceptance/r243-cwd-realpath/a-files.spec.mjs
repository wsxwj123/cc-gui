// 行为清单 1–7:文件浏览按真实路径判定。每条 400/403 都同时断言外部目录 O 的内容没变、没有新文件。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  MSG, homeDir, oldName, makeBase, makeOutside, snapshot, register, cleanup, uniqueTag, homeEntry,
  filesList, filesSearch, collectNames, rejectInfo, listProjects, seedSession, projectsRoot,
} from './helpers/env.mjs';

test('T01 文件浏览·家目录内指向家目录外的链接:列目录 403 链接越界文案,O 不变', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag);
  const lnk = `lnk-r243-${tag}`;
  try {
    const L = homeEntry('link', lnk, O);
    const before = snapshot(O);
    const res = await filesList(L);
    expect(rejectInfo(res, 403, MSG.link, [O, base])).toBe('');
    expect(snapshot(O), 'O 里没有新文件、内容没变').toEqual(before);
  } finally { cleanup({ base, homeNames: [lnk] }); }
});

test('T02 文件浏览·已登记工作区内指向工作区外的链接:W/lnk 列目录 403 链接越界文案,O 不变', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag);
  const W = path.join(base, 'ws'); fs.mkdirSync(W); fs.symlinkSync(O, path.join(W, 'lnk'));
  try {
    await register(W);
    const before = snapshot(O);
    const res = await filesList(path.join(W, 'lnk'));
    expect(rejectInfo(res, 403, MSG.link, [O, base])).toBe('');
    expect(snapshot(O)).toEqual(before);
  } finally { cleanup({ base, hashes: [oldName(W)] }); }
});

test('T03 文件浏览·按链接路径登记的工作区 R:R 与 R/子目录 都 200,列出 W2 的内容', async () => {
  const tag = uniqueTag(); const base = makeBase(tag);
  const W2 = path.join(base, 'w2'); fs.mkdirSync(path.join(W2, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(W2, `w2-file-${tag}.txt`), 'w2');
  fs.writeFileSync(path.join(W2, 'sub', `w2-sub-file-${tag}.txt`), 'w2s');
  const R = path.join(base, 'r-link'); fs.symlinkSync(W2, R);
  const hashR = oldName(R);
  try {
    seedSession(hashR, R, tag); // 旧版登记方式:projects/<R 的旧名>/ 下有会话记录
    const proj = await listProjects();
    expect(proj.body.some((p) => p.path === R), `夹具自检:R 应出现在工作区列表(实际 ${proj.text.slice(0, 200)})`).toBe(true);
    const top = await filesList(R);
    expect(top.status, `列 R 应 200(实际 ${top.status}:${top.text.slice(0, 200)})`).toBe(200);
    expect(collectNames(top.body)).toEqual(expect.arrayContaining(['sub', `w2-file-${tag}.txt`]));
    const sub = await filesList(path.join(R, 'sub'));
    expect(sub.status, `列 R/sub 应 200(实际 ${sub.status}:${sub.text.slice(0, 200)})`).toBe(200);
    expect(collectNames(sub.body)).toContain(`w2-sub-file-${tag}.txt`);
  } finally { cleanup({ base, hashes: [hashR] }); }
});

test('T04 文件浏览·普通子目录:H/sub 与 W/sub 都 200', async () => {
  const tag = uniqueTag(); const base = makeBase(tag);
  const W = path.join(base, 'ws'); fs.mkdirSync(path.join(W, 'sub'), { recursive: true });
  const hsub = `sub-r243-${tag}`;
  try {
    await register(W);
    const H = homeEntry('dir', hsub);
    const a = await filesList(H);
    expect(a.status, `H/sub 应 200(实际 ${a.status}:${a.text.slice(0, 200)})`).toBe(200);
    const b = await filesList(path.join(W, 'sub'));
    expect(b.status, `W/sub 应 200(实际 ${b.status}:${b.text.slice(0, 200)})`).toBe(200);
  } finally { cleanup({ base, homeNames: [hsub], hashes: [oldName(W)] }); }
});

test('T05 文件浏览·工作区根可列(含 lnkdir 条目),但进入 W/lnkdir 403', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag);
  const W = path.join(base, 'ws'); fs.mkdirSync(path.join(W, 'sub'), { recursive: true });
  fs.symlinkSync(O, path.join(W, 'lnk')); fs.symlinkSync(O, path.join(W, 'lnkdir'));
  try {
    await register(W);
    const before = snapshot(O);
    const top = await filesList(W);
    expect(top.status, `列 W 应 200(实际 ${top.status}:${top.text.slice(0, 200)})`).toBe(200);
    expect(collectNames(top.body)).toContain('lnkdir');
    const into = await filesList(path.join(W, 'lnkdir'));
    expect(rejectInfo(into, 403, MSG.link, [O, base])).toBe('');
    expect(snapshot(O)).toEqual(before);
  } finally { cleanup({ base, hashes: [oldName(W)] }); }
});

test('T06 文件搜索:cwd=W、q 为空时结果含 lnkdir,不含 O 里任何文件', async () => {
  const tag = uniqueTag(); const base = makeBase(tag); const O = makeOutside(base, tag);
  const W = path.join(base, 'ws'); fs.mkdirSync(path.join(W, 'sub'), { recursive: true });
  fs.symlinkSync(O, path.join(W, 'lnk')); fs.symlinkSync(O, path.join(W, 'lnkdir'));
  try {
    await register(W);
    const res = await filesSearch(W, '');
    expect(res.status, `搜索应 200(实际 ${res.status}:${res.text.slice(0, 200)})`).toBe(200);
    expect(res.text, '结果含 lnkdir 这一项').toContain('lnkdir');
    expect(res.text, 'O 根下的文件不应出现').not.toContain(`o-only-${tag}.txt`);
    expect(res.text, 'O/dc 下的文件不应出现').not.toContain(`dc-only-${tag}.txt`);
  } finally { cleanup({ base, hashes: [oldName(W)] }); }
});

test('T07 文件浏览·自指链接:H/loop 列目录 400 无法解析文案,响应体不出现路径', async () => {
  const tag = uniqueTag(); const loop = `loop-r243-${tag}`;
  try {
    const L = homeEntry('link', loop, loop);
    const res = await filesList(L);
    expect(rejectInfo(res, 400, MSG.unresolved, [homeDir(), loop])).toBe('');
    expect(fs.lstatSync(L).isSymbolicLink(), '链接本身没被动过').toBe(true);
  } finally { cleanup({ homeNames: [loop] }); }
});
