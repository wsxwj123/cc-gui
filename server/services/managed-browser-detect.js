// r331b: 系统 Chrome/Edge 内核探测 + 双平台权威签名验证（复合缓存 + 单飞 + 失败不缓存）+ 解耦本机资料源扫描。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { powershellExePath } from '../utils/win-cmd.js';
import {
  managedRuntimeRoot,
  parseSafeJson,
  resolveUserHome,
  sanitizeSingleLine,
} from '../utils/managed-browser-guard.js';

const execFileP = promisify(execFile);

const VERIFY_TIMEOUT_MS = 5000;
const MAX_LOCAL_STATE_BYTES = 5 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

// 仅缓存已验证成功的签名结果（超时/失败绝不缓存）；键为 binary + plist 的复合签名
const verifiedSigCache = new Map(); // cacheKey -> { verified: true, verifyReason: null }
const inFlightVerify = new Map();   // key -> Promise<{ verified, verifyReason }>

// 服务端实时扫描映射表（sourceId -> 源目录真实元数据），绝不接受客户端拼路径
let latestImportSourceMap = new Map();

export function clearDetectCachesForTests() {
  verifiedSigCache.clear();
  inFlightVerify.clear();
  latestImportSourceMap.clear();
}

function readSmallFileNoFollow(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readMacPlistVersion(plistPath) {
  const text = readSmallFileNoFollow(plistPath, 2 * 1024 * 1024);
  if (!text) return null;
  const m = text.match(/<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/);
  return m ? m[1].trim() : null;
}

/** 解析 RFC 4514 Subject 字符串中的 RDN 键值对（精确校验 CN/O）。 */
export function parseRfc4514Subject(subject) {
  const map = Object.create(null);
  if (typeof subject !== 'string' || !subject) return map;
  let i = 0;
  const len = subject.length;
  while (i < len) {
    while (i < len && (subject[i] === ' ' || subject[i] === ',' || subject[i] === ';')) i += 1;
    if (i >= len) break;
    const eq = subject.indexOf('=', i);
    if (eq < 0) break;
    const key = subject.slice(i, eq).trim().toUpperCase();
    i = eq + 1;
    while (i < len && subject[i] === ' ') i += 1;
    let val = '';
    if (subject[i] === '"') {
      i += 1;
      while (i < len && subject[i] !== '"') {
        if (subject[i] === '\\' && i + 1 < len) {
          val += subject[i + 1];
          i += 2;
        } else {
          val += subject[i];
          i += 1;
        }
      }
      if (subject[i] === '"') i += 1;
    } else {
      while (i < len && subject[i] !== ',' && subject[i] !== ';') {
        if (subject[i] === '\\' && i + 1 < len) {
          val += subject[i + 1];
          i += 2;
        } else {
          val += subject[i];
          i += 1;
        }
      }
      val = val.trim();
    }
    if (key && !(key in map)) map[key] = val;
  }
  return map;
}

const MAC_SIGN_EXPECT = {
  'system-chrome': {
    identifier: /^Identifier=com\.google\.Chrome$/m,
    team: /^TeamIdentifier=EQHXZ8M8AV$/m,
    leafAuthority: /^Authority=Developer ID Application: Google LLC \(EQHXZ8M8AV\)$/,
  },
  'system-edge': {
    identifier: /^Identifier=com\.microsoft\.edgemac$/m,
    team: /^TeamIdentifier=UBF8T346G9$/m,
    leafAuthority: /^Authority=Developer ID Application: Microsoft Corporation \(UBF8T346G9\)$/,
  },
};

const WIN_SIGN_EXPECT = {
  'system-chrome': 'Google LLC',
  'system-edge': 'Microsoft Corporation',
};

/** 解析 macOS `codesign -dv --verbose=2` 输出并精确锚定 Format / Identifier / TeamIdentifier / 首条 Authority。 */
export function verifyMacCodesignOutput(stderrText, kind) {
  const expect = MAC_SIGN_EXPECT[kind];
  if (!expect || typeof stderrText !== 'string') return false;
  if (!/^Format=app bundle(?:\s+with\b.*)?$/m.test(stderrText)) return false;
  if (!expect.identifier.test(stderrText)) return false;
  if (!expect.team.test(stderrText)) return false;
  const lines = stderrText.split(/\r?\n/);
  const firstAuth = lines.find((line) => line.startsWith('Authority='));
  if (!firstAuth || !expect.leafAuthority.test(firstAuth)) return false;
  return true;
}

const MAC_FRAMEWORK_TARGETS = {
  'system-chrome': {
    frameworkDirRel: 'Contents/Frameworks/Google Chrome Framework.framework/Versions/Current',
    frameworkBinName: 'Google Chrome Framework',
    helperAppName: 'Google Chrome Helper.app',
  },
  'system-edge': {
    frameworkDirRel: 'Contents/Frameworks/Microsoft Edge Framework.framework/Versions/Current',
    frameworkBinName: 'Microsoft Edge Framework',
    helperAppName: 'Microsoft Edge Helper.app',
  },
};

async function verifyMacAppSignature({ kind, appBundlePath, binaryPath, plistPath }) {
  let appLst;
  let binLst;
  let plistSt;
  let codeResSt;
  const codeResourcesPath = path.join(appBundlePath, 'Contents', '_CodeSignature', 'CodeResources');
  try {
    appLst = fs.lstatSync(appBundlePath);
    binLst = fs.lstatSync(binaryPath);
    plistSt = fs.lstatSync(plistPath);
    codeResSt = fs.lstatSync(codeResourcesPath);
  } catch {
    return { verified: false, verifyReason: 'untrusted_signature' };
  }
  if (
    appLst.isSymbolicLink() || !appLst.isDirectory()
    || binLst.isSymbolicLink() || !binLst.isFile()
    || plistSt.isSymbolicLink() || !plistSt.isFile()
    || codeResSt.isSymbolicLink() || !codeResSt.isFile()
  ) {
    return { verified: false, verifyReason: 'untrusted_signature' };
  }

  const appReal = fs.realpathSync(appBundlePath);
  const appPrefix = appReal.endsWith(path.sep) ? appReal : `${appReal}${path.sep}`;
  const fwSpec = MAC_FRAMEWORK_TARGETS[kind];
  let fwRealPath = null;
  let helperRealPath = null;
  const componentFingerprints = [];

  if (fwSpec) {
    // 核心嵌套 Framework 及其签名资源与主 Helper.app 缺失或越界一律 Fail-Closed
    try {
      const fwDirReal = fs.realpathSync(path.join(appReal, fwSpec.frameworkDirRel));
      if (!fwDirReal.startsWith(appPrefix)) {
        return { verified: false, verifyReason: 'untrusted_signature' };
      }
      const fwBinFull = path.join(fwDirReal, fwSpec.frameworkBinName);
      const fwCodeResFull = path.join(fwDirReal, '_CodeSignature', 'CodeResources');
      const fwBinLst = fs.lstatSync(fwBinFull);
      const fwCodeResLst = fs.lstatSync(fwCodeResFull);
      if (
        fwBinLst.isSymbolicLink() || !fwBinLst.isFile()
        || fwCodeResLst.isSymbolicLink() || !fwCodeResLst.isFile()
      ) {
        return { verified: false, verifyReason: 'untrusted_signature' };
      }
      fwRealPath = fs.realpathSync(fwBinFull);
      if (!fwRealPath.startsWith(appPrefix)) {
        return { verified: false, verifyReason: 'untrusted_signature' };
      }
      componentFingerprints.push(
        `fw:${fwBinLst.size}:${fwBinLst.mtimeMs}`,
        `fwcr:${fwCodeResLst.size}:${fwCodeResLst.mtimeMs}`,
      );

      // 枚举 Helpers/ 下全部 *.app 与独立普通二进制文件（如 chrome_crashpad_handler / app_mode_loader），全部纳入缓存键，且主 Helper 必存在
      const helpersDir = path.join(fwDirReal, 'Helpers');
      const helpersLst = fs.lstatSync(helpersDir);
      if (helpersLst.isSymbolicLink() || !helpersLst.isDirectory()) {
        return { verified: false, verifyReason: 'untrusted_signature' };
      }
      const helperEntries = fs.readdirSync(helpersDir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      const helperApps = [];
      for (const ent of helperEntries) {
        if (ent.name.endsWith('.app') && !ent.isSymbolicLink() && ent.isDirectory()) {
          helperApps.push(ent.name);
        } else if (!ent.name.endsWith('.app')) {
          const entPath = path.join(helpersDir, ent.name);
          const entLst = fs.lstatSync(entPath);
          if (!entLst.isSymbolicLink() && entLst.isFile()) {
            componentFingerprints.push(`hfile:${ent.name}:${entLst.size}:${entLst.mtimeMs}`);
          }
        }
      }
      if (!helperApps.includes(fwSpec.helperAppName)) {
        return { verified: false, verifyReason: 'untrusted_signature' };
      }
      for (const hName of helperApps) {
        const hAppDir = path.join(helpersDir, hName);
        const hReal = fs.realpathSync(hAppDir);
        if (!hReal.startsWith(appPrefix)) {
          return { verified: false, verifyReason: 'untrusted_signature' };
        }
        if (hName === fwSpec.helperAppName) helperRealPath = hReal;
        const hCrPath = path.join(hReal, 'Contents', '_CodeSignature', 'CodeResources');
        try {
          const hCrSt = fs.lstatSync(hCrPath);
          if (hCrSt.isSymbolicLink() || !hCrSt.isFile()) {
            return { verified: false, verifyReason: 'untrusted_signature' };
          }
          componentFingerprints.push(`hcr:${hName}:${hCrSt.size}:${hCrSt.mtimeMs}`);
        } catch {
          if (hName === fwSpec.helperAppName) {
            return { verified: false, verifyReason: 'untrusted_signature' };
          }
        }
        const hMacDir = path.join(hReal, 'Contents', 'MacOS');
        try {
          const bins = fs.readdirSync(hMacDir).sort();
          for (const bName of bins) {
            const bSt = fs.lstatSync(path.join(hMacDir, bName));
            if (bSt.isSymbolicLink() || !bSt.isFile()) {
              return { verified: false, verifyReason: 'untrusted_signature' };
            }
            componentFingerprints.push(`hbin:${hName}/${bName}:${bSt.size}:${bSt.mtimeMs}`);
          }
        } catch {
          if (hName === fwSpec.helperAppName) {
            return { verified: false, verifyReason: 'untrusted_signature' };
          }
        }
      }
    } catch {
      return { verified: false, verifyReason: 'untrusted_signature' };
    }
  }

  const cacheKey = `${kind}|${binaryPath}|${binLst.size}|${binLst.mtimeMs}|${plistSt.size}|${plistSt.mtimeMs}|${codeResSt.size}|${codeResSt.mtimeMs}|${componentFingerprints.join('|')}`;
  if (verifiedSigCache.has(cacheKey)) {
    return verifiedSigCache.get(cacheKey);
  }
  if (inFlightVerify.has(cacheKey)) {
    return inFlightVerify.get(cacheKey);
  }

  const run = (async () => {
    try {
      // 步骤 1：主 Bundle 权威完整性验签（规避 --strict 因 Finder detritus 误拒与整包 --deep 超时）
      await execFileP('/usr/bin/codesign', ['--verify', '--verbose=2', appBundlePath], {
        timeout: VERIFY_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      });
      // 步骤 2：定向校验核心嵌套 Framework 主库与 Helper App 签名完整性（堵住内部框架篡改缺口）
      if (fwRealPath) {
        await execFileP('/usr/bin/codesign', ['--verify', '--verbose=2', fwRealPath], {
          timeout: VERIFY_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
        });
      }
      if (helperRealPath) {
        await execFileP('/usr/bin/codesign', ['--verify', '--verbose=2', helperRealPath], {
          timeout: VERIFY_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
        });
      }
    } catch (err) {
      if (err?.killed || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT') {
        return { verified: false, verifyReason: 'timeout' };
      }
      return { verified: false, verifyReason: 'untrusted_signature' };
    }

    try {
      // 步骤 3：锚定叶证书、Team ID、Bundle Identifier 与 Format=app bundle
      const { stderr } = await execFileP('/usr/bin/codesign', ['-dv', '--verbose=2', appBundlePath], {
        timeout: VERIFY_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      });
      if (!verifyMacCodesignOutput(String(stderr || ''), kind)) {
        return { verified: false, verifyReason: 'untrusted_signature' };
      }
      const ok = { verified: true, verifyReason: null };
      verifiedSigCache.set(cacheKey, ok);
      return ok;
    } catch (err) {
      if (err?.killed || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT') {
        return { verified: false, verifyReason: 'timeout' };
      }
      return { verified: false, verifyReason: 'check_failed' };
    }
  })().finally(() => {
    inFlightVerify.delete(cacheKey);
  });

  inFlightVerify.set(cacheKey, run);
  return run;
}

async function verifyWindowsExeSignature({ kind, binaryPath }) {
  const expectedSigner = WIN_SIGN_EXPECT[kind];
  if (!expectedSigner) return { verified: false, verifyReason: 'check_failed' };
  let st;
  try {
    st = fs.statSync(binaryPath);
  } catch {
    return { verified: false, verifyReason: 'check_failed' };
  }
  const cacheKey = `${kind}|${binaryPath.toLowerCase()}|${st.size}|${st.mtimeMs}`;
  if (verifiedSigCache.has(cacheKey)) {
    return verifiedSigCache.get(cacheKey);
  }
  if (inFlightVerify.has(cacheKey)) {
    return inFlightVerify.get(cacheKey);
  }

  const run = (async () => {
    const psScript = [
      '$ErrorActionPreference = "Stop"',
      '$p = $env:CCGUI_VERIFY_PATH',
      '$sig = Get-AuthenticodeSignature -LiteralPath $p',
      '$ver = (Get-Item -LiteralPath $p).VersionInfo.ProductVersion',
      '[PSCustomObject]@{ Status = [string]$sig.Status; Subject = [string]$sig.SignerCertificate.Subject; Version = [string]$ver } | ConvertTo-Json -Compress',
    ].join('; ');
    try {
      const { stdout } = await execFileP(
        powershellExePath(process.env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        {
          timeout: VERIFY_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 512 * 1024,
          env: { ...process.env, CCGUI_VERIFY_PATH: binaryPath },
        },
      );
      const data = parseSafeJson(String(stdout || '').trim());
      if (!data || data.Status !== 'Valid') {
        return { verified: false, verifyReason: 'untrusted_signature', version: data?.Version || null };
      }
      const rdn = parseRfc4514Subject(data.Subject || '');
      const cn = rdn.CN || '';
      if (cn !== expectedSigner) {
        return { verified: false, verifyReason: 'untrusted_signature', version: data?.Version || null };
      }
      const ok = { verified: true, verifyReason: null, version: data?.Version || null };
      verifiedSigCache.set(cacheKey, ok);
      return ok;
    } catch (err) {
      if (err?.killed || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT') {
        return { verified: false, verifyReason: 'timeout' };
      }
      return { verified: false, verifyReason: 'check_failed' };
    }
  })().finally(() => {
    inFlightVerify.delete(cacheKey);
  });

  inFlightVerify.set(cacheKey, run);
  return run;
}

function getSystemBrowserCandidates(platform = process.platform, env = process.env) {
  if (platform === 'darwin') {
    return [
      {
        kind: 'system-chrome',
        displayName: 'Google Chrome',
        appBundlePath: '/Applications/Google Chrome.app',
        binaryPath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        plistPath: '/Applications/Google Chrome.app/Contents/Info.plist',
      },
      {
        kind: 'system-edge',
        displayName: 'Microsoft Edge',
        appBundlePath: '/Applications/Microsoft Edge.app',
        binaryPath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        plistPath: '/Applications/Microsoft Edge.app/Contents/Info.plist',
      },
    ];
  }
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA || path.join(resolveUserHome(), 'AppData', 'Local');
    const pickExisting = (paths) => paths.find((p) => {
      try { return fs.statSync(p).isFile(); } catch { return false; }
    }) || null;
    const out = [];
    const chromeExe = pickExisting([
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]);
    if (chromeExe) {
      out.push({ kind: 'system-chrome', displayName: 'Google Chrome', binaryPath: chromeExe });
    }
    const edgeExe = pickExisting([
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ]);
    if (edgeExe) {
      out.push({ kind: 'system-edge', displayName: 'Microsoft Edge', binaryPath: edgeExe });
    }
    return out;
  }
  // Linux 固定可信系统位置
  const out = [];
  for (const [kind, displayName, paths] of [
    ['system-chrome', 'Google Chrome', ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']],
    ['system-edge', 'Microsoft Edge', ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable']],
  ]) {
    const found = paths.find((p) => {
      try { return fs.statSync(p).isFile(); } catch { return false; }
    });
    if (found) out.push({ kind, displayName, binaryPath: found });
  }
  return out;
}

/** 读取已安装的受管独立 Chromium 状态（核实文件位于受管根目录内且非逃逸软链）。 */
export function readInstalledManagedRuntime(homeOverride = null) {
  const root = managedRuntimeRoot(homeOverride);
  const metaPath = path.join(root, 'current.json');
  const raw = readSmallFileNoFollow(metaPath, 64 * 1024);
  if (!raw) return { installed: false, version: null, binaryPath: null };
  let meta;
  try {
    meta = parseSafeJson(raw);
  } catch {
    return { installed: false, version: null, binaryPath: null };
  }
  if (!meta || typeof meta.version !== 'string' || typeof meta.executableRelPath !== 'string') {
    return { installed: false, version: null, binaryPath: null };
  }
  const rel = meta.executableRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel || rel.split('/').includes('..')) {
    return { installed: false, version: null, binaryPath: null };
  }
  const candidate = path.join(root, 'current', ...rel.split('/'));
  try {
    const realRoot = fs.realpathSync(root);
    const realBin = fs.realpathSync(candidate);
    const relFromRoot = path.relative(realRoot, realBin);
    if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      return { installed: false, version: null, binaryPath: null };
    }
    const st = fs.statSync(realBin);
    if (!st.isFile()) return { installed: false, version: null, binaryPath: null };
    return {
      installed: true,
      version: sanitizeSingleLine(meta.version, 64),
      binaryPath: realBin,
    };
  } catch {
    return { installed: false, version: null, binaryPath: null };
  }
}

/**
 * 探测全部可用内核（优先系统已验签 Chrome -> 系统已验签 Edge -> 受管独立 Chromium）。
 * 不对外暴露绝对文件路径；内部字段 _binaryPath 仅由受管控制器消费。
 */
export async function detectBrowsers({ homeOverride = null } = {}) {
  const candidates = getSystemBrowserCandidates();
  const browsers = [];

  for (const cand of candidates) {
    // 校验真实存在且可读
    let exists = false;
    try {
      exists = fs.statSync(cand.binaryPath).isFile();
    } catch {
      exists = false;
    }
    if (!exists) continue;

    let version = null;
    let verified = false;
    let verifyReason = null;

    if (process.platform === 'darwin') {
      version = readMacPlistVersion(cand.plistPath);
      const sig = await verifyMacAppSignature(cand);
      verified = sig.verified === true;
      verifyReason = sig.verifyReason ?? null;
    } else if (process.platform === 'win32') {
      const sig = await verifyWindowsExeSignature(cand);
      verified = sig.verified === true;
      verifyReason = sig.verifyReason ?? null;
      version = sig.version || null;
    } else {
      // Linux：位于 /usr/bin 且属主 root（0）且非全局可写视为系统可信
      try {
        const st = fs.statSync(cand.binaryPath);
        verified = st.uid === 0 && (st.mode & 0o022) === 0;
        verifyReason = verified ? null : 'untrusted_signature';
      } catch {
        verified = false;
        verifyReason = 'check_failed';
      }
    }

    browsers.push({
      kind: cand.kind,
      displayName: cand.displayName,
      version,
      verified,
      verifyReason,
      selected: false,
      _binaryPath: cand.binaryPath,
    });
  }

  const managed = readInstalledManagedRuntime(homeOverride);
  if (managed.installed) {
    browsers.push({
      kind: 'managed-chromium',
      displayName: 'Chromium（受管独立版）',
      version: managed.version,
      verified: true,
      verifyReason: null,
      selected: false,
      _binaryPath: managed.binaryPath,
    });
  }

  const hasVerifiedSystem = browsers.some(
    (b) => (b.kind === 'system-chrome' || b.kind === 'system-edge') && b.verified === true,
  );
  const selectedEntry = browsers.find((b) => b.verified === true) || null;
  if (selectedEntry) selectedEntry.selected = true;

  // 若存在未通过验签的系统浏览器且无可用受管内核，在 kernel 摘要中透出其 verifyReason 便于诊断
  const unverifiedSystem = !selectedEntry
    ? browsers.find((b) => b.kind === 'system-chrome' || b.kind === 'system-edge') || null
    : null;

  const kernel = selectedEntry
    ? {
        available: true,
        kind: selectedEntry.kind,
        displayName: selectedEntry.displayName,
        version: selectedEntry.version,
        verified: true,
        verifyReason: null,
        needsDownload: !hasVerifiedSystem && selectedEntry.kind !== 'managed-chromium',
        _binaryPath: selectedEntry._binaryPath,
      }
    : {
        available: false,
        kind: 'none',
        displayName: null,
        version: unverifiedSystem?.version || null,
        verified: false,
        verifyReason: unverifiedSystem?.verifyReason || null,
        needsDownload: true,
        _binaryPath: null,
      };

  return {
    browsers: browsers.map(({ _binaryPath, ...pub }) => pub),
    kernel,
    needsDownload: !hasVerifiedSystem,
    hasVerifiedSystem,
    managed,
  };
}

// ── 解耦本机 Chrome / Edge 资料源扫描（不依赖浏览器本体是否安装）─────────────

function getBrowserUserDataRoots(homeOverride = null, platform = process.platform) {
  const home = homeOverride || resolveUserHome();
  if (platform === 'darwin') {
    return [
      { browser: 'chrome', browserName: 'Google Chrome', userDataDir: path.join(home, 'Library', 'Application Support', 'Google', 'Chrome') },
      { browser: 'edge', browserName: 'Microsoft Edge', userDataDir: path.join(home, 'Library', 'Application Support', 'Microsoft Edge') },
    ];
  }
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      { browser: 'chrome', browserName: 'Google Chrome', userDataDir: path.join(localAppData, 'Google', 'Chrome', 'User Data') },
      { browser: 'edge', browserName: 'Microsoft Edge', userDataDir: path.join(localAppData, 'Microsoft', 'Edge', 'User Data') },
    ];
  }
  return [
    { browser: 'chrome', browserName: 'Google Chrome', userDataDir: path.join(home, '.config', 'google-chrome') },
    { browser: 'edge', browserName: 'Microsoft Edge', userDataDir: path.join(home, '.config', 'microsoft-edge') },
  ];
}

