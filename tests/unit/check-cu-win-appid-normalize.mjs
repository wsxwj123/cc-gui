#!/usr/bin/env node
// r142-附3 —— Windows 的「应用身份」归一化(0.2.412 审查 必修-5 的回归;r250 只保留仍存在的共享工具断言)。
//
// 事故:Windows 的应用身份是 exe 路径,而授权表里存的是用户手填的原样字符串。手填
// `c:/windows/system32/notepad.exe`(小写 + 正斜杠)与内核路径 `C:\Windows\System32\notepad.exe`
// 必须归一成同一个比较口径,否则"面板说已授权、动作永远被拒"。
// r250 起旧引擎(mcp-server/setGrant/appGranted)已移除;Windows 路径归一化在 cu-manifest/cu-control
// 的清单生成与授权去重里继续使用 normalizeAppId。旧引擎的按写法命中动作由 check-r250-cu-manifest
// 与 check-r154-forbidden-apps 覆盖。
//
// 跑法:node tests/unit/check-cu-win-appid-normalize.mjs
import assert from 'node:assert/strict';
import { makeReport } from './q8-helpers/report.mjs';

const report = makeReport('check-cu-win-appid-normalize');
const cu = await import('../../server/computer-use/cu-common.js');

const MIXED = 'c:/windows/system32/notepad.exe';                 // 用户手填的写法
const KERNEL = 'C:\\Windows\\System32\\notepad.exe';              // 内核/窗口列表的写法
const OTHER = 'C:\\Other\\other.exe';                             // 没授权过的另一个应用

await report.check('AID-01', 'normalizeAppId/sameAppId:Windows 归一化大小写与分隔符,macOS 原样不动', 'green', () => {
  assert.equal(typeof cu.normalizeAppId, 'function', 'cu-common 必须导出 normalizeAppId(比较口径的唯一落点)');
  assert.equal(typeof cu.sameAppId, 'function', 'cu-common 必须导出 sameAppId');
  assert.equal(cu.normalizeAppId(MIXED, 'win32'), cu.normalizeAppId(KERNEL, 'win32'), '两种写法必须归一成同一个 key');
  assert.equal(cu.normalizeAppId(KERNEL, 'win32'), 'c:\\windows\\system32\\notepad.exe');
  assert.equal(cu.normalizeAppId('com.apple.TextEdit', 'darwin'), 'com.apple.TextEdit',
    'macOS 的 bundleId 大小写敏感,不许被归一化改写');
  assert.ok(cu.sameAppId(MIXED, KERNEL, 'win32'), '同一个 exe 的两种写法必须判等');
  assert.ok(!cu.sameAppId(OTHER, KERNEL, 'win32'), '不同 exe 不许判等');
  assert.ok(!cu.sameAppId('com.apple.TextEdit', 'com.apple.textedit', 'darwin'), 'mac 侧必须仍然大小写敏感');
});

await report.check('AID-02', 'normalizeAppIdForGrant:Windows 带括号空格/大小写/正斜杠路径照常接受,macOS 仍限字符集', 'green', () => {
  assert.equal(cu.normalizeAppIdForGrant('C:\\Program Files (x86)\\App\\x.exe', 'win32').ok, true);
  assert.equal(cu.normalizeAppIdForGrant(MIXED, 'win32').id, MIXED, '写入侧保留原样写法,由比较口径归一化');
  assert.equal(cu.normalizeAppIdForGrant('com.apple.TextEdit', 'darwin').ok, true);
  assert.equal(cu.normalizeAppIdForGrant('com.apple.Text Edit', 'darwin').ok, false);
});

process.exit(report.finish());
