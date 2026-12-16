#!/usr/bin/env node
// r247:输入框里还没发出的附件按会话键存进状态库(draftAttachments)与本地存储镜像 cgui-draft-attachments:<会话键>。
// 直接测 client/src/stores/sessionStore.js,不起服务、不连网络、不碰真实家目录;本地存储与 POST /api/upload/check 用替身。
// 守住的行为:
//   1. 上传途中新会话拿到正式编号:附件随迁移从草稿键搬到正式编号下(内存与镜像一起),上传结果按附件编号写回迁移后的那一份;
//   2. 镜像每项只有类型、文件名、服务端路径、大小,上传中只记文件名,不存预览;读镜像时白名单外的字段丢弃;
//   3. 刷新后恢复:服务端已不存在的与刷新前没传完的不恢复,「未能恢复」的个数只给一次,同一个键只恢复、只核对一次;
//      核对请求失败时按保存时的样子恢复,只计没传完的;
//   4. 恢复核对途中新会话拿到正式编号:剔除落在新键下,提示在新键取、只给一次;
//   5. 超过 64 个按 64 个一批核对。
// 「上传还没完成时会话换了正式编号」这一时序验收用例只能碰运气撞上;这里上传完成与核对返回都由手动放行的承诺控制先后,不靠定时等待。
// 变异哨兵(已实际验证红过):
//   · migrateDraftAttachments 改成什么也不做 → 1b–1g、4b–4d、4f 红;
//   · 去掉迁移时恢复登记跟到新键的那两行 → 4f(提示在新键取)红。
// Run: node tests/unit/check-r247-draft-attachments-store.mjs
import assert from 'node:assert/strict';

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => { storage.set(key, String(value)); },
  removeItem: (key) => { storage.delete(key); },
  key: (index) => [...storage.keys()][index] ?? null,
  get length() { return storage.size; },
  clear: () => { storage.clear(); },
};

// 手动放行的承诺:先后全由测试推进。
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// POST /api/upload/check 的替身:记录每一批路径;mode = ok | fail | hold(挂起,直到测试放行)。其余请求一律空响应,不出本进程。
const uploadCheck = { mode: 'ok', missing: new Set(), calls: [], held: null };
globalThis.fetch = async (url, init = {}) => {
  if (String(url) !== '/api/upload/check') return { ok: true, json: async () => ({}) };
  const { paths } = JSON.parse(init.body);
  uploadCheck.calls.push(paths);
  if (uploadCheck.mode === 'fail') return { ok: false, json: async () => ({}) };
  if (uploadCheck.mode === 'hold') {
    uploadCheck.held.entered.resolve();
    await uploadCheck.held.release.promise;
  }
  return { ok: true, json: async () => ({ missing: paths.filter((p) => uploadCheck.missing.has(p)) }) };
};

const { useStore } = await import('../../client/src/stores/sessionStore.js');
const st = () => useStore.getState();
const PREFIX = 'cgui-draft-attachments:';
const mirror = (key) => (storage.has(PREFIX + key) ? JSON.parse(storage.get(PREFIX + key)) : null);
const withoutId = ({ id, ...rest }) => rest;
const restoredItem = (name, path, bytes) => ({ kind: 'text', name, path, bytes, preview: null, status: 'uploaded' });

let passed = 0;
const failures = [];
function check(label, fn) {
  try { fn(); passed += 1; } catch (err) { failures.push(`${label}: ${String(err?.message || err).split('\n')[0]}`); }
}

