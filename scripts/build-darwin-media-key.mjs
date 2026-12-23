#!/usr/bin/env node
// macOS 原生媒体键辅助组件原子构建脚本（仅 macOS 生效；非 macOS 直接退出 0）。
// 流水线：临时文件编译 → 0o755 赋权 → 可选 codesign 签名 → 同构 --self-test / 异构 lipo -archs 验核 → 原子 renameSync。
// 任意步骤失败即非零退出，finally 清理临时文件，绝不残留半成品、绝不破坏已有完好产物。
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') {
  process.exit(0);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const srcPath = join(repoRoot, 'server', 'services', 'media', 'darwin-media-key.m');
const outDir = join(repoRoot, 'vendor', 'darwin-media-key');
const finalPath = join(outDir, 'darwin-media-key');

const hostArch = process.arch === 'arm64' ? 'arm64' : (process.arch === 'x64' ? 'x86_64' : process.arch);

function resolveTargetArches(tripleRaw) {
  const triple = String(tripleRaw || '').trim();
  if (!triple) return [hostArch];
  if (triple === 'aarch64-apple-darwin') return ['arm64'];
  if (triple === 'x86_64-apple-darwin') return ['x86_64'];
  if (triple === 'universal-apple-darwin') return ['arm64', 'x86_64'];
  throw new Error(`Unsupported TAURI_ENV_TARGET_TRIPLE for darwin media-key helper: ${triple}`);
}

function runBin(bin, args, opts = {}) {
  return execFileSync(bin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  });
}

let tmpOut = null;
try {
  if (!existsSync(srcPath)) {
    throw new Error(`Missing source file: ${srcPath}`);
  }

  const arches = resolveTargetArches(process.env.TAURI_ENV_TARGET_TRIPLE);
  mkdirSync(outDir, { recursive: true });
  tmpOut = join(outDir, `.darwin-media-key.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);

  const clangArgs = [
    '-O2',
    '-fobjc-arc',
    '-mmacosx-version-min=12.0',
    '-Wall',
    '-Wextra',
    '-Werror',
  ];
  for (const arch of arches) {
    clangArgs.push('-arch', arch);
  }
  clangArgs.push(
    '-framework', 'AppKit',
    '-framework', 'CoreGraphics',
    '-o', tmpOut,
    srcPath,
  );

  runBin('/usr/bin/clang', clangArgs);
  chmodSync(tmpOut, 0o755);

  const signingIdentity = String(process.env.APPLE_SIGNING_IDENTITY || '').trim();
  if (signingIdentity) {
    const signArgs = ['--force', '--options', 'runtime'];
    if (signingIdentity.startsWith('Developer ID Application:')) {
      signArgs.push('--timestamp');
    }
    signArgs.push('--sign', signingIdentity, tmpOut);
    runBin('/usr/bin/codesign', signArgs);
    runBin('/usr/bin/codesign', ['--verify', '--strict', tmpOut]);
  }

  const lipoOut = String(runBin('/usr/bin/lipo', ['-archs', tmpOut]) || '').trim().split(/\s+/).filter(Boolean);
  for (const arch of arches) {
    if (!lipoOut.includes(arch)) {
      throw new Error(`Built helper missing expected arch ${arch} (got: ${lipoOut.join(', ')})`);
    }
  }

  if (arches.includes(hostArch)) {
    const selfTestOut = String(runBin(tmpOut, ['--self-test'], { timeout: 5000 }) || '').trim();
    if (selfTestOut !== 'SELFTEST_OK') {
      throw new Error(`Helper --self-test unexpected output: ${JSON.stringify(selfTestOut)}`);
    }
  } else if (signingIdentity) {
    // 异构交叉编译无法在当前宿主机执行二进制，已签名的产物再次严格验签
    runBin('/usr/bin/codesign', ['--verify', '--strict', tmpOut]);
  }

  renameSync(tmpOut, finalPath);
  tmpOut = null;
  console.log(`[build:media-key] built ${finalPath} (${arches.join('+')})`);
} catch (err) {
  const stderr = err?.stderr ? String(err.stderr).trim() : '';
  console.error(`[build:media-key] failed: ${err?.message || err}${stderr ? `\n${stderr}` : ''}`);
  process.exitCode = 1;
} finally {
  if (tmpOut && existsSync(tmpOut)) {
    try { unlinkSync(tmpOut); } catch {}
  }
}
