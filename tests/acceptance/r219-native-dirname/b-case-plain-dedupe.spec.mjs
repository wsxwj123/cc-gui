// 行为清单 6(拆成 T06a / T06b 两个场景)、7、8、9。
// T06a T06b 在当前代码上应因断言失败而红(复现);T07 T08 T09 应当是绿(普通路径不变 / 去重守卫 / 旧登记)。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { nameOf, oldName } from './helpers/nname.mjs';
import {
  addProject, listProjects, listSessions, memoryList, api, sessionIds,
  makeBase, cleanup, uniqueTag, seedSession, projectsRoot,
} from './helpers/env.mjs';

/** 建 base 下一个名字带大写的真实目录,并确认所在盘不分大小写(分区分大小写时返回 null)。 */
function makeCaseFixture(base, tag) {
  const R = path.join(base, `CaseDir-${tag}`);
  fs.mkdirSync(R);
  const input = path.join(base, `casedir-${tag}`);
  return fs.existsSync(input) && R !== input ? { R, input } : null;
}
const SKIP_CASE = '所在盘区分大小写,「大小写不同的路径指向同一目录」不成立,本条不适用';

test('T06a 大小写不同:用大小写与磁盘不同的路径添加,登记名与路径按磁盘写法', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const fx = makeCaseFixture(base, tag);
  const hashDisk = fx ? nameOf(fx.R) : '';
  const hashInput = fx ? oldName(fx.input) : '';
  try {
    test.skip(!fx, SKIP_CASE);
    expect(hashDisk, '夹具自检:磁盘写法与输入写法算出的名字应只差大小写').not.toBe(hashInput);
    expect(hashDisk.toLowerCase()).toBe(hashInput.toLowerCase());
    const add = await addProject(fx.input);
    expect(add.status, `添加应 200(实际 ${add.status}:${add.text.slice(0, 200)})`).toBe(200);
    expect(add.body.addedHash, 'addedHash 应按磁盘写法(CaseDir 大写 C、D)').toBe(hashDisk);
    expect(add.body.addedPath, 'addedPath 应是磁盘写法的真实路径').toBe(fx.R);
    const names = fs.readdirSync(projectsRoot());
    expect(names.includes(hashDisk), 'projects 下应有磁盘写法的目录').toBe(true);
    expect(names.includes(hashInput), 'projects 下不应有按输入写法(全小写)建的目录').toBe(false);
  } finally {
    cleanup(base, [hashDisk, hashInput]);
  }
});

test('T06b 大小写不同:projects 下已有按输入写法建的目录时沿用它的拼写,列表只有一条,添加后不再隐藏', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const fx = makeCaseFixture(base, tag);
  const hashDisk = fx ? nameOf(fx.R) : '';
  const hashInput = fx ? oldName(fx.input) : '';
  const hiddenBefore = (await api('GET', '/api/prefs/hidden-projects')).body?.hidden ?? [];
  try {
    test.skip(!fx, SKIP_CASE);
    const seeded = seedSession(hashInput, fx.R, tag);
    const put = await api('PUT', '/api/prefs/hidden-projects', { hidden: [...hiddenBefore, hashInput] });
    expect(put.status, '夹具:写隐藏列表应 200').toBe(200);
    expect((await api('GET', '/api/prefs/hidden-projects')).body.hidden, '夹具自检:添加前该名字在隐藏列表里').toContain(hashInput);
    const add = await addProject(fx.input);
    expect(add.status, `添加应 200(实际 ${add.status}:${add.text.slice(0, 200)})`).toBe(200);
    expect(add.body.addedHash, 'addedHash 应等于 projects 下已有那个目录的拼写(按输入写法建的)').toBe(hashInput);
    expect(add.body.addedPath, 'addedPath 应是磁盘写法的真实路径').toBe(fx.R);
    const projects = await listProjects();
    const mine = projects.body.filter((p) => p.hash.toLowerCase() === hashDisk.toLowerCase());
    expect(mine.length, `列表里这个工作区应只有 1 条(实际 ${JSON.stringify(mine.map((p) => p.hash))})`).toBe(1);
    expect(mine[0].hash).toBe(hashInput);
    expect(mine[0].path).toBe(fx.R);
    expect(mine[0].sessionCount).toBe(1);
    const hiddenAfter = (await api('GET', '/api/prefs/hidden-projects')).body.hidden;
    expect(hiddenAfter.map((h) => h.toLowerCase()), '添加后该工作区不再在隐藏列表里').not.toContain(hashInput.toLowerCase());
    expect(sessionIds((await listSessions(hashInput)).body)).toEqual([seeded.sid]);
  } finally {
    await api('PUT', '/api/prefs/hidden-projects', { hidden: hiddenBefore });
    cleanup(base, [hashDisk, hashInput]);
  }
});

