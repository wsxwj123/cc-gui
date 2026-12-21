#!/usr/bin/env node
// r250:取内置电脑操控驱动 cua-driver(版本、下载地址与 SHA256 锁在 vendor/cua-driver.lock.json)。
// 按当前平台下载对应资产 → 校验 SHA256 → 解压到 vendor/cua-driver/(git 忽略,不进仓库)。
//   macOS(darwin-universal):只保留整个 CuaDriver.app 及 LICENSE、THIRD_PARTY_NOTICES.md,
//     用 rename 搬运,不改写 .app 内的签名与可执行位。
//   Windows(windows-x64):平铺 zip 内全部文件,须含 cua-driver.exe。
// 已存在且版本有效时跳过(--force 强制重取)。临时目录建在 vendor/ 下,与最终目录同一文件系统。
// 只用 Node 内置模块与系统自带解压工具(macOS tar;Windows tar.exe 或 PowerShell Expand-Archive)。
// 用法:node scripts/fetch-cua-driver.mjs [--force]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, win32 as pathWin32 } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { powershellExePath, winSystemRoot } from '../server/utils/win-cmd.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = join(ROOT, 'vendor');
const LOCK_FILE = join(VENDOR, 'cua-driver.lock.json');
const OUT_DIR = join(VENDOR, 'cua-driver');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const PLATFORM_KEY = IS_MAC ? 'darwin-universal' : IS_WIN ? 'windows-x64' : null;
const DOWNLOAD_RETRIES = 4;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const EXTRACT_TIMEOUT_MS = 120_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function driverExe(dir) {
  return IS_MAC ? join(dir, 'CuaDriver.app', 'Contents', 'MacOS', 'cua-driver') : join(dir, 'cua-driver.exe');
}

function requiredFiles(dir) {
  const common = [join(dir, 'LICENSE'), join(dir, 'THIRD_PARTY_NOTICES.md')];
  return IS_MAC
    ? [join(dir, 'CuaDriver.app', 'Contents', 'Info.plist'), driverExe(dir), ...common]
    : [driverExe(dir), ...common];
}

// 跳过检查与安装后自检共用:结构齐全,且 --version 输出与锁定版本一致。
// 运行 --version 时关掉遥测与更新检查,避免驱动联网或往家目录写缓存。
function isValid(dir, version) {
  if (!requiredFiles(dir).every((f) => existsSync(f))) return false;
  const env = {
    ...process.env,
    CUA_TELEMETRY_ENABLED: '0',
    CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
    CUA_DRIVER_RS_UPDATE_CHECK: '0',
  };
  const r = spawnSync(driverExe(dir), ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true, env });
  if (r.error || r.status !== 0) return false;
  return (r.stdout || '').trim() === `cua-driver ${version}`;
}

async function downloadOnce(url, dest) {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const hash = createHash('sha256');
  let got = 0;
  let lastLog = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      got += chunk.length;
      if (got - lastLog >= 8 * 1024 * 1024) {
        lastLog = got;
        const mb = (n) => (n / 1048576).toFixed(1);
        console.log(`  已下载 ${mb(got)} MB${total ? ` / ${mb(total)} MB` : ''}`);
      }
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(dest));
  return hash.digest('hex');
}

async function download(url, dest) {
  let lastErr;
  for (let attempt = 1; attempt <= DOWNLOAD_RETRIES; attempt += 1) {
    try {
      return await downloadOnce(url, dest);
    } catch (err) {
      lastErr = err;
      rmSync(dest, { force: true });
      if (attempt < DOWNLOAD_RETRIES) {
        console.error(`  下载失败(${err.message}),第 ${attempt} 次重试…`);
        await sleep(1500 * attempt);
      }
    }
  }
  throw lastErr;
}

function extractArchive(archive, destDir) {
  if (IS_MAC) {
    // 系统自带 bsdtar,保留权限位与扩展属性(签名依赖它们);优先绝对路径 /usr/bin/tar
    const macTar = existsSync('/usr/bin/tar') ? '/usr/bin/tar' : 'tar';
    const r = spawnSync(macTar, ['-xzf', archive, '-C', destDir], { encoding: 'utf8', timeout: EXTRACT_TIMEOUT_MS });
    if (r.error || r.status !== 0) throw new Error(`解压 tar.gz 失败:${(r.error?.message || r.stderr || '').trim()}`);
    return;
  }
  // Windows:优先系统目录绝对路径 tar.exe(不回退裸名防工作目录投毒),不可用时回落 PowerShell Expand-Archive
  const sysTar = pathWin32.join(winSystemRoot(process.env), 'System32', 'tar.exe');
  let tarErr = '';
  if (existsSync(sysTar)) {
    const r = spawnSync(sysTar, ['-xf', archive, '-C', destDir], {
      encoding: 'utf8',
      timeout: EXTRACT_TIMEOUT_MS,
      windowsHide: true,
    });
    if (!r.error && r.status === 0) return;
    tarErr = (r.error?.message || r.stderr || '').trim();
    // 回退 Expand-Archive 前清空半截解压残留
    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
  }
  const ps = spawnSync(
    powershellExePath(process.env),
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $env:CUA_ARCHIVE -DestinationPath $env:CUA_DEST -Force",
    ],
    {
      encoding: 'utf8',
      timeout: EXTRACT_TIMEOUT_MS,
      windowsHide: true,
      env: { ...process.env, CUA_ARCHIVE: archive, CUA_DEST: destDir },
    },
  );
  if (ps.error || ps.status !== 0) {
    throw new Error(`解压 zip 失败:${(ps.error?.message || ps.stderr || tarErr || '').trim()}`);
  }
}

