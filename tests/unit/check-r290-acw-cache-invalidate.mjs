#!/usr/bin/env node
// r290 单测守卫：设置页修改 autoCompactWindow 或窗口相关环境变量后，必须主动派发
// cgui:provider-change，确保在无 file-watcher 的打包桌面应用里立即清空 resolvedWindowCache 并刷新显示。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const settingsSrc = readFileSync(join(ROOT, 'client/src/components/SettingsPanel.jsx'), 'utf8');
const appSrc = readFileSync(join(ROOT, 'client/src/App.jsx'), 'utf8');

const saveStart = settingsSrc.indexOf('const save = async');
const envStart = settingsSrc.indexOf('const envPatch = async');
const envEnd = settingsSrc.indexOf('if (loading)', envStart);
assert.ok(saveStart > 0 && envStart > saveStart && envEnd > envStart, '应定位到 SettingsPanel 的 save 与 envPatch');

const saveBody = settingsSrc.slice(saveStart, envStart);
const envBody = settingsSrc.slice(envStart, envEnd);

assert.match(saveBody, /autoCompactWindow/, 'save 分支应检测 autoCompactWindow 变更');
assert.match(saveBody, /dispatchEvent\(new CustomEvent\('cgui:provider-change'\)\)/, 'save 修改自动压缩窗口后必须派发 cgui:provider-change');
assert.match(envBody, /CLAUDE_CODE_AUTO_COMPACT_WINDOW/, 'envPatch 分支应检测 CLAUDE_CODE_AUTO_COMPACT_WINDOW 变更');
assert.match(envBody, /dispatchEvent\(new CustomEvent\('cgui:provider-change'\)\)/, 'envPatch 修改窗口环境变量后必须派发 cgui:provider-change');
assert.match(appSrc, /window\.addEventListener\('cgui:provider-change',\s*\(\)\s*=>\s*\{\s*resolvedWindowCache\.clear\(\);\s*resolvedWindowMeta\.clear\(\);\s*\}\)/, 'App.jsx 应监听 cgui:provider-change 清空窗口缓存');

console.log('check-r290-acw-cache-invalidate: all passed');