// ── 1 上传途中新会话拿到正式编号 ──
const bystander = { id: 'x', kind: 'text', name: 'b.txt', path: '/up/b.txt', bytes: 1, status: 'uploaded' };
st().setDraftAttachments('sid-2', [bystander]);
const upload = deferred();
// 上传完成按附件编号写回,不看那时窗格显示的是哪个会话
const uploadDone = upload.promise.then((result) => st().patchDraftAttachments(['u1'], () => result));
st().setDraftAttachments('draft-h-1', [{ id: 'u1', kind: 'image', name: 'a.png', preview: 'data:image/png;base64,AAAA', status: 'uploading', file: {} }]);
check('1a 上传中的镜像只记文件名', () => assert.deepEqual(mirror('draft-h-1'), [{ name: 'a.png' }]));
st().migrateDraftAttachments('draft-h-1', 'sid-1');
check('1b 迁移后草稿键的内存那份删除', () => assert.equal(st().draftAttachments['draft-h-1'], undefined));
check('1c 迁移后草稿键的镜像删除', () => assert.equal(mirror('draft-h-1'), null));
check('1d 迁移后正式编号下的镜像只记文件名', () => assert.deepEqual(mirror('sid-1'), [{ name: 'a.png' }]));
const uploaded = { id: 'u1', kind: 'image', name: 'a.png', path: '/up/a.png', bytes: 5, preview: 'data:image/png;base64,AAAA', status: 'uploaded', file: {} };
upload.resolve(uploaded);
await uploadDone;
check('1e 上传结果写回迁移后的那一份', () => assert.deepEqual(st().draftAttachments['sid-1'], [uploaded]));
check('1f 草稿键没有被写回复活', () => assert.equal(st().draftAttachments['draft-h-1'], undefined));
check('1g 镜像只有类型、文件名、路径、大小', () => assert.deepEqual(mirror('sid-1'), [{ kind: 'image', name: 'a.png', path: '/up/a.png', bytes: 5 }]));
check('1h 写回不动别的会话', () => assert.deepEqual(st().draftAttachments['sid-2'], [bystander]));
st().patchDraftAttachments(['nope'], () => null);
check('1i 编号已不在任何一份里时什么也不改', () => {
  assert.deepEqual(st().draftAttachments['sid-2'], [bystander]);
  assert.deepEqual(mirror('sid-2'), [{ kind: 'text', name: 'b.txt', path: '/up/b.txt', bytes: 1 }]);
});
st().setDraftAttachments('sid-2', []);
check('1j 发送后清空:内存与镜像都删键', () => {
  assert.equal(st().draftAttachments['sid-2'], undefined);
  assert.equal(mirror('sid-2'), null);
});

// ── 2 刷新后恢复:2 个已上传(其中 1 个服务端已删)+ 1 个刷新前没传完 → 留 1 个,提示 2 ──
storage.set(PREFIX + 'sid-3', JSON.stringify([
  { kind: 'text', name: 'k.txt', path: '/up/k.txt', bytes: 3, extra: 'drop', preview: 'data:text/plain;base64,AA' },
  { name: 'half.txt' },
  { kind: 'text', name: 'g.txt', path: '/up/g.txt', bytes: 4 },
]));
uploadCheck.mode = 'ok'; uploadCheck.missing = new Set(['/up/g.txt']); uploadCheck.calls = [];
await st().restoreDraftAttachments('sid-3');
check('2a 只核对已上传完成的路径', () => assert.deepEqual(uploadCheck.calls, [['/up/k.txt', '/up/g.txt']]));
check('2b 恢复的项只取白名单字段并换新编号', () => {
  const list = st().draftAttachments['sid-3'];
  assert.equal(list.length, 1);
  assert.match(list[0].id, /^attachment-\d+-\d+$/);
  assert.deepEqual(withoutId(list[0]), restoredItem('k.txt', '/up/k.txt', 3));
});
check('2c 镜像改写为剩下的那一个', () => assert.deepEqual(mirror('sid-3'), [{ kind: 'text', name: 'k.txt', path: '/up/k.txt', bytes: 3 }]));
check('2d 未能恢复的个数只给一次', () => {
  assert.equal(st().takeDraftAttachmentRestoreNotice('sid-3'), 2);
  assert.equal(st().takeDraftAttachmentRestoreNotice('sid-3'), 0);
});
await st().restoreDraftAttachments('sid-3');
check('2e 同一个键只恢复一次、只核对一次', () => {
  assert.equal(st().draftAttachments['sid-3'].length, 1);
  assert.equal(uploadCheck.calls.length, 1);
});

// ── 3 核对请求失败:按保存时的样子恢复,只计刷新前没传完的 ──
storage.set(PREFIX + 'sid-4', JSON.stringify([{ kind: 'text', name: 'k.txt', path: '/up/k4.txt', bytes: 3 }, { name: 'half.txt' }]));
uploadCheck.mode = 'fail'; uploadCheck.missing = new Set(); uploadCheck.calls = [];
await st().restoreDraftAttachments('sid-4');
check('3a 核对失败时按原样恢复', () => {
  assert.deepEqual(uploadCheck.calls, [['/up/k4.txt']]);
  assert.deepEqual(st().draftAttachments['sid-4'].map(withoutId), [restoredItem('k.txt', '/up/k4.txt', 3)]);
});
check('3b 核对失败时只计没传完的,只给一次', () => {
  assert.equal(st().takeDraftAttachmentRestoreNotice('sid-4'), 1);
  assert.equal(st().takeDraftAttachmentRestoreNotice('sid-4'), 0);
});
check('3c 镜像去掉没传完的那一项', () => assert.deepEqual(mirror('sid-4'), [{ kind: 'text', name: 'k.txt', path: '/up/k4.txt', bytes: 3 }]));