test('T07 普通路径不变:纯英文、含空格、含中文的路径,登记名 / 列表 / 会话列表 / 记忆目录都与旧算法一致', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const dirs = [`plain-${tag}`, `with space-${tag}`, `中文目录-${tag}`].map((n) => path.join(base, n));
  const hashes = dirs.map((d) => oldName(d));
  try {
    for (const [i, p] of dirs.entries()) {
      fs.mkdirSync(p);
      expect(nameOf(p), `夹具自检:普通路径 N 与旧应相同(${p})`).toBe(hashes[i]);
      const add = await addProject(p);
      expect(add.status, `${p} 添加应 200(实际 ${add.status}:${add.text.slice(0, 200)})`).toBe(200);
      expect(add.body.addedHash, `${p} 的 addedHash`).toBe(hashes[i]);
      expect(add.body.addedPath, `${p} 的 addedPath`).toBe(p);
      const seeded = seedSession(hashes[i], p, tag);
      const projects = await listProjects();
      const mine = projects.body.filter((x) => x.hash === hashes[i]);
      expect(mine.length, `${p} 在列表里应只有 1 条`).toBe(1);
      expect(mine[0].path, `${p} 的列表 path`).toBe(p);
      expect(mine[0].sessionCount, `${p} 的 sessionCount`).toBe(1);
      expect(sessionIds((await listSessions(hashes[i])).body), `${p} 的会话列表`).toEqual([seeded.sid]);
      const mem = await memoryList(p);
      expect(mem.status).toBe(200);
      expect(mem.body.dir, `${p} 的记忆目录`).toBe(path.join(projectsRoot(), hashes[i], 'memory'));
    }
  } finally {
    cleanup(base, hashes);
  }
});

test('T08 去重守卫:两个不同目录撞成同一个目录名时,另一个目录的会话不列出、不计数,它被删掉之后仍不出现', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const A = path.join(base, '中文甲');
  const B = path.join(base, '中文乙');
  fs.mkdirSync(A);
  fs.mkdirSync(B);
  const hash = oldName(A);
  try {
    expect(oldName(B), '夹具自检:两个目录换算出同一个名字').toBe(hash);
    expect(nameOf(A)).toBe(hash);
    expect(nameOf(B)).toBe(hash);
    const add = await addProject(A);
    expect(add.status, `添加 A 应 200(实际 ${add.status}:${add.text.slice(0, 200)})`).toBe(200);
    expect(add.body.addedHash).toBe(hash);
    const sessA = seedSession(hash, A, `${tag}a`);
    const sessB = seedSession(hash, B, `${tag}b`);
    const check = async (stage) => {
      expect(sessionIds((await listSessions(hash)).body), `${stage}:会话列表只应有 A 的那条`).toEqual([sessA.sid]);
      const mine = (await listProjects()).body.filter((p) => p.hash === hash);
      expect(mine.length, `${stage}:列表里这个名字只应有 1 条`).toBe(1);
      expect(mine[0].path, `${stage}:列表 path 应是登记的 A`).toBe(A);
      expect(mine[0].sessionCount, `${stage}:sessionCount 不应计入 B 的会话`).toBe(1);
    };
    await check('B 还在');
    fs.rmSync(B, { recursive: true, force: true });
    expect(fs.existsSync(B), '夹具:B 已删').toBe(false);
    await check('B 删掉之后');
    expect(fs.existsSync(sessB.file), 'B 的会话文件原样保留在磁盘上(不被后端动)').toBe(true);
  } finally {
    cleanup(base, [hash]);
  }
});

test('T09 旧登记:projects/旧(L)/ 里只有 .cgui-meta.json 时照常列出,会话列表 200 空数组,旧目录与文件内容不动', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const R = path.join(base, 'real-dir');
  const L = path.join(base, 'link-dir');
  fs.mkdirSync(R);
  fs.symlinkSync(R, L);
  const hashOld = oldName(L);
  const dir = path.join(projectsRoot(), hashOld);
  const metaFile = path.join(dir, '.cgui-meta.json');
  const metaText = `${JSON.stringify({ cwd: L, addedAt: '2026-11-29T00:00:00.000Z' })}\n`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(metaFile, metaText);
    const projects = await listProjects();
    expect(projects.status).toBe(200);
    const mine = projects.body.filter((p) => p.hash === hashOld || p.path === L);
    expect(mine.length, `旧登记应照常列出 1 条(实际 ${JSON.stringify(mine)})`).toBe(1);
    expect(mine[0].hash).toBe(hashOld);
    expect(mine[0].path).toBe(L);
    expect(mine[0].sessionCount).toBe(0);
    const sessions = await listSessions(hashOld);
    expect(sessions.status, '旧名下的会话列表应 200').toBe(200);
    expect(sessions.body).toEqual([]);
    expect(fs.readdirSync(dir), '旧目录里仍只有 .cgui-meta.json').toEqual(['.cgui-meta.json']);
    expect(fs.readFileSync(metaFile, 'utf8'), '.cgui-meta.json 内容不变').toBe(metaText);
  } finally {
    cleanup(base, [hashOld, nameOf(R)]);
  }
});