// 压缩包内通常只有一个顶层目录(tar.gz 为 cua-driver-rs-<版本>-darwin-universal,zip 为 ...-windows-x86_64)
function packageRoot(extractDir) {
  const entries = readdirSync(extractDir);
  if (entries.length === 1) {
    const only = join(extractDir, entries[0]);
    if (statSync(only).isDirectory()) return only;
  }
  return extractDir;
}

// 用同一文件系统内的 rename 换掉最终目录:先把旧目录挪进临时目录,新目录就位后再随临时目录删除;
// 新目录就位失败时把旧目录挪回。
function replaceDir(outDir, tmpDir) {
  const oldDir = join(tmpDir, 'old');
  const hadOld = existsSync(OUT_DIR);
  if (hadOld) renameSync(OUT_DIR, oldDir);
  try {
    renameSync(outDir, OUT_DIR);
  } catch (err) {
    if (hadOld) renameSync(oldDir, OUT_DIR);
    throw err;
  }
}

async function main() {
  const args = process.argv.slice(2);
  for (const a of args) {
    if (a !== '--force') {
      console.error(`✗ 未知参数:${a}(用法: node scripts/fetch-cua-driver.mjs [--force])`);
      process.exit(2);
    }
  }
  const force = args.includes('--force');
  if (!PLATFORM_KEY) {
    console.error(`✗ 不支持的平台 ${process.platform}:内置 cua-driver 只有 macOS(darwin-universal)与 Windows(windows-x64)资产。`);
    process.exit(1);
  }
  let lock;
  try {
    lock = JSON.parse(readFileSync(LOCK_FILE, 'utf8'));
  } catch (err) {
    console.error(`✗ 读取锁文件失败 ${LOCK_FILE}:${err.message}`);
    process.exit(1);
  }
  const version = lock?.version;
  const asset = lock?.assets?.[PLATFORM_KEY];
  if (typeof version !== 'string' || !version || !asset?.url || !/^[0-9a-f]{64}$/.test(asset.sha256 || '')) {
    console.error(`✗ 锁文件缺 version 或 assets.${PLATFORM_KEY}.{url,sha256}:${LOCK_FILE}`);
    process.exit(1);
  }

  console.log(`▶ cua-driver ${version}(${PLATFORM_KEY})`);
  if (!force && isValid(OUT_DIR, version)) {
    console.log(`✓ vendor/cua-driver/ 已是 cua-driver ${version},跳过下载(需要重取时加 --force)`);
    return;
  }

  mkdirSync(VENDOR, { recursive: true });
  const tmpDir = join(VENDOR, `.cua-driver-tmp-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir);
  try {
    console.log(`正在下载:${asset.url}`);
    const archive = join(tmpDir, IS_WIN ? 'archive.zip' : 'archive.tar.gz');
    const actual = await download(asset.url, archive);
    if (actual !== asset.sha256) {
      throw new Error(`SHA256 不符:期望 ${asset.sha256},实际 ${actual}`);
    }
    console.log('  SHA256 校验通过');

    const extractDir = join(tmpDir, 'extract');
    mkdirSync(extractDir);
    console.log('正在解压…');
    extractArchive(archive, extractDir);
    const root = packageRoot(extractDir);
    const outDir = join(tmpDir, 'out');
    mkdirSync(outDir);
    if (IS_MAC) {
      // 只保留整个 CuaDriver.app 与许可文件;其余(独立二进制、dylib、SDK 头文件等)不要
      for (const name of ['CuaDriver.app', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
        const src = join(root, name);
        if (!existsSync(src)) throw new Error(`压缩包内缺 ${name}`);
        renameSync(src, join(outDir, name));
      }
    } else {
      for (const name of readdirSync(root)) renameSync(join(root, name), join(outDir, name));
    }
    if (!isValid(outDir, version)) {
      throw new Error(`解压结果不完整或驱动 --version 不是 cua-driver ${version}`);
    }
    replaceDir(outDir, tmpDir);
    console.log(`✓ 已放入 vendor/cua-driver/${IS_MAC ? 'CuaDriver.app' : 'cua-driver.exe'}(cua-driver ${version})`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`✗ 取 cua-driver 失败:${err.message}`);
  process.exit(1);
});
