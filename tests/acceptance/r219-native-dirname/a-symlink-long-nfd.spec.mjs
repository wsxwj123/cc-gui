// 行为清单 1 3 4 5(符号链接添加与列表、符号链接记忆面板、超长路径、分解字符)。
// 接口文件:.devflow/r219-native-dirname-接口.md。目录名一律按接口文件「目录名规则」在 helpers/nname.mjs 里自算。
// 这四条在当前代码(后端按旧算法只做第 3 步)上应因断言失败而红(复现)。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { nameOf, nameOfReal, oldName, COMBINING_ACUTE } from './helpers/nname.mjs';
import {
  addProject, listProjects, listSessions, readMessages, memoryList, api, hasSession, sessionIds,
  makeBase, makeLongStem, cleanup, uniqueTag, seedSession, projectsRoot, qLabel, aLabel,
} from './helpers/env.mjs';

test('T01 符号链接:通过链接添加工作区,登记名与路径按真实目录算,列表只有一条,会话与历史都能读到', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const R = path.join(base, 'real-dir');
  const L = path.join(base, 'link-dir');
  fs.mkdirSync(R);
  fs.symlinkSync(R, L);
  const hashReal = nameOf(R);
  const hashOldLink = oldName(L);
  try {
    expect(hashReal, '夹具自检:符号链接上 N(R) 应与旧(L) 不同').not.toBe(hashOldLink);
    const add = await addProject(L);
    expect(add.status, `添加工作区应 200(实际 ${add.status}:${add.text.slice(0, 200)})`).toBe(200);
    expect(add.body.addedHash, '添加后 addedHash 应是真实目录 R 的 N(R)').toBe(hashReal);
    expect(add.body.addedPath, '添加后 addedPath 应是真实路径 R').toBe(R);
    const metaFile = path.join(projectsRoot(), hashReal, '.cgui-meta.json');
    expect(fs.existsSync(metaFile), `应在 projects/N(R)/ 下写登记文件 .cgui-meta.json`).toBe(true);
    expect(JSON.parse(fs.readFileSync(metaFile, 'utf8')).cwd, '.cgui-meta.json 的 cwd 应是真实路径 R').toBe(R);
    expect(fs.existsSync(path.join(projectsRoot(), hashOldLink)), '不应建 projects/旧(L)/').toBe(false);

    const seeded = seedSession(hashReal, R, tag);
    const projects = await listProjects();
    expect(projects.status).toBe(200);
    const mine = projects.body.filter((p) => p.hash === hashReal || p.path === R || p.path === L || p.hash === hashOldLink);
    expect(mine.length, `工作区列表里这个工作区应只有 1 条(实际 ${JSON.stringify(mine)})`).toBe(1);
    expect(mine[0].hash).toBe(hashReal);
    expect(mine[0].path).toBe(R);
    expect(mine[0].sessionCount, '会话数应为 1').toBe(1);

    const sessions = await listSessions(hashReal);
    expect(sessions.status).toBe(200);
    expect(sessionIds(sessions.body), '会话列表应列出这条会话').toEqual([seeded.sid]);
    const msgs = await readMessages(seeded.sid, hashReal);
    expect(msgs.status, '读历史应 200').toBe(200);
    expect(msgs.body.messages.map((m) => m.type), '历史应有完整的一问一答').toEqual(['user', 'turn']);
    expect(msgs.body.messages[0].text).toBe(qLabel(tag));
    expect(msgs.body.messages[1].text).toEqual([aLabel(tag)]);
  } finally {
    cleanup(base, [hashReal, hashOldLink]);
  }
});

test('T03 符号链接:记忆面板用链接路径与真实路径得到同一个记忆目录,写入也落进这个目录', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const R = path.join(base, 'real-dir');
  const L = path.join(base, 'link-dir');
  fs.mkdirSync(R);
  fs.symlinkSync(R, L);
  const hashReal = nameOf(R);
  const hashOldLink = oldName(L);
  const memDir = path.join(projectsRoot(), hashReal, 'memory');
  try {
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, 'foo.md'), '---\nname: foo\ndescription: r219 foo\ntype: reference\n---\nR219-FOO-BODY\n');
    const viaLink = await memoryList(L);
    const viaReal = await memoryList(R);
    expect(viaLink.status).toBe(200);
    expect(viaReal.status).toBe(200);
    expect(viaLink.body.dir, 'cwd=链接路径时 dir 应是 projects/N(R)/memory').toBe(memDir);
    expect(viaReal.body.dir, 'cwd=真实路径时 dir 应是 projects/N(R)/memory').toBe(memDir);
    expect(viaLink.text, '链接路径应列出放在那里的条目 foo.md').toContain('foo.md');
    expect(viaReal.text, '真实路径应列出放在那里的条目 foo.md').toContain('foo.md');

    const put = await api('PUT', '/api/memory/entries/x.md', { cwd: L, content: '---\nname: x\ndescription: r219 x\ntype: reference\n---\nR219-X-BODY\n' });
    expect(put.status, `以链接路径写入应 200(实际 ${put.status}:${put.text.slice(0, 200)})`).toBe(200);
    expect(fs.existsSync(path.join(memDir, 'x.md')), '应写进 projects/N(R)/memory/x.md').toBe(true);
    expect(fs.readFileSync(path.join(memDir, 'x.md'), 'utf8')).toContain('R219-X-BODY');
    expect(fs.existsSync(path.join(projectsRoot(), hashOldLink, 'memory', 'x.md')), '不应写进 projects/旧(L)/memory/').toBe(false);
  } finally {
    cleanup(base, [hashReal, hashOldLink]);
  }
});