// ── 4 恢复核对途中新会话拿到正式编号:剔除落在新键下,提示在新键取 ──
storage.set(PREFIX + 'draft-h-2', JSON.stringify([
  { kind: 'text', name: 'd2.txt', path: '/up/d2.txt', bytes: 3 },
  { kind: 'text', name: 'e2.txt', path: '/up/e2.txt', bytes: 3 },
]));
uploadCheck.mode = 'hold'; uploadCheck.missing = new Set(['/up/d2.txt']); uploadCheck.calls = [];
uploadCheck.held = { entered: deferred(), release: deferred() };
const restoring = st().restoreDraftAttachments('draft-h-2');
await uploadCheck.held.entered.promise; // 核对请求已发出,停在返回之前
check('4a 核对挂起时附件已先放回草稿键', () => assert.deepEqual(st().draftAttachments['draft-h-2'].map((a) => a.name), ['d2.txt', 'e2.txt']));
st().migrateDraftAttachments('draft-h-2', 'sid-5');
uploadCheck.held.release.resolve();
await restoring;
await st().restoreDraftAttachments('sid-5');
check('4b 服务端已删的从新键下剔除', () => assert.deepEqual(st().draftAttachments['sid-5'].map(withoutId), [restoredItem('e2.txt', '/up/e2.txt', 3)]));
check('4c 新键镜像只剩没被剔除的', () => assert.deepEqual(mirror('sid-5'), [{ kind: 'text', name: 'e2.txt', path: '/up/e2.txt', bytes: 3 }]));
check('4d 草稿键的内存与镜像都已删除', () => {
  assert.equal(st().draftAttachments['draft-h-2'], undefined);
  assert.equal(mirror('draft-h-2'), null);
});
check('4e 迁移后新键不再重复核对', () => assert.deepEqual(uploadCheck.calls, [['/up/d2.txt', '/up/e2.txt']]));
check('4f 提示在新键取,只给一次', () => {
  assert.equal(st().takeDraftAttachmentRestoreNotice('sid-5'), 1);
  assert.equal(st().takeDraftAttachmentRestoreNotice('sid-5'), 0);
  assert.equal(st().takeDraftAttachmentRestoreNotice('draft-h-2'), 0);
});

// ── 5 超过 64 个按 64 个一批核对 ──
storage.set(PREFIX + 'sid-6', JSON.stringify(Array.from({ length: 70 }, (_, i) => ({ kind: 'text', name: `f${i}.txt`, path: `/up/f${i}.txt`, bytes: 1 }))));
uploadCheck.mode = 'ok'; uploadCheck.missing = new Set(['/up/f69.txt']); uploadCheck.calls = []; uploadCheck.held = null;
await st().restoreDraftAttachments('sid-6');
check('5a 分两批,各 64 与 6 个', () => assert.deepEqual(uploadCheck.calls.map((paths) => paths.length), [64, 6]));
check('5b 第二批从第 65 个开始', () => assert.deepEqual(uploadCheck.calls[1], ['/up/f64.txt', '/up/f65.txt', '/up/f66.txt', '/up/f67.txt', '/up/f68.txt', '/up/f69.txt']));
check('5c 第二批里服务端已删的被剔除', () => assert.deepEqual(st().draftAttachments['sid-6'].map((a) => a.name), Array.from({ length: 69 }, (_, i) => `f${i}.txt`)));
check('5d 未能恢复的个数为 1', () => assert.equal(st().takeDraftAttachmentRestoreNotice('sid-6'), 1));

const total = passed + failures.length;
if (failures.length) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  console.error(`check-r247-draft-attachments-store: pass=${passed} fail=${failures.length} total=${total}`);
  process.exit(1);
}
console.log(`PASS check-r247-draft-attachments-store pass=${passed} fail=0 total=${total}`);
