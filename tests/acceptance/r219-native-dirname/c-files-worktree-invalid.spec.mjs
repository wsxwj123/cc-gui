// 行为清单 10 11 12 14(文件浏览放行、守卫不变、工作树 projectHash、非法输入不变)。
// T10 T12 在当前代码上应因断言失败而红(复现);T11 T14 应当是绿。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, expect } from '@playwright/test';
import { nameOf, nameOfReal, oldName } from './helpers/nname.mjs';
import {
  addProject, api, makeBase, makeLongStem, cleanup, uniqueTag, projectsRoot, homeDir,
} from './helpers/env.mjs';
import { pretrustWorkspace } from '../pretrust.mjs';

const filesList = (p) => api('GET', `/api/files/list?path=${encodeURIComponent(p)}`);

test('T10 文件浏览·超长工作区:按完整目录名比较,N(P) 在 projects 下才放行,只前 200 字符相同的目录与只有不截断长名的目录都 403', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const stem = makeLongStem(base);
  const P = path.join(stem, `leaf-a-${tag}`);
  const P2 = path.join(stem, `leaf-b-${tag}`);
  const P3 = path.join(stem, `leaf-c-${tag}`);
  for (const d of [P, P2, P3]) fs.mkdirSync(d);
  const hashP = nameOfReal(P);
  const hashP2 = nameOfReal(P2);
  const hashP3 = nameOfReal(P3);
  const oldP3 = oldName(P3);
  try {
    expect(oldName(P).length, '夹具自检:换算后超过 200 字符').toBeGreaterThan(200);
    expect(oldP3.length, '夹具自检:不截断的长名不超过文件名上限 255').toBeLessThanOrEqual(255);
    expect(oldName(P2).slice(0, 200), '夹具自检:P2 换算后前 200 字符与 P 相同').toBe(oldName(P).slice(0, 200));
    expect(hashP2, '夹具自检:P2 与 P 的 N 不同').not.toBe(hashP);
    expect(hashP3).not.toBe(oldP3);
    fs.mkdirSync(path.join(projectsRoot(), hashP));
    fs.mkdirSync(path.join(projectsRoot(), oldP3));
    const okP = await filesList(P);
    expect(okP.status, `projects 下有 N(P) 时 P 应放行 200(实际 ${okP.status}:${okP.text.slice(0, 160)})`).toBe(200);
    const sibling = await filesList(P2);
    expect(sibling.status, `只有前 200 字符与 P 相同的 P2(projects 下没有它的目录)应 403(实际 ${sibling.status}:${sibling.text.slice(0, 160)})`).toBe(403);
    const onlyOld = await filesList(P3);
    expect(onlyOld.status, `projects 下只有旧(P3) 不截断长名目录、没有 N(P3) 时,P3 应 403(实际 ${onlyOld.status}:${onlyOld.text.slice(0, 160)})`).toBe(403);
  } finally {
    cleanup(base, [hashP, hashP2, hashP3, oldP3]);
  }
});

test('T11 文件浏览·守卫不变:projects 下有名为 - 的目录时 /etc 仍 403;工作区内指向工作区外的符号链接仍 403', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const W = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(W);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(W, 'out'));
  const hashW = oldName(W);
  const dashDir = path.join(projectsRoot(), '-');
  const dashPreexisted = fs.existsSync(dashDir);
  try {
    fs.mkdirSync(dashDir, { recursive: true });
    fs.mkdirSync(path.join(projectsRoot(), hashW));
    const etc = await filesList('/etc');
    expect(etc.status, `projects 下有 - 目录时 /etc 仍应 403(实际 ${etc.status}:${etc.text.slice(0, 160)})`).toBe(403);
    expect((await filesList(W)).status, '对照:工作区本身应放行 200').toBe(200);
    const viaLink = await filesList(path.join(W, 'out'));
    expect(viaLink.status, `经符号链接指向工作区外应 403(实际 ${viaLink.status}:${viaLink.text.slice(0, 160)})`).toBe(403);
    expect(viaLink.body.error, '拒绝文案不变').toContain('路径经符号链接指向工作区外,已拒绝');
  } finally {
    cleanup(base, [hashW, dashPreexisted ? '' : '-']);
  }
});

function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=r219', '-c', 'user.email=r219@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
}