test('T04 超长路径:换算后超过 200 字符的工作目录,登记名取前 200 字符加校验码,登记后会话与历史都能读到', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const P = path.join(makeLongStem(base), `leaf-${tag}`);
  fs.mkdirSync(P);
  const hashNew = nameOfReal(P);
  const hashOld = oldName(P);
  try {
    expect(hashOld.length, '夹具自检:换算后应超过 200 字符').toBeGreaterThan(200);
    expect(hashNew.length, '夹具自检:N(P) 应为前 200 字符 + - + 校验码').toBeLessThanOrEqual(207);
    const add = await addProject(P);
    expect(add.status, `添加应 200(实际 ${add.status}:${add.text.slice(0, 200)})`).toBe(200);
    expect(add.body.addedHash, `addedHash 应是前 200 字符加校验码(${hashNew.length} 字符),不是不截断的长名(${hashOld.length} 字符)`).toBe(hashNew);
    expect(add.body.addedHash.length).toBeLessThanOrEqual(207);
    expect(add.body.addedPath).toBe(P);
    const seeded = seedSession(hashNew, P, tag);
    const sessions = await listSessions(hashNew);
    expect(sessions.status).toBe(200);
    expect(sessionIds(sessions.body), '会话列表应列出这条会话').toEqual([seeded.sid]);
    const msgs = await readMessages(seeded.sid, hashNew);
    expect(msgs.status).toBe(200);
    expect(msgs.body.messages.map((m) => m.type), '读历史应有内容').toEqual(['user', 'turn']);
    expect(msgs.body.messages[0].text).toBe(qLabel(tag));
  } finally {
    cleanup(base, [hashNew, hashOld.length <= 255 ? hashOld : '']);
  }
});

test('T05 分解字符:目录名含 e + 组合重音符,用分解形式与合成形式的路径添加,登记名都按合成形式换算', async () => {
  test.skip(process.platform !== 'darwin', '合成形式统一只在 macOS 上做(接口文件第 2 步)');
  const tag = uniqueTag();
  const base = makeBase(tag);
  const decomposedName = `caf${'e'}${COMBINING_ACUTE}-${tag}`;
  const D = path.join(base, decomposedName);
  const C = path.join(base, decomposedName.normalize('NFC'));
  fs.mkdirSync(D);
  const hashNew = nameOfReal(D);
  const hashOld = oldName(D);
  try {
    expect(C, '夹具自检:合成形式的路径与分解形式的路径字符串不同').not.toBe(D);
    expect(hashNew, '夹具自检:N 应与旧不同(旧把 e 留下)').not.toBe(hashOld);
    expect(hashNew, '夹具自检:N 把合成后的 é 换成 -').toContain('-caf--');
    const addDec = await addProject(D);
    expect(addDec.status, `分解形式路径添加应 200(实际 ${addDec.status}:${addDec.text.slice(0, 200)})`).toBe(200);
    expect(addDec.body.addedHash, '分解形式路径:addedHash 应按合成形式换算').toBe(hashNew);
    expect(addDec.body.addedPath, '分解形式路径:addedPath 应是合成形式').toBe(D.normalize('NFC'));
    const addCom = await addProject(C);
    expect(addCom.status, `合成形式路径添加应 200(实际 ${addCom.status}:${addCom.text.slice(0, 200)})`).toBe(200);
    expect(addCom.body.addedHash, '合成形式路径:addedHash 应按合成形式换算').toBe(hashNew);
    const seeded = seedSession(hashNew, D, tag);
    const sessions = await listSessions(hashNew);
    expect(sessions.status).toBe(200);
    expect(sessionIds(sessions.body), '会话列表应列出这条会话').toEqual([seeded.sid]);
    expect(hasSession((await listSessions(hashOld)).body, seeded.sid), '旧名下不应出现这条会话').toBe(false);
  } finally {
    cleanup(base, [hashNew, hashOld]);
  }
});
