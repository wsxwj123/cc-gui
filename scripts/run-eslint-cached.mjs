#!/usr/bin/env node
// R356-01 / B2: ESLint 配置哈希绑定缓存封装（跨平台零 shell、零工作树污染、违规不吞错）。
// 用法: node scripts/run-eslint-cached.mjs [--no-cache] [eslint-flags...] [files/dirs...]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_DIR = path.join(ROOT, 'client');
const ESLINT_BIN_JS = path.join(CLIENT_DIR, 'node_modules', 'eslint', 'bin', 'eslint.js');

const FLAGS_WITH_VALUE = new Set([
  '-c', '--config',
  '-f', '--format',
  '-o', '--output-file',
  '--rule',
  '--plugin',
  '--parser',
  '--parser-options',
  '--global',
  '--env',
  '--ext',
  '--ignore-pattern',
  '--max-warnings',
  '--cache-location',
  '--cache-strategy',
  '--concurrency',
  '--flag',
  '--suppress-rule',
  '--suppressions-location',
]);

const LINTABLE_EXT_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx)$/i;

function computeConfigHash() {
  const hash = crypto.createHash('sha256');
  const clientAbs = path.resolve(ROOT, 'client');
  hash.update(`clientDir:${clientAbs}\0`);
  hash.update(`nodeMajor:${process.version.split('.')[0]}\0`);

  const configPath = path.join(CLIENT_DIR, 'eslint.config.js');
  if (fs.existsSync(configPath)) {
    hash.update('eslint.config.js\0');
    hash.update(fs.readFileSync(configPath, 'utf8'));
    hash.update('\0');
  }

  const rulesDir = path.join(CLIENT_DIR, 'eslint-rules');
  if (fs.existsSync(rulesDir) && fs.statSync(rulesDir).isDirectory()) {
    const ruleFiles = fs.readdirSync(rulesDir)
      .filter((name) => /\.(?:js|mjs|cjs)$/i.test(name))
      .sort();
    for (const name of ruleFiles) {
      const fp = path.join(rulesDir, name);
      if (!fs.statSync(fp).isFile()) continue;
      hash.update(`rule:${name}\0`);
      hash.update(fs.readFileSync(fp, 'utf8'));
      hash.update('\0');
    }
  }

  const clientPkgPath = path.join(CLIENT_DIR, 'package.json');
  if (fs.existsSync(clientPkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(clientPkgPath, 'utf8'));
    const devDeps = pkg.devDependencies || {};
    const eslintRelated = Object.keys(devDeps)
      .filter((k) => /eslint|globals|typescript/i.test(k))
      .sort()
      .map((k) => [k, devDeps[k]]);
    hash.update(`devDeps:${JSON.stringify(eslintRelated)}\0`);
  }

  return hash.digest('hex').slice(0, 16);
}

function isInsideClientSrc(absPath) {
  const rel = path.relative(CLIENT_DIR, absPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return rel === 'src' || rel.startsWith(`src${path.sep}`);
}

function collectLintableFiles(dirPath, out = []) {
  for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) collectLintableFiles(full, out);
    else if (ent.isFile() && LINTABLE_EXT_RE.test(ent.name)) out.push(full);
  }
  return out;
}

function parseCliArgs(argv) {
  let noCache = false;
  const extraFlags = [];
  const targets = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-cache') {
      noCache = true;
      continue;
    }
    if (arg === '--') {
      targets.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('-')) {
      extraFlags.push(arg);
      if (!arg.includes('=') && FLAGS_WITH_VALUE.has(arg) && i + 1 < argv.length) {
        extraFlags.push(argv[i + 1]);
        i += 1;
      }
      continue;
    }
    targets.push(arg);
  }

  return { noCache, extraFlags, targets: targets.length > 0 ? targets : ['src'] };
}

