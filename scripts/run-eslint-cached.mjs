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
const ESLINT_DEP_RE = /eslint|globals|typescript/i;

function walkRuleFilesRecursive(dirPath, baseDir, out = []) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      walkRuleFilesRecursive(full, baseDir, out);
    } else if (ent.isFile() && /\.(?:js|mjs|cjs)$/i.test(ent.name)) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      out.push({ rel, full });
    }
  }
  return out;
}

function readInstalledEslintVersions(devDeps) {
  const versions = [];
  // 1) 从 client/package-lock.json 读取 eslint 相关锁版本与完整性指纹
  const lockPath = path.join(CLIENT_DIR, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    try {
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const pkgs = lock.packages || {};
      const relevantKeys = Object.keys(pkgs)
        .filter((k) => k && ESLINT_DEP_RE.test(k))
        .sort();
      for (const k of relevantKeys) {
        versions.push(['lock', k, pkgs[k]?.version || '', pkgs[k]?.integrity || '']);
      }
    } catch {
      // package-lock 不可读时退回 node_modules 实际版本
    }
  }
  // 2) 直接读取 client/node_modules 中 eslint 相关包的真实已安装版本
  for (const depName of Object.keys(devDeps).filter((k) => ESLINT_DEP_RE.test(k)).sort()) {
    const pkgJson = path.join(CLIENT_DIR, 'node_modules', ...depName.split('/'), 'package.json');
    try {
      const installed = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
      versions.push(['installed', depName, installed.version || '']);
    } catch {
      versions.push(['installed', depName, 'missing']);
    }
  }
  return versions;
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

function normalizeConfigFlags(flags) {
  const normalized = [];
  const explicitConfigs = [];
  for (let i = 0; i < flags.length; i += 1) {
    const f = flags[i];
    if ((f === '-c' || f === '--config') && i + 1 < flags.length) {
      const cfgArg = flags[++i];
      const fromCwd = path.resolve(process.cwd(), cfgArg);
      const fromClient = path.resolve(CLIENT_DIR, cfgArg);
      const resolved = fs.existsSync(fromCwd) ? fromCwd : (fs.existsSync(fromClient) ? fromClient : cfgArg);
      normalized.push(f, resolved);
      explicitConfigs.push(resolved);
    } else if (f.startsWith('--config=')) {
      const cfgArg = f.slice('--config='.length);
      const fromCwd = path.resolve(process.cwd(), cfgArg);
      const fromClient = path.resolve(CLIENT_DIR, cfgArg);
      const resolved = fs.existsSync(fromCwd) ? fromCwd : (fs.existsSync(fromClient) ? fromClient : cfgArg);
      normalized.push(`--config=${resolved}`);
      explicitConfigs.push(resolved);
    } else {
      normalized.push(f);
    }
  }
  return { normalizedFlags: normalized, explicitConfigs };
}

function computeConfigHash(normalizedFlags, explicitConfigs) {
  const hash = crypto.createHash('sha256');
  const clientAbs = path.resolve(ROOT, 'client');
  hash.update(`clientDir:${clientAbs}\0`);
  hash.update(`nodeMajor:${process.version.split('.')[0]}\0`);
  hash.update(`flags:${JSON.stringify(normalizedFlags)}\0`);

  // 若显式传了 -c / --config，哈希目标配置文件内容；找不到时返回 null 触发安全退回无缓存
  if (explicitConfigs.length > 0) {
    for (const resolved of explicitConfigs) {
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return null;
      }
      hash.update(`explicitConfig:${resolved}\0`);
      hash.update(fs.readFileSync(resolved, 'utf8'));
      hash.update('\0');
    }
  } else {
    const configPath = path.join(CLIENT_DIR, 'eslint.config.js');
    if (fs.existsSync(configPath)) {
      hash.update('eslint.config.js\0');
      hash.update(fs.readFileSync(configPath, 'utf8'));
      hash.update('\0');
    }
  }

  // 递归哈希 client/eslint-rules/ 下所有规则文件
  const rulesDir = path.join(CLIENT_DIR, 'eslint-rules');
  if (fs.existsSync(rulesDir) && fs.statSync(rulesDir).isDirectory()) {
    const ruleFiles = walkRuleFilesRecursive(rulesDir, rulesDir);
    for (const { rel, full } of ruleFiles) {
      hash.update(`rule:${rel}\0`);
      hash.update(fs.readFileSync(full, 'utf8'));
      hash.update('\0');
    }
  }

  const clientPkgPath = path.join(CLIENT_DIR, 'package.json');
  if (fs.existsSync(clientPkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(clientPkgPath, 'utf8'));
    const devDeps = pkg.devDependencies || {};
    const eslintRelated = Object.keys(devDeps)
      .filter((k) => ESLINT_DEP_RE.test(k))
      .sort()
      .map((k) => [k, devDeps[k]]);
    hash.update(`devDeps:${JSON.stringify(eslintRelated)}\0`);
    hash.update(`installed:${JSON.stringify(readInstalledEslintVersions(devDeps))}\0`);
  }

  return hash.digest('hex').slice(0, 16);
}

function normalizeForPlatformCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideClientSrc(absPath) {
  const normClient = normalizeForPlatformCompare(CLIENT_DIR);
  const normTarget = normalizeForPlatformCompare(absPath);
  const rel = path.relative(normClient, normTarget);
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

  const isDefaultTargets = targets.length === 0;
  return { noCache, extraFlags, targets: isDefaultTargets ? ['src'] : targets, isDefaultTargets };
}

function classifyTargets(targets, { isDefaultTargets }) {
  const internalTargets = [];
  const externalFiles = [];
  const emptyExternalDirs = [];

  const cwdIsClient = normalizeForPlatformCompare(process.cwd()) === normalizeForPlatformCompare(CLIENT_DIR);

  const classifyResolved = (absPath, rawTarget) => {
    if (isInsideClientSrc(absPath)) {
      internalTargets.push(path.relative(CLIENT_DIR, absPath));
      return;
    }
    const st = fs.statSync(absPath);
    if (st.isFile()) {
      externalFiles.push(absPath);
    } else if (st.isDirectory()) {
      const found = collectLintableFiles(absPath);
      if (found.length === 0) emptyExternalDirs.push(absPath);
      else externalFiles.push(...found);
    } else {
      internalTargets.push(rawTarget);
    }
  };

  for (const rawTarget of targets) {
    // 非默认 'src' 且当前 cwd != CLIENT_DIR 时，优先按调用者 cwd 解析相对路径，找不到再回退 CLIENT_DIR
    const searchOrder = (!isDefaultTargets && !cwdIsClient)
      ? [path.resolve(process.cwd(), rawTarget), path.resolve(CLIENT_DIR, rawTarget)]
      : [path.resolve(CLIENT_DIR, rawTarget), path.resolve(process.cwd(), rawTarget)];

    const matched = searchOrder.find((p) => fs.existsSync(p));
    if (matched) {
      classifyResolved(matched, rawTarget);
    } else {
      // 未命中物理路径（可能是 glob 或不存在路径），直接交由 ESLint 处理并返回真实退出码
      internalTargets.push(rawTarget);
    }
  }

  return { internalTargets, externalFiles, emptyExternalDirs };
}

function replaceVirtualPathInOutput(text, virtualAbs, virtualRel, realPath) {
  let out = text;
  const variants = new Set([
    virtualAbs,
    virtualAbs.replaceAll('/', '\\'),
    virtualAbs.replaceAll('\\', '/'),
    virtualRel,
    virtualRel.replaceAll('/', '\\'),
  ]);
  for (const v of variants) {
    if (v) out = out.replaceAll(v, realPath);
  }
  return out;
}

function main() {
  if (!fs.existsSync(ESLINT_BIN_JS)) {
    console.error(`[run-eslint-cached] 未找到 ESLint 可执行入口: ${ESLINT_BIN_JS}`);
    process.exit(2);
  }

  const { noCache, extraFlags, targets, isDefaultTargets } = parseCliArgs(process.argv.slice(2));
  const { normalizedFlags: sanitizedFlags, explicitConfigs } = normalizeConfigFlags(stripCacheFlags(extraFlags));
  const { internalTargets, externalFiles, emptyExternalDirs } = classifyTargets(targets, { isDefaultTargets });

  const envCacheDir = process.env.CGUI_ESLINT_CACHE_DIR;
  const cacheDir = envCacheDir && envCacheDir.trim()
    ? path.resolve(envCacheDir.trim())
    : path.join(os.tmpdir(), 'cgui-eslint-cache');
  const configHash = computeConfigHash(sanitizedFlags, explicitConfigs);
  const useCache = !noCache && Boolean(configHash);
  const cacheFile = configHash ? path.join(cacheDir, `eslint-${configHash}.json`) : null;

  let exitCode = 0;

  if (emptyExternalDirs.length > 0) {
    for (const dir of emptyExternalDirs) {
      console.error(`[run-eslint-cached] 警告：目标目录不含可检查的源码文件: ${dir}`);
    }
    exitCode = 2;
  }

  if (internalTargets.length > 0) {
    const args = [ESLINT_BIN_JS, ...sanitizedFlags];
    if (useCache && cacheFile) {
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
    for (const filePath of externalFiles) {
      const virtualRel = path.posix.join('src', '__external__', path.basename(filePath));
      const virtualAbs = path.join(CLIENT_DIR, 'src', '__external__', path.basename(filePath));
      const content = fs.readFileSync(filePath, 'utf8');
      const res = spawnSync(
        process.execPath,
        [ESLINT_BIN_JS, ...sanitizedFlags, '--stdin', '--stdin-filename', virtualRel],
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
        process.stdout.write(replaceVirtualPathInOutput(res.stdout, virtualAbs, virtualRel, filePath));
      }
      if (res.stderr) {
        process.stderr.write(replaceVirtualPathInOutput(res.stderr, virtualAbs, virtualRel, filePath));
      }
      if (res.status !== 0) {
        exitCode = res.status ?? 1;
      }
    }
  }

  process.exit(exitCode);
}

main();