test('T12 工作树:列表里每个工作树与新建工作树的响应都带 projectHash = N(路径)', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const repo = path.join(base, `repo-${tag}`);
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'r219\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-q', '-m', 'init']);
  pretrustWorkspace(homeDir(), repo); // r249c:仓库登记为已信任(新建工作树要求),否则 POST /api/worktree 被 403 挡下
  const hashes = [nameOf(repo)];
  try {
    const add = await addProject(repo);
    expect(add.status, `添加仓库为工作区应 200(实际 ${add.status}:${add.text.slice(0, 200)})`).toBe(200);
    const before = await api('GET', `/api/worktree?cwd=${encodeURIComponent(repo)}`);
    expect(before.status, `列工作树应 200(实际 ${before.status}:${before.text.slice(0, 200)})`).toBe(200);
    expect(before.body.trees.length, '夹具自检:至少有主工作树').toBeGreaterThanOrEqual(1);
    expect(before.body.trees.map((t) => t.projectHash), '每个 trees[] 的 projectHash 应等于 N(tree.path)').toEqual(before.body.trees.map((t) => nameOf(t.path)));

    const name = `wt-${tag}`;
    const created = await api('POST', '/api/worktree', { cwd: repo, name });
    expect(created.status, `新建工作树应 200(实际 ${created.status}:${created.text.slice(0, 300)})`).toBe(200);
    expect(created.body.path, '新建在仓库旁的 <仓库名>-worktrees/<name>').toBe(path.join(base, `repo-${tag}-worktrees`, name));
    hashes.push(nameOf(created.body.path));
    expect(created.body.projectHash, 'POST 响应的 projectHash 应等于 N(path)').toBe(nameOf(created.body.path));
    const after = await api('GET', `/api/worktree?cwd=${encodeURIComponent(repo)}`);
    expect(after.body.trees.length, '新建后列表多出一个工作树').toBe(before.body.trees.length + 1);
    expect(after.body.trees.map((t) => t.projectHash)).toEqual(after.body.trees.map((t) => nameOf(t.path)));
  } finally {
    cleanup(base, hashes);
  }
});

test('T14 非法输入不变:非绝对路径 400、不存在返回 needsCreate、非法会话列表名 400、记忆接口的空 cwd 400 不变、. / 相对 / 重复参数自 r243 起一律 400', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const missing = path.join(base, 'not-created');
  try {
    const rel = await addProject('relative/path');
    expect(rel.status).toBe(400);
    expect(rel.body, '非绝对路径的文案不变').toEqual({ error: '工作区路径必须是绝对路径或 ~/ 开头' });

    const need = await addProject(`${missing}/`);
    expect(need.body.needsCreate, '不存在且没带 _createDir 应返回 needsCreate').toBe(true);
    expect(need.body.addedPath, 'addedPath 为输入去掉末尾斜杠').toBe(missing);
    expect(fs.existsSync(missing), '不应建出目录').toBe(false);
    expect(fs.existsSync(path.join(projectsRoot(), oldName(missing))), '不应登记').toBe(false);

    for (const bad of ['a%2Fb', '%2E%2E%2Fetc', 'x%00y']) {
      const r = await api('GET', `/api/projects/${bad}/sessions`);
      expect(r.status, `非法名 ${bad} 应 400`).toBe(400);
      expect(r.body, `非法名 ${bad} 的文案不变`).toEqual({ error: 'invalid hash' });
    }

    const empty = await api('GET', '/api/memory/entries?cwd=');
    expect(empty.status, '空 cwd 应 400').toBe(400);
    expect(empty.body, '空 cwd 的文案不变').toEqual({ error: 'cwd 必填' });
    // r243(2026-12-16 主会话定案):工作目录统一过路径门禁,相对路径与非字符串的 cwd 改为不合法回 400、不回目录;
    // 原来按旧规则换算出的目录(如 projects/-/memory)不对应任何工作区,界面的记忆面板只传工作区的绝对路径。
    const dot = await api('GET', '/api/memory/entries?cwd=.');
    expect([dot.status, dot.body.dir], 'cwd=. 自 r243 起回 400').toEqual([400, undefined]);
    const relative = await api('GET', '/api/memory/entries?cwd=rel/dir');
    expect([relative.status, relative.body.dir], '相对路径自 r243 起回 400').toEqual([400, undefined]);
    const dup = await api('GET', '/api/memory/entries?cwd=a&cwd=b');
    expect([dup.status, dup.body.dir], '重复参数 cwd=a&cwd=b(数组,不是字符串)自 r243 起回 400').toEqual([400, undefined]);
  } finally {
    cleanup(base, []);
  }
});
