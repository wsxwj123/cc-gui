// check-r315-gate-cache: R243-5 registeredRecordOnDisk 进程内有界 LRU 缓存白盒单元测试。
// 覆盖:
//   1. LRU 上限 512 淘汰与命中刷新保活;
//   2. 纯 .jsonl 来源的原地覆写、新增更新会话、删除源文件立即失效与旧缓存清理;
//   3. 冷/热缓存下的高并发读取一致性;
//   4. 符号链接门禁(linkRootVerdict)与 registeredCwdOnDisk 之间的缓存复用、目录删除失效;
//   5. 缺少 addedAt / 坏 JSON / 空目录等不可缓存结果绝不入表且清理旧缓存;
//   6. 统计快照隔离、clearRegisteredRecordCache 重置、自定义 lstatOf 零副作用;
//   7. 多 .jsonl 目录下原地覆写其他既有 .jsonl(较新无 cwd 文件 / 较旧文件跃迁最新)立即失效;
//   8. 大目录(>16 个 .jsonl)缓存命中与前导无 cwd 文件原地覆写即时失效;
//   9. registeredRecordCacheKey 在 win32 下对大小写、尾斜杠与 \\?\ 长路径前缀统一归一。
// 运行: node tests/unit/check-r315-gate-cache.mjs
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const safePath = await import('../../server/utils/safe-path.js');
const {
  checkWorkspacePath,
  projectDirNameOf,
  registeredCwdOnDisk,
  registeredRecordCacheKey,
  clearRegisteredRecordCache,
  getRegisteredRecordCacheStats,
} = safePath;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonlLine = (obj) => `${JSON.stringify(obj)}\n`;