function readLocalStateNames(userDataDir) {
  const names = Object.create(null);
  const raw = readSmallFileNoFollow(path.join(userDataDir, 'Local State'), MAX_LOCAL_STATE_BYTES);
  if (!raw) return names;
  try {
    const obj = parseSafeJson(raw);
    const cache = obj?.profile?.info_cache;
    if (cache && typeof cache === 'object') {
      for (const [profileKey, entry] of Object.entries(cache)) {
        if (entry && typeof entry.name === 'string' && entry.name.trim()) {
          names[profileKey] = sanitizeSingleLine(entry.name, 100);
        }
      }
    }
  } catch { /* ignore */ }
  return names;
}

function isRegularNonSymlinkFile(p) {
  try {
    const st = fs.lstatSync(p);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function isRegularNonSymlinkDir(p) {
  try {
    const st = fs.lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

const PROFILE_DIR_NAME_RE = /^(?:Default|Profile \d+)$/;

/** 扫描本机可导入的 Chrome / Edge 资料夹并更新服务端映射表。 */
export function scanImportSources({ homeOverride = null } = {}) {
  const roots = getBrowserUserDataRoots(homeOverride);
  const nextMap = new Map();
  const sources = [];

  for (const root of roots) {
    if (!isRegularNonSymlinkDir(root.userDataDir)) continue;
    let ents;
    try {
      ents = fs.readdirSync(root.userDataDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const nameMap = readLocalStateNames(root.userDataDir);
    const profileNames = ents
      .filter((e) => !e.isSymbolicLink() && e.isDirectory() && PROFILE_DIR_NAME_RE.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => (a === 'Default' ? -1 : b === 'Default' ? 1 : a.localeCompare(b, undefined, { numeric: true })));

    for (const profileName of profileNames) {
      const profileDir = path.join(root.userDataDir, profileName);
      if (!isRegularNonSymlinkDir(profileDir)) continue;

      const available = {
        bookmarks: isRegularNonSymlinkFile(path.join(profileDir, 'Bookmarks')),
        preferences: isRegularNonSymlinkFile(path.join(profileDir, 'Preferences')),
        topSites: isRegularNonSymlinkFile(path.join(profileDir, 'Top Sites'))
          || isRegularNonSymlinkFile(path.join(profileDir, 'History')),
        extensions: isRegularNonSymlinkDir(path.join(profileDir, 'Extensions')),
      };
      if (!available.bookmarks && !available.preferences && !available.topSites && !available.extensions) {
        continue;
      }

      const sourceId = `${root.browser}:${profileName}`;
      const displayName = nameMap[profileName] || profileName;
      const pubItem = {
        sourceId,
        browser: root.browser,
        browserName: root.browserName,
        profileName,
        displayName,
        available,
      };
      sources.push(pubItem);
      nextMap.set(sourceId, { ...pubItem, profileDir });
    }
  }

  latestImportSourceMap = nextMap;
  return sources;
}

/** 从服务端映射表解析 sourceId（缺失时主动重扫一次，仍未命中返回 null，严禁拼路径）。 */
export function resolveImportSource(sourceId, { homeOverride = null } = {}) {
  if (typeof sourceId !== 'string' || !sourceId) return null;
  if (!latestImportSourceMap.has(sourceId)) {
    scanImportSources({ homeOverride });
  }
  return latestImportSourceMap.get(sourceId) || null;
}

// ── 外部运行中个人浏览器元数据枚举（模式二，绝不读取 URL/标题/凭据）─────────

export async function listRunningExternalBrowsers({ excludePids = new Set() } = {}) {
  const results = [];
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileP('/bin/ps', ['-axo', 'pid=,ppid=,comm='], {
        timeout: 2500,
        maxBuffer: 1024 * 1024,
      });
      const lines = String(stdout || '').split(/\r?\n/);
      const matched = [];
      for (const line of lines) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = Number(m[1]);
        const ppid = Number(m[2]);
        const comm = m[3].trim();
        if (!Number.isInteger(pid) || excludePids.has(pid) || excludePids.has(ppid)) continue;
        if (comm.endsWith('/Google Chrome.app/Contents/MacOS/Google Chrome')) {
          matched.push({ product: 'chrome', displayName: 'Google Chrome', pid });
        } else if (comm.endsWith('/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')) {
          matched.push({ product: 'edge', displayName: 'Microsoft Edge', pid });
        } else if (comm.endsWith('/Brave Browser.app/Contents/MacOS/Brave Browser')) {
          matched.push({ product: 'brave', displayName: 'Brave Browser', pid });
        }
      }
      for (const item of matched) {
        results.push({
          product: item.product,
          displayName: item.displayName,
          pid: item.pid,
          windowCount: 1,
          debugChannelReady: false,
        });
      }
    } catch { /* ignore */ }
  } else if (process.platform === 'win32') {
    try {
      const ps = 'Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\' OR Name=\'msedge.exe\' OR Name=\'brave.exe\'" | Where-Object { -not $_.CommandLine -or $_.CommandLine -notmatch "--type=" } | Select-Object ProcessId,Name | ConvertTo-Json -Compress';
      const { stdout } = await execFileP(
        powershellExePath(process.env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { timeout: 3500, windowsHide: true, maxBuffer: 512 * 1024 },
      );
      const raw = String(stdout || '').trim();
      if (raw) {
        const parsed = parseSafeJson(raw);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const row of list) {
          const pid = Number(row?.ProcessId);
          if (!Number.isInteger(pid) || excludePids.has(pid)) continue;
          const name = String(row?.Name || '').toLowerCase();
          const meta = name === 'chrome.exe'
            ? { product: 'chrome', displayName: 'Google Chrome' }
            : name === 'msedge.exe'
              ? { product: 'edge', displayName: 'Microsoft Edge' }
              : name === 'brave.exe'
                ? { product: 'brave', displayName: 'Brave Browser' }
                : null;
          if (meta) {
            results.push({ ...meta, pid, windowCount: 1, debugChannelReady: false });
          }
        }
      }
    } catch { /* ignore */ }
  }
  return results;
}
