#!/usr/bin/env node
// r377: 作者侧推送源 Ed25519 密钥生成、签发封装与离线校验 CLI（零第三方依赖）。
// 复用 server/utils/control-feed-schema.js 全部 Schema 与验签口径。
//
// 用法：
//   node scripts/control-feed-tool.mjs keygen --out-dir <dir>
//   node scripts/control-feed-tool.mjs sign --in <feed.json> --key <priv.pem> [--key-id <id>] --out <signed.json> [--force]
//   node scripts/control-feed-tool.mjs verify --in <file.json> --pub <pub.pem|base64> [--last-seq <n>]
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import fs, { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  ENVELOPE_FORMAT,
  ID_RE,
  MAX_CLI_INPUT_BYTES,
  MAX_FEED_BYTES,
  parseAndVerifyControlFeed,
  validateFeedPayload,
  validateTrustedPublicKey,
} from '../server/utils/control-feed-schema.js';

const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

function fail(code, message) {
  console.error(`[control-feed-tool] ERROR (${code}): ${message}`);
  process.exit(1);
}

function parseCliArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--force' || token === '--help' || token === '-h') {
      flags[token.replace(/^-+/, '')] = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        flags[key] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const val = argv[i + 1];
        if (val === undefined || val.startsWith('--')) {
          fail('INVALID_ARGS', `参数 --${key} 缺少取值`);
        }
        flags[key] = val;
        i += 1;
      }
      continue;
    }
    positional.push(token);
  }
  return { flags, positional };
}