function classifyTargets(targets) {
  const internalTargets = [];
  const externalFiles = [];

  for (const rawTarget of targets) {
    const asClientRel = path.resolve(CLIENT_DIR, rawTarget);
    if (fs.existsSync(asClientRel)) {
      if (isInsideClientSrc(asClientRel)) {
        internalTargets.push(path.relative(CLIENT_DIR, asClientRel));
      } else {
        const st = fs.statSync(asClientRel);
        if (st.isFile()) externalFiles.push(asClientRel);
        else if (st.isDirectory()) externalFiles.push(...collectLintableFiles(asClientRel));
        else internalTargets.push(rawTarget);
      }
      continue;
    }

    const asCwdRel = path.resolve(process.cwd(), rawTarget);
    if (fs.existsSync(asCwdRel)) {
      if (isInsideClientSrc(asCwdRel)) {
        internalTargets.push(path.relative(CLIENT_DIR, asCwdRel));
      } else {
        const st = fs.statSync(asCwdRel);
        if (st.isFile()) externalFiles.push(asCwdRel);
        else if (st.isDirectory()) externalFiles.push(...collectLintableFiles(asCwdRel));
        else internalTargets.push(rawTarget);
      }
      continue;
    }

    // 未命中物理路径（可能是 glob 或不存在路径），直接交由 ESLint 处理并返回真实退出码
    internalTargets.push(rawTarget);
  }

  return { internalTargets, externalFiles };
}

function stripCacheFlags(flags) {
  const out = [];
  for (let i = 0; i < flags.length; i += 1) {
    const f = flags[i];
    if (f === '--cache' || f === '--no-cache') continue;
    if (f === '--cache-location' || f === '--cache-strategy') {
      i += 1;
      continue;
    }
    if (f.startsWith('--cache-location=') || f.startsWith('--cache-strategy=')) continue;
    out.push(f);
  }
  return out;
}

function main() {
  if (!fs.existsSync(ESLINT_BIN_JS)) {
    console.error(`[run-eslint-cached] 未找到 ESLint 可执行入口: ${ESLINT_BIN_JS}`);
    process.exit(2);
  }

  const { noCache, extraFlags, targets } = parseCliArgs(process.argv.slice(2));
  const { internalTargets, externalFiles } = classifyTargets(targets);

  const envCacheDir = process.env.CGUI_ESLINT_CACHE_DIR;
  const cacheDir = envCacheDir && envCacheDir.trim()
    ? path.resolve(envCacheDir.trim())
    : path.join(os.tmpdir(), 'cgui-eslint-cache');
  const configHash = computeConfigHash();
  const cacheFile = path.join(cacheDir, `eslint-${configHash}.json`);

  let exitCode = 0;

  if (internalTargets.length > 0) {
    const args = [ESLINT_BIN_JS, ...extraFlags];
    if (!noCache) {
      fs.mkdirSync(cacheDir, { recursive: true });
      args.push('--cache', '--cache-location', cacheFile, '--cache-strategy', 'content');
    }
    args.push(...internalTargets);

    const res = spawnSync(process.execPath, args, {
      cwd: CLIENT_DIR,
      stdio: 'inherit',
      env: process.env,
    });
    if (res.error) {
      console.error(`[run-eslint-cached] 启动 ESLint 失败: ${res.error.message}`);
      process.exit(2);
    }
    if (res.status !== 0) {
      exitCode = res.status ?? 1;
    }
  }

  // 对显式传入、位于 client/src 之外的文件，通过 --stdin --stdin-filename 复用同一套 flat config 规则，
  // 避免 ESLint v9 因 "outside of base path" 静默忽略并误返 0。
  if (externalFiles.length > 0) {
    const stdinFlags = stripCacheFlags(extraFlags);
    for (const filePath of externalFiles) {
      const virtualRel = path.posix.join('src', '__external__', path.basename(filePath));
      const virtualAbs = path.join(CLIENT_DIR, 'src', '__external__', path.basename(filePath));
      const content = fs.readFileSync(filePath, 'utf8');
      const res = spawnSync(
        process.execPath,
        [ESLINT_BIN_JS, ...stdinFlags, '--stdin', '--stdin-filename', virtualRel],
        {
          cwd: CLIENT_DIR,
          input: content,
          encoding: 'utf8',
          env: process.env,
        },
      );
      if (res.error) {
        console.error(`[run-eslint-cached] 检查外部文件失败 (${filePath}): ${res.error.message}`);
        exitCode = 2;
        continue;
      }
      if (res.stdout) {
        process.stdout.write(res.stdout.replaceAll(virtualAbs, filePath).replaceAll(virtualRel, filePath));
      }
      if (res.stderr) {
        process.stderr.write(res.stderr.replaceAll(virtualAbs, filePath).replaceAll(virtualRel, filePath));
      }
      if (res.status !== 0) {
        exitCode = res.status ?? 1;
      }
    }
  }

  process.exit(exitCode);
}

main();