describe('R243-5 registeredRecordOnDisk 白盒缓存边界测试', () => {
  const tmpDirs = [];
  after(async () => {
    clearRegisteredRecordCache();
    for (const d of tmpDirs) {
      try { await fsp.rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });

  function mkEnv(prefix) {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tmpDirs.push(tmp);
    const home = path.join(tmp, 'home');
    const projectsDir = path.join(home, '.claude', 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    return { tmp, home, projectsDir };
  }

  it('1. LRU 上限 512 淘汰: 满额后刷新最旧项保活，新增第 513 项精确淘汰真正最旧的条目', async () => {
    clearRegisteredRecordCache();
    const initStats = getRegisteredRecordCacheStats();
    assert.deepEqual(initStats, { hits: 0, misses: 0, size: 0, maxSize: 512 });

    const { tmp, home, projectsDir } = mkEnv('r315-lru-');
    const total = initStats.maxSize + 1; // 513
    const workspaces = [];
    const now = Date.now();
    for (let i = 0; i < total; i++) {
      const ws = path.join(tmp, `ws-${i}`);
      fs.mkdirSync(ws, { recursive: true });
      const regDir = path.join(projectsDir, projectDirNameOf(ws));
      fs.mkdirSync(regDir, { recursive: true });
      fs.writeFileSync(path.join(regDir, '.cgui-meta.json'), JSON.stringify({ cwd: ws, addedAt: now }));
      workspaces.push(ws);
    }

    // 填满前 512 个条目(ws-0 .. ws-511)
    for (let i = 0; i < initStats.maxSize; i++) {
      const r = await checkWorkspacePath(workspaces[i], { home, projectsDir });
      assert.equal(r.ok, true);
    }
    const fullStats = getRegisteredRecordCacheStats();
    assert.equal(fullStats.size, 512);
    assert.equal(fullStats.misses, 512);
    assert.equal(fullStats.hits, 0);

    // 再次访问 ws-0 将其刷新为最近使用,此时 ws-1 成为最旧条目
    assert.equal((await checkWorkspacePath(workspaces[0], { home, projectsDir })).ok, true);
    const afterTouch0 = getRegisteredRecordCacheStats();
    assert.equal(afterTouch0.hits, 1);
    assert.equal(afterTouch0.misses, 512);
    assert.equal(afterTouch0.size, 512);

    // 写入第 513 个工作区 ws-512,应淘汰 ws-1 而非 ws-0
    assert.equal((await checkWorkspacePath(workspaces[512], { home, projectsDir })).ok, true);
    const after513 = getRegisteredRecordCacheStats();
    assert.equal(after513.size, 512, '缓存条目数不得超过 maxSize=512');
    assert.equal(after513.misses, 513);
    assert.equal(after513.hits, 1);

    // 验证 ws-0 仍在缓存中(命中)
    assert.equal((await checkWorkspacePath(workspaces[0], { home, projectsDir })).ok, true);
    const afterCheck0 = getRegisteredRecordCacheStats();
    assert.equal(afterCheck0.hits, 2, 'ws-0 被刷新保活,应继续命中缓存');
    assert.equal(afterCheck0.misses, 513);

    // 验证 ws-1 已被淘汰(未命中并回填,容量仍为 512)
    assert.equal((await checkWorkspacePath(workspaces[1], { home, projectsDir })).ok, true);
    const afterCheck1 = getRegisteredRecordCacheStats();
    assert.equal(afterCheck1.hits, 2, 'ws-1 应已被 LRU 淘汰,不应命中');
    assert.equal(afterCheck1.misses, 514);
    assert.equal(afterCheck1.size, 512);
  });

  it('2. jsonl 源文件原地改写、新增更新 jsonl、删除源文件立即失效且清理旧缓存', async () => {
    clearRegisteredRecordCache();
    const { tmp, home, projectsDir } = mkEnv('r315-jsonl-inv-');
    const ws = path.join(tmp, 'jsonl-ws');
    const sub = path.join(ws, 'pkg');
    fs.mkdirSync(sub, { recursive: true });

    const regDir = path.join(projectsDir, projectDirNameOf(ws));
    fs.mkdirSync(regDir, { recursive: true });

    // newest.jsonl 更新但不含 cwd;hit.jsonl 较旧但带合法 cwd,应命中并追踪 hit.jsonl
    const hitFile = path.join(regDir, 'hit.jsonl');
    const newestFile = path.join(regDir, 'newest.jsonl');
    fs.writeFileSync(hitFile, jsonlLine({ type: 'user', cwd: ws, sessionId: 'hit' }));
    const older = new Date(Date.now() - 10_000);
    fs.utimesSync(hitFile, older, older);
    fs.writeFileSync(newestFile, jsonlLine({ type: 'summary', summary: 'no cwd here' }));

    assert.equal((await checkWorkspacePath(sub, { home, projectsDir })).ok, true);
    const s1 = getRegisteredRecordCacheStats();
    assert.equal(s1.size, 1);
    assert.equal(s1.misses, 1);

    // 重复校验命中缓存
    assert.equal((await checkWorkspacePath(sub, { home, projectsDir })).ok, true);
    const s2 = getRegisteredRecordCacheStats();
    assert.equal(s2.hits, 1);
    assert.equal(s2.misses, 1);

    // 2a. 原地覆写 hit.jsonl 为不匹配的 cwd(不增删目录项,父目录 mtime 不变)
    await sleep(50);
    fs.writeFileSync(hitFile, jsonlLine({ type: 'user', cwd: path.join(tmp, 'other-dir-mismatch'), sessionId: 'hit' }));
    const deniedOverwrite = await checkWorkspacePath(sub, { home, projectsDir });
    assert.equal(deniedOverwrite.ok, false, '原地覆写命中的 .jsonl 后必须立即失效并拒绝');
    assert.equal(deniedOverwrite.status, 403);
    assert.equal(getRegisteredRecordCacheStats().misses, 2);

    // 2b. 恢复 hit.jsonl 为合法 cwd 并再次入缓存,再写入一个更新的 override.jsonl 改为不匹配 cwd
    await sleep(50);
    fs.writeFileSync(hitFile, jsonlLine({ type: 'user', cwd: ws, sessionId: 'hit' }));
    assert.equal((await checkWorkspacePath(sub, { home, projectsDir })).ok, true);
    const sBeforeAdd = getRegisteredRecordCacheStats();
    assert.equal((await checkWorkspacePath(sub, { home, projectsDir })).ok, true);
    assert.equal(getRegisteredRecordCacheStats().hits, sBeforeAdd.hits + 1);

    await sleep(50);
    const overrideFile = path.join(regDir, 'override.jsonl');
    fs.writeFileSync(overrideFile, jsonlLine({ type: 'user', cwd: path.join(tmp, 'hijacked-ws'), sessionId: 'ovr' }));
    const deniedAfterNewJsonl = await checkWorkspacePath(sub, { home, projectsDir });
    assert.equal(deniedAfterNewJsonl.ok, false, '新增更新的 .jsonl 必须通过父目录指纹立即失效');
    assert.equal(deniedAfterNewJsonl.status, 403);

    // 2c. 删掉 override.jsonl 恢复放行入缓存,再删掉 hit.jsonl(只剩无 cwd 的 newest.jsonl): 拒绝并清除旧缓存
    fs.unlinkSync(overrideFile);
    assert.equal((await checkWorkspacePath(sub, { home, projectsDir })).ok, true);
    assert.equal(getRegisteredRecordCacheStats().size, 1);
    fs.unlinkSync(hitFile);
    const deniedAfterUnlink = await checkWorkspacePath(sub, { home, projectsDir });
    assert.equal(deniedAfterUnlink.ok, false, '删除源 .jsonl 后必须立即失效并拒绝');
    assert.equal(getRegisteredRecordCacheStats().size, 0, '变为无效记录后必须删除旧缓存条目');
  });

  it('3. 并发读取一致性: 冷缓存并发读取不产生重复条目,热缓存并发全部命中', async () => {
    clearRegisteredRecordCache();
    const { tmp, home, projectsDir } = mkEnv('r315-concurrent-');
    const ws = path.join(tmp, 'conc-ws');
    const subA = path.join(ws, 'a');
    const subB = path.join(ws, 'b');
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });

    const regDir = path.join(projectsDir, projectDirNameOf(ws));
    fs.mkdirSync(regDir, { recursive: true });
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(path.join(regDir, `s-${i}.jsonl`), jsonlLine({ type: 'user', cwd: ws, sessionId: `s-${i}` }));
    }

    // 冷缓存下 16 路并发
    const coldResults = await Promise.all(
      Array.from({ length: 16 }, (_, i) => checkWorkspacePath(i % 2 === 0 ? subA : subB, { home, projectsDir })),
    );
    for (const r of coldResults) assert.equal(r.ok, true);
    const afterCold = getRegisteredRecordCacheStats();
    assert.equal(afterCold.size, 1, '同一登记目录并发读写后只应保留 1 条缓存');
    assert.ok(afterCold.misses >= 1);

    // 热缓存下 16 路并发应全部命中
    const warmResults = await Promise.all(
      Array.from({ length: 16 }, (_, i) => checkWorkspacePath(i % 2 === 0 ? subA : subB, { home, projectsDir })),
    );
    for (const r of warmResults) assert.equal(r.ok, true);
    const afterWarm = getRegisteredRecordCacheStats();
    assert.equal(afterWarm.hits, afterCold.hits + 16, '热缓存 16 路并发应全部命中');
    assert.equal(afterWarm.misses, afterCold.misses, '热缓存并发不应产生新的 miss');
    assert.equal(afterWarm.size, 1);
  });

  it('4. 符号链接门禁缓存复用与跨入口复用(checkWorkspacePath <-> registeredCwdOnDisk),目录删除即清理', async () => {
    clearRegisteredRecordCache();
    const { tmp, home, projectsDir } = mkEnv('r315-link-cache-');
    const target = path.join(tmp, 'real-target');
    const targetSub = path.join(target, 'nested');
    fs.mkdirSync(targetSub, { recursive: true });

    const linkRoot = path.join(tmp, 'symlink-ws');
    fs.symlinkSync(target, linkRoot, process.platform === 'win32' ? 'junction' : 'dir');
    await sleep(50); // 确保链接创建时间早于登记目录/sidecar

    const regDir = path.join(projectsDir, projectDirNameOf(linkRoot));
    fs.mkdirSync(regDir, { recursive: true });
    fs.writeFileSync(path.join(regDir, 'init.jsonl'), jsonlLine({ type: 'user', cwd: linkRoot, sessionId: 'init' }));

    // 首次经 linkRootVerdict 校验链接根子路径 -> miss 并缓存
    const r1 = await checkWorkspacePath(path.join(linkRoot, 'nested'), { home, projectsDir });
    assert.deepEqual(r1, { ok: true, real: targetSub, lexical: path.join(linkRoot, 'nested') });
    const s1 = getRegisteredRecordCacheStats();
    assert.equal(s1.size, 1);
    assert.equal(s1.misses, 1);

    // 再次校验同一链接工作区及其根路径 -> 命中缓存
    const r2 = await checkWorkspacePath(linkRoot, { home, projectsDir });
    assert.deepEqual(r2, { ok: true, real: target, lexical: linkRoot });
    const s2 = getRegisteredRecordCacheStats();
    assert.equal(s2.hits, s1.hits + 1, '符号链接门禁二次校验应复用缓存');

    // registeredCwdOnDisk 与门禁共享同一进程内缓存
    const cwdFromDisk = await registeredCwdOnDisk(regDir);
    assert.equal(cwdFromDisk, linkRoot);
    const s3 = getRegisteredRecordCacheStats();
    assert.equal(s3.hits, s2.hits + 1, 'registeredCwdOnDisk 应命中门禁已写入的缓存');

    // 删除整个登记目录后,直接调用 registeredCwdOnDisk 应立即返回 null 并清除旧缓存
    fs.rmSync(regDir, { recursive: true, force: true });
    assert.equal(await registeredCwdOnDisk(regDir), null);
    const s4 = getRegisteredRecordCacheStats();
    assert.equal(s4.size, 0, '登记目录删除后旧缓存必须被清除');
    assert.equal(s4.misses, s3.misses + 1);
  });

  it('5. 缺少 addedAt 的 sidecar 与损坏 JSON 绝不写入缓存,且立即清除已有旧缓存', async () => {
    clearRegisteredRecordCache();
    const { tmp, home, projectsDir } = mkEnv('r315-invalid-rec-');
    const ws = path.join(tmp, 'ws-no-addedat');
    fs.mkdirSync(ws, { recursive: true });
    const regDir = path.join(projectsDir, projectDirNameOf(ws));
    fs.mkdirSync(regDir, { recursive: true });
    const metaPath = path.join(regDir, '.cgui-meta.json');

    // 先写入完整 sidecar(带合法 addedAt) -> 放行并入缓存
    fs.writeFileSync(metaPath, JSON.stringify({ cwd: ws, addedAt: Date.now() }));
    assert.equal((await checkWorkspacePath(ws, { home, projectsDir })).ok, true);
    assert.equal(getRegisteredRecordCacheStats().size, 1);

    // 原地覆写为不含 addedAt 的合法 cwd -> registeredRealVerdict 仍放行,但因 registeredAtMs=null 不得入缓存且须删旧缓存
    await sleep(50);
    fs.writeFileSync(metaPath, JSON.stringify({ cwd: ws }));
    assert.equal((await checkWorkspacePath(ws, { home, projectsDir })).ok, true);
    assert.equal(getRegisteredRecordCacheStats().size, 0, 'registeredAtMs 为 null 时不得缓存且应删除旧条目');

    // 覆写为损坏 JSON -> 拒绝 403 且缓存保持空
    await sleep(50);
    fs.writeFileSync(metaPath, '{broken json');
    const brokenRes = await checkWorkspacePath(ws, { home, projectsDir });
    assert.equal(brokenRes.ok, false);
    assert.equal(brokenRes.status, 403);
    assert.equal(getRegisteredRecordCacheStats().size, 0);
  });

  it('6. 统计快照隔离、clearRegisteredRecordCache 彻底重置、自定义 lstatOf 对已有缓存零副作用', async () => {
    clearRegisteredRecordCache();
    const { tmp, home, projectsDir } = mkEnv('r315-isolation-');
    const ws = path.join(tmp, 'ws-iso');
    fs.mkdirSync(ws, { recursive: true });
    const regDir = path.join(projectsDir, projectDirNameOf(ws));
    fs.mkdirSync(regDir, { recursive: true });
    fs.writeFileSync(path.join(regDir, '.cgui-meta.json'), JSON.stringify({ cwd: ws, addedAt: Date.now() }));

    // 默认路径入缓存
    assert.equal((await checkWorkspacePath(ws, { home, projectsDir })).ok, true);
    assert.equal((await checkWorkspacePath(ws, { home, projectsDir })).ok, true);
    const snap = getRegisteredRecordCacheStats();
    assert.deepEqual(snap, { hits: 1, misses: 1, size: 1, maxSize: 512 });

    // 修改返回的快照对象不应影响内部计数
    snap.hits = 9999;
    snap.misses = 9999;
    snap.size = 9999;
    assert.deepEqual(getRegisteredRecordCacheStats(), { hits: 1, misses: 1, size: 1, maxSize: 512 });

    // 注入自定义 lstatOf(即使已有缓存条目)不得命中也不得修改统计与缓存内容
    let customCalls = 0;
    const customLstat = (p, o) => {
      customCalls += 1;
      return fsp.lstat(p, o);
    };
    const r = await checkWorkspacePath(ws, { home, projectsDir, lstatOf: customLstat });
    assert.equal(r.ok, true);
    assert.deepEqual(getRegisteredRecordCacheStats(), { hits: 1, misses: 1, size: 1, maxSize: 512 });
    // 再用自定义 lstatOf 走一个缺失 addedAt/无效的读取路径,同样不得删掉默认缓存
    const ws2 = path.join(tmp, 'ws-iso-2');
    fs.mkdirSync(ws2, { recursive: true });
    const regDir2 = path.join(projectsDir, projectDirNameOf(ws2));
    fs.mkdirSync(regDir2, { recursive: true });
    fs.writeFileSync(path.join(regDir2, 's.jsonl'), jsonlLine({ type: 'user', cwd: ws2 }));
    assert.equal((await checkWorkspacePath(ws2, { home, projectsDir, lstatOf: customLstat })).ok, true);
    assert.ok(customCalls >= 1, '自定义 lstatOf 应真实被调用');
    assert.deepEqual(getRegisteredRecordCacheStats(), { hits: 1, misses: 1, size: 1, maxSize: 512 });

    // clearRegisteredRecordCache 清空缓存并归零 hits / misses
    clearRegisteredRecordCache();
    assert.deepEqual(getRegisteredRecordCacheStats(), { hits: 0, misses: 0, size: 0, maxSize: 512 });
  });

  it('7. 多 .jsonl 目录下原地覆写其他既有 .jsonl(较新无 cwd 文件 / 较旧文件跃迁最新)立即失效', async () => {
    clearRegisteredRecordCache();
    const { tmp, home, projectsDir } = mkEnv('r315-multi-jsonl-');
    const ws = path.join(tmp, 'multi-ws');
    fs.mkdirSync(ws, { recursive: true });
    const regDir = path.join(projectsDir, projectDirNameOf(ws));
    fs.mkdirSync(regDir, { recursive: true });

    const olderFile = path.join(regDir, 'older.jsonl');
    const hitFile = path.join(regDir, 'hit.jsonl');
    const newestFile = path.join(regDir, 'newest.jsonl');

    // 构造三档 mtime: newest(最新但无 cwd) > hit(次新带 ws) > older(最旧带 ws)
    const tOlder = new Date(Date.now() - 20_000);
    const tHit = new Date(Date.now() - 10_000);
    fs.writeFileSync(olderFile, jsonlLine({ type: 'user', cwd: ws, sessionId: 'older' }));
    fs.utimesSync(olderFile, tOlder, tOlder);
    fs.writeFileSync(hitFile, jsonlLine({ type: 'user', cwd: ws, sessionId: 'hit' }));
    fs.utimesSync(hitFile, tHit, tHit);
    fs.writeFileSync(newestFile, jsonlLine({ type: 'summary', summary: 'no cwd yet' }));

    // 首次读取命中 hit.jsonl 入缓存,二次读取命中缓存
    assert.equal(await registeredCwdOnDisk(regDir), ws);
    assert.equal((await checkWorkspacePath(ws, { home, projectsDir })).ok, true);
    const s1 = getRegisteredRecordCacheStats();
    assert.equal(s1.hits, 1);
    assert.equal(s1.misses, 1);

    // 7a. 原地覆写较新但原本无 cwd 的 newest.jsonl 写入不同 cwd(父目录 mtime 不变): 必须立即失效并返回新 cwd
    const altCwdA = path.join(tmp, 'alt-cwd-newest');
    await sleep(50);
    fs.writeFileSync(newestFile, jsonlLine({ type: 'user', cwd: altCwdA, sessionId: 'newest' }));
    assert.equal(await registeredCwdOnDisk(regDir), altCwdA, '原地覆写前导无 cwd 的 newest.jsonl 必须立即失效');
    const s2 = getRegisteredRecordCacheStats();
    assert.equal(s2.misses, s1.misses + 1);
    const denyA = await checkWorkspacePath(ws, { home, projectsDir });
    assert.equal(denyA.ok, false);
    assert.equal(denyA.status, 403);

    // 恢复 newest.jsonl 为无 cwd 并重新缓存 ws
    await sleep(50);
    fs.writeFileSync(newestFile, jsonlLine({ type: 'summary', summary: 'no cwd again' }));
    assert.equal(await registeredCwdOnDisk(regDir), ws);
    const s3 = getRegisteredRecordCacheStats();
    assert.equal(await registeredCwdOnDisk(regDir), ws);
    assert.equal(getRegisteredRecordCacheStats().hits, s3.hits + 1);

    // 7b. 原地覆写原本最旧的 older.jsonl(使其 mtime 跃居最新并带不同 cwd,父目录 mtime 不变): 必须立即失效并返回新 cwd
    const altCwdB = path.join(tmp, 'alt-cwd-older-promoted');
    await sleep(50);
    fs.writeFileSync(olderFile, jsonlLine({ type: 'user', cwd: altCwdB, sessionId: 'older' }));
    assert.equal(await registeredCwdOnDisk(regDir), altCwdB, '原地覆写较旧 older.jsonl 跃居最新后必须立即失效');
    const denyB = await checkWorkspacePath(ws, { home, projectsDir });
    assert.equal(denyB.ok, false);
    assert.equal(denyB.status, 403);
  });

  it('8. 大目录(>16 个 .jsonl)缓存正常命中且前导无 cwd 文件原地改写 0ms 立即失效', async () => {
    clearRegisteredRecordCache();
    const { tmp, home, projectsDir } = mkEnv('r315-large-jsonl-');
    const ws = path.join(tmp, 'large-ws');
    fs.mkdirSync(ws, { recursive: true });
    const regDir = path.join(projectsDir, projectDirNameOf(ws));
    fs.mkdirSync(regDir, { recursive: true });

    const base = Date.now() - 60_000;
    for (let i = 0; i < 18; i++) {
      const p = path.join(regDir, `old-${i}.jsonl`);
      fs.writeFileSync(p, jsonlLine({ type: 'user', cwd: ws, sessionId: `old-${i}` }));
      const t = new Date(base + i * 1000);
      fs.utimesSync(p, t, t);
    }
    const hitFile = path.join(regDir, 'hit-19.jsonl');
    fs.writeFileSync(hitFile, jsonlLine({ type: 'user', cwd: ws, sessionId: 'hit-19' }));
    const tHit = new Date(base + 30_000);
    fs.utimesSync(hitFile, tHit, tHit);

    const newestFile = path.join(regDir, 'lead-20.jsonl');
    fs.writeFileSync(newestFile, jsonlLine({ type: 'summary', summary: 'lead no cwd' }));

    assert.equal((await checkWorkspacePath(ws, { home, projectsDir })).ok, true);
    const s1 = getRegisteredRecordCacheStats();
    assert.equal(s1.size, 1);
    assert.equal((await checkWorkspacePath(ws, { home, projectsDir })).ok, true);
    assert.equal(getRegisteredRecordCacheStats().hits, s1.hits + 1, '大目录在 TTL 内应命中缓存');

    // 原地改写前导无 cwd 的 lead-20.jsonl: 即使仍在 2s TTL 内也必须 0ms 立即失效
    const newCwd = path.join(tmp, 'lead-override-cwd');
    await sleep(50);
    fs.writeFileSync(newestFile, jsonlLine({ type: 'user', cwd: newCwd, sessionId: 'lead-20' }));
    assert.equal(await registeredCwdOnDisk(regDir), newCwd, '大目录前导文件原地改写必须立即失效');
  });

  it('9. registeredRecordCacheKey 在 win32 下对大小写、尾斜杠与 \\\\?\\ 长路径前缀统一归一', () => {
    const k1 = registeredRecordCacheKey('C:\\Users\\A', 'win32');
    const k2 = registeredRecordCacheKey('c:\\users\\a', 'win32');
    const k3 = registeredRecordCacheKey('\\\\?\\C:\\Users\\A', 'win32');
    const k4 = registeredRecordCacheKey('C:\\Users\\A\\', 'win32');
    assert.equal(k1, 'c:\\users\\a');
    assert.equal(k2, k1);
    assert.equal(k3, k1);
    assert.equal(k4, k1);

    // 非 win32 保留大小写并做词法 resolve 归一
    if (process.platform !== 'win32') {
      assert.equal(registeredRecordCacheKey('/tmp/Proj/', 'darwin'), '/tmp/Proj');
      assert.notEqual(registeredRecordCacheKey('/tmp/Proj', 'linux'), registeredRecordCacheKey('/tmp/proj', 'linux'));
    }
  });
});