function readSafeRegularFileUtf8(filePath, label, maxBytes = MAX_CLI_INPUT_BYTES) {
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    fail('IO_ERROR', `无法访问${label}: ${err?.code || err?.message || 'unknown'}`);
  }
  if (lst.isSymbolicLink()) {
    fail('SYMLINK_REJECTED', `拒绝读取符号链接作为${label}`);
  }
  if (!lst.isFile()) {
    fail('NOT_REGULAR_FILE', `${label}必须是普通文件`);
  }
  if (lst.size > maxBytes) {
    fail('INPUT_TOO_LARGE', `${label}超过最大读取上限（${maxBytes} 字节）`);
  }
  let fd = null;
  try {
    fd = fs.openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      fail('INPUT_TOO_LARGE', `${label}不是合法普通文件或超过 ${maxBytes} 字节上限`);
    }
    const buf = fs.readFileSync(fd);
    if (buf.length > maxBytes) {
      fail('INPUT_TOO_LARGE', `${label}超过最大读取上限（${maxBytes} 字节）`);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (err) {
    fail('IO_ERROR', `读取${label}失败: ${err?.code || err?.message || 'unknown'}`);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function writeExclusiveFile(filePath, content, mode) {
  // 先用 lstat 检查避免在无 O_NOFOLLOW 平台误随软链
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      const err = new Error('Refusing to overwrite symlink');
      err.code = 'ESYMLINK';
      throw err;
    }
    const err = new Error('File already exists');
    err.code = 'EEXIST';
    throw err;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  let fd = null;
  try {
    fd = fs.openSync(
      filePath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
      mode,
    );
    fs.writeFileSync(fd, content, 'utf8');
    if (process.platform !== 'win32') {
      try { fs.fchmodSync(fd, mode); } catch {}
    }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function writeOutputFile(filePath, content, { force = false } = {}) {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      fail('SYMLINK_REJECTED', '拒绝覆盖符号链接目标文件');
    }
    if (!lst.isFile()) {
      fail('NOT_REGULAR_FILE', '输出路径已存在且不是普通文件');
    }
    if (!force) {
      fail('FILE_EXISTS', '输出文件已存在，如需覆盖请显式传入 --force');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      fail('IO_ERROR', `检查输出路径失败: ${err?.code || err?.message || 'unknown'}`);
    }
  }

  const flags = force
    ? (fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | O_NOFOLLOW)
    : (fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW);

  let fd = null;
  try {
    fd = fs.openSync(filePath, flags, 0o644);
    fs.writeFileSync(fd, content, 'utf8');
  } catch (err) {
    fail('IO_ERROR', `写入输出文件失败: ${err?.code || err?.message || 'unknown'}`);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function handleKeygen(flags) {
  const outDirRaw = flags['out-dir'];
  if (!outDirRaw) {
    fail('INVALID_ARGS', 'keygen 需要提供 --out-dir <dir>');
  }
  const outDir = path.resolve(outDirRaw);

  let dirExists = false;
  try {
    const lst = fs.lstatSync(outDir);
    if (lst.isSymbolicLink()) {
      fail('SYMLINK_REJECTED', '拒绝将符号链接用作 --out-dir');
    }
    if (!lst.isDirectory()) {
      fail('NOT_DIRECTORY', '--out-dir 已存在但不是目录');
    }
    dirExists = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      fail('IO_ERROR', `检查输出目录失败: ${err?.code || err?.message || 'unknown'}`);
    }
  }

  if (!dirExists) {
    try {
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
      const lst = fs.lstatSync(outDir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        fail('SYMLINK_REJECTED', '输出目录校验失败');
      }
      if (process.platform !== 'win32') {
        try { fs.chmodSync(outDir, 0o700); } catch {}
      }
    } catch (err) {
      fail('IO_ERROR', `创建输出目录失败: ${err?.code || err?.message || 'unknown'}`);
    }
  }

  const privPath = path.join(outDir, 'private.pem');
  const pubPath = path.join(outDir, 'public.pem');

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const publicKeyBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

  try {
    writeExclusiveFile(privPath, privatePem, 0o600);
  } catch (err) {
    fail('WRITE_PRIVATE_FAILED', `写入私钥失败（拒绝覆盖已有文件或软链）: ${err?.code || err?.message || 'unknown'}`);
  }

  try {
    writeExclusiveFile(pubPath, publicPem, 0o644);
  } catch (err) {
    fail(
      'WRITE_PUBLIC_FAILED',
      `写入公钥失败（${err?.code || err?.message || 'unknown'}）；请注意已创建的私钥文件需要手动检查并清理: ${privPath}`,
    );
  }

  console.log(JSON.stringify({
    ok: true,
    privateKeyPath: privPath,
    publicKeyPath: pubPath,
    publicKeyBase64,
    ...(process.platform === 'win32'
      ? { windowsAclHint: `icacls "${privPath}" /inheritance:r /grant:r "%USERNAME%:R"` }
      : {}),
  }, null, 2));
}

function handleSign(flags) {
  const inPath = flags.in;
  const keyPath = flags.key;
  const outPath = flags.out;
  const keyId = flags['key-id'];
  const force = flags.force === true;

  if (!inPath || !keyPath || !outPath) {
    fail('INVALID_ARGS', 'sign 需要提供 --in <feed.json> --key <priv.pem> --out <signed.json>');
  }
  if (keyId !== undefined && !ID_RE.test(keyId)) {
    fail('FEED_INVALID_SCHEMA', 'keyId 格式不合法（仅允许 1–80 位 [A-Za-z0-9._-]）');
  }

  const rawFeed = readSafeRegularFileUtf8(path.resolve(inPath), '输入正文文件');
  let parsedFeed;
  try {
    parsedFeed = JSON.parse(rawFeed);
  } catch {
    fail('FEED_INVALID_JSON', '输入正文不是合法 JSON');
  }

  const validated = validateFeedPayload(parsedFeed, { checkExpiry: true });
  if (!validated.ok) {
    fail(validated.code, `输入正文结构校验失败（${validated.reason || validated.code}）`);
  }

  const privPem = readSafeRegularFileUtf8(path.resolve(keyPath), '私钥文件');
  let privKey;
  try {
    privKey = createPrivateKey(privPem);
  } catch {
    fail('INVALID_PRIVATE_KEY', '无法解析私钥文件');
  }
  if (privKey.asymmetricKeyType !== 'ed25519') {
    fail('INVALID_PRIVATE_KEY', `私钥算法必须为 ed25519，收到 ${String(privKey.asymmetricKeyType)}`);
  }

  const payloadStr = JSON.stringify(parsedFeed);
  const signature = cryptoSign(null, Buffer.from(payloadStr, 'utf8'), privKey).toString('base64');
  const envelope = {
    format: ENVELOPE_FORMAT,
    ...(keyId !== undefined ? { keyId } : {}),
    payload: payloadStr,
    signature,
  };

  let outText = JSON.stringify(envelope, null, 2) + '\n';
  if (Buffer.byteLength(outText, 'utf8') > MAX_FEED_BYTES) {
    outText = JSON.stringify(envelope);
  }
  if (Buffer.byteLength(outText, 'utf8') > MAX_FEED_BYTES) {
    fail('FEED_TOO_LARGE', `最终签发信封超过 ${MAX_FEED_BYTES} 字节（64 KiB）硬上限`);
  }

  writeOutputFile(path.resolve(outPath), outText, { force });
  console.log(JSON.stringify({
    ok: true,
    outPath: path.resolve(outPath),
    seq: validated.payload.seq,
    bytes: Buffer.byteLength(outText, 'utf8'),
    ...(keyId !== undefined ? { keyId } : {}),
  }, null, 2));
}

function resolvePublicKeyArg(rawPub) {
  if (!rawPub || typeof rawPub !== 'string') {
    fail('INVALID_ARGS', 'verify 需要提供 --pub <pub.pem|base64>');
  }
  const direct = validateTrustedPublicKey(rawPub);
  if (direct.ok && direct.normalized) {
    return direct.normalized;
  }
  const resolvedPath = path.resolve(rawPub);
  const pemText = readSafeRegularFileUtf8(resolvedPath, '公钥文件');
  let keyObj;
  try {
    keyObj = createPublicKey(pemText);
  } catch {
    fail('INVALID_PUBLIC_KEY', '公钥不是合法 Base64 SPKI，且无法作为 PEM 公钥文件解析');
  }
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    fail('INVALID_PUBLIC_KEY', `公钥算法必须为 ed25519，收到 ${String(keyObj.asymmetricKeyType)}`);
  }
  return keyObj.export({ type: 'spki', format: 'der' }).toString('base64');
}

function handleVerify(flags) {
  const inPath = flags.in;
  const pubArg = flags.pub;
  const lastSeqRaw = flags['last-seq'];

  if (!inPath || !pubArg) {
    fail('INVALID_ARGS', 'verify 需要提供 --in <file.json> --pub <pub.pem|base64>');
  }

  let lastSeq = null;
  if (lastSeqRaw !== undefined) {
    if (!/^\d+$/.test(String(lastSeqRaw))) {
      fail('INVALID_ARGS', '--last-seq 必须为非负整数');
    }
    lastSeq = Number(lastSeqRaw);
    if (!Number.isSafeInteger(lastSeq) || lastSeq < 0) {
      fail('INVALID_ARGS', '--last-seq 必须为合法安全整数');
    }
  }

  const rawText = readSafeRegularFileUtf8(path.resolve(inPath), '待校验文件');
  if (Buffer.byteLength(rawText, 'utf8') > MAX_FEED_BYTES) {
    fail('FEED_TOO_LARGE', `待校验文件 UTF-8 字节数超过 ${MAX_FEED_BYTES} 字节（64 KiB）硬上限`);
  }

  const pubB64 = resolvePublicKeyArg(pubArg);
  const res = parseAndVerifyControlFeed(rawText, {
    trustedPublicKey: pubB64,
    checkExpiry: true,
  });
  if (!res.ok) {
    fail(res.code, `校验失败: ${res.code} (${res.reason || 'invalid'})`);
  }

  if (lastSeq !== null && res.payload.seq <= lastSeq) {
    fail('FEED_REPLAY_DETECTED', `序号 ${res.payload.seq} 未严格大于 --last-seq (${lastSeq})`);
  }

  console.log(JSON.stringify({
    ok: true,
    seq: res.payload.seq,
    ...(res.keyId !== undefined ? { keyId: res.keyId } : {}),
    motdsCount: res.payload.motds.length,
    announcementsCount: res.payload.announcements.length,
    hasRelease: Boolean(res.payload.release),
    releaseVersion: res.payload.release?.version || null,
    releaseLevel: res.payload.release?.level || null,
  }, null, 2));
}

function printUsage() {
  console.log([
    '用法：',
    '  node scripts/control-feed-tool.mjs keygen --out-dir <dir>',
    '  node scripts/control-feed-tool.mjs sign --in <feed.json> --key <priv.pem> [--key-id <id>] --out <signed.json> [--force]',
    '  node scripts/control-feed-tool.mjs verify --in <file.json> --pub <pub.pem|base64> [--last-seq <n>]',
  ].join('\n'));
}

const [, , subCmd, ...restArgs] = process.argv;
const { flags } = parseCliArgs(restArgs);

if (!subCmd || subCmd === '--help' || subCmd === '-h' || flags.help || flags.h) {
  printUsage();
  process.exit(0);
}

if (subCmd === 'keygen') {
  handleKeygen(flags);
} else if (subCmd === 'sign') {
  handleSign(flags);
} else if (subCmd === 'verify') {
  handleVerify(flags);
} else {
  fail('UNKNOWN_COMMAND', `未知子命令: ${subCmd}`);
}
