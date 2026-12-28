// r331b 进程外部边界仿真预加载（仅用于隔离测试子进程 --import）：
// 1. 控制 Node 内置 dns：模拟域名解析失败、3s+ 超时（触发 MB_DNS_RESOLVE_FAILED），
//    并将白名单下载域映射到合成公网 IP 供离线可控 HTTPS 桩处理；
// 2. 控制 Node 内置 net.Socket.prototype.connect：将合成公网 IP:443 透明导至本地可控 HTTPS 桩，
//    支持模拟直连失败（验证 1 次安全代理回退），硬拒受保护端口 {6677,6689,6710,8788,8789,8790,8798,8799} 与未知公网出站；
// 3. 按需覆写 Node 内置 fs.statfs / statfsSync 模拟磁盘剩余空间不足（<1024 MiB -> 507 MB_DISK_FULL）；
// 4. 绝不导入或 mock 任何项目内部模块。
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const HTTPS_STUB_PORT = Number(process.env.R331B_HTTPS_STUB_PORT || '0');
const RULES_FILE = process.env.R331B_RULES_FILE || '';
const EVENT_LOG_FILE = process.env.R331B_NET_LOG_FILE || '';
const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);

const SYNTHETIC_HOST_IPS = new Map([
  ['registry.npmmirror.com', '203.0.113.10'],
  ['cdn.npmmirror.com', '203.0.113.11'],
  ['storage.googleapis.com', '203.0.113.20'],
  ['edgedl.me.gvt1.com', '203.0.113.21'],
  ['googlechromelabs.github.io', '203.0.113.22'],
  ['commondatastorage.googleapis.com', '203.0.113.23'],
  ['evil.untrusted.invalid', '203.0.113.99'],
  ['example.com', '93.184.216.34'],
]);

const SYNTHETIC_PUBLIC_SET = new Set(SYNTHETIC_HOST_IPS.values());

function readRules() {
  if (!RULES_FILE) return {};
  try {
    return JSON.parse(fs.readFileSync(RULES_FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}

function logEvent(evt) {
  if (!EVENT_LOG_FILE) return;
  try {
    fs.appendFileSync(EVENT_LOG_FILE, `${JSON.stringify({ at: Date.now(), ...evt })}\n`);
  } catch { /* ignore */ }
}

function isLoopbackHost(h) {
  const s = String(h || '').toLowerCase();
  return s === '127.0.0.1' || s === 'localhost' || s === '::1' || s === '::ffff:127.0.0.1';
}

function isIpLiteral(h) {
  return net.isIP(String(h || '')) !== 0;
}

function makeDnsError(hostname, code = 'ENOTFOUND') {
  const err = new Error(`getaddrinfo ${code} ${hostname}`);
  err.code = code;
  err.errno = -3008;
  err.syscall = 'getaddrinfo';
  err.hostname = hostname;
  return err;
}

function makeConnError(msg, host, port, code = 'ECONNREFUSED') {
  const err = new Error(msg);
  err.code = code;
  err.errno = -61;
  err.syscall = 'connect';
  err.address = host;
  err.port = port;
  return err;
}

function resolveSynthetic(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  const rules = readRules();
  const slowHosts = rules.slowHosts || {};
  if (slowHosts[h]) {
    return { delayMs: Number(slowHosts[h]) || 4500, error: makeDnsError(h, 'ETIMEDOUT') };
  }
  const nxHosts = new Set((rules.nxHosts || []).map((x) => String(x).toLowerCase()));
  if (nxHosts.has(h) || h.endsWith('.nx.invalid')) {
    return { error: makeDnsError(h, 'ENOTFOUND') };
  }
  const overrides = rules.dnsHosts || {};
  if (overrides[h]) {
    const arr = Array.isArray(overrides[h]) ? overrides[h] : [overrides[h]];
    return {
      ips: arr.map((address) => ({
        address: String(address),
        family: net.isIP(String(address)) === 6 ? 6 : 4,
      })),
    };
  }
  if (SYNTHETIC_HOST_IPS.has(h)) {
    return { ips: [{ address: SYNTHETIC_HOST_IPS.get(h), family: 4 }] };
  }
  if (rules.offlineAllUnknown !== false) {
    return { error: makeDnsError(h, 'ENOTFOUND') };
  }
  return { ips: [{ address: '93.184.216.34', family: 4 }] };
}

// ---- 1. DNS 外部边界控制 ----
const origLookup = dns.lookup.bind(dns);
dns.lookup = function patchedLookup(hostname, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof opts === 'function') {
    cb = opts;
    opts = {};
  } else if (typeof opts === 'number') {
    opts = { family: opts };
  } else {
    opts = opts || {};
  }

  if (!hostname || isLoopbackHost(hostname) || isIpLiteral(hostname)) {
    return origLookup(hostname, opts, cb);
  }

  const res = resolveSynthetic(hostname);
  if (res.delayMs) {
    logEvent({ kind: 'dns-slow', hostname, delayMs: res.delayMs });
    setTimeout(() => cb(res.error), res.delayMs).unref();
    return;
  }
  if (res.error) {
    logEvent({ kind: 'dns-fail', hostname, code: res.error.code });
    queueMicrotask(() => cb(res.error));
    return;
  }

  const ips = res.ips;
  logEvent({ kind: 'dns', hostname, ips: ips.map((x) => x.address) });
  queueMicrotask(() => {
    const filtered = opts.family === 4 || opts.family === 6
      ? ips.filter((x) => x.family === opts.family)
      : ips;
    const chosen = filtered.length ? filtered : ips;
    if (opts.all) {
      cb(null, chosen.map((x) => ({ address: x.address, family: x.family })));
    } else {
      cb(null, chosen[0].address, chosen[0].family);
    }
  });
};

dns.promises.lookup = function patchedPromisesLookup(hostname, options) {
  return new Promise((resolve, reject) => {
    dns.lookup(hostname, options, (err, addressOrList, family) => {
      if (err) return reject(err);
      if (Array.isArray(addressOrList)) return resolve(addressOrList);
      return resolve({ address: addressOrList, family });
    });
  });
};

dns.resolve4 = function patchedResolve4(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  const res = resolveSynthetic(hostname);
  if (res.delayMs) {
    setTimeout(() => cb(res.error), res.delayMs).unref();
    return;
  }
  if (res.error) {
    queueMicrotask(() => cb(res.error));
    return;
  }
  queueMicrotask(() => cb(null, res.ips.filter((x) => x.family === 4).map((x) => x.address)));
};

dns.resolve6 = function patchedResolve6(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  const res = resolveSynthetic(hostname);
  if (res.delayMs) {
    setTimeout(() => cb(res.error), res.delayMs).unref();
    return;
  }
  if (res.error) {
    queueMicrotask(() => cb(res.error));
    return;
  }
  queueMicrotask(() => cb(null, res.ips.filter((x) => x.family === 6).map((x) => x.address)));
};

dns.promises.resolve4 = (h) => new Promise((res, rej) => dns.resolve4(h, (e, v) => (e ? rej(e) : res(v))));
dns.promises.resolve6 = (h) => new Promise((res, rej) => dns.resolve6(h, (e, v) => (e ? rej(e) : res(v))));

// ---- 2. TCP 出站边界控制 ----
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function patchedConnect(...args) {
  let opts = null;
  let cb = null;
  let wrappedArray = false;
  if (Array.isArray(args[0])) {
    const inner = args[0];
    if (typeof inner[0] === 'object' && inner[0] !== null) {
      opts = { ...inner[0] };
      cb = typeof inner[1] === 'function' ? inner[1] : null;
      wrappedArray = true;
    } else if (typeof inner[0] === 'number' || (typeof inner[0] === 'string' && /^\d+$/.test(inner[0]))) {
      opts = { port: Number(inner[0]) };
      if (typeof inner[1] === 'string') {
        opts.host = inner[1];
        cb = typeof inner[2] === 'function' ? inner[2] : null;
      } else if (typeof inner[1] === 'function') {
        cb = inner[1];
      }
      wrappedArray = true;
    } else {
      return origConnect.apply(this, args);
    }
  } else if (typeof args[0] === 'object' && args[0] !== null) {
    opts = { ...args[0] };
    cb = typeof args[1] === 'function' ? args[1] : null;
  } else if (typeof args[0] === 'number' || (typeof args[0] === 'string' && /^\d+$/.test(args[0]))) {
    opts = { port: Number(args[0]) };
    if (typeof args[1] === 'string') {
      opts.host = args[1];
      cb = typeof args[2] === 'function' ? args[2] : null;
    } else if (typeof args[1] === 'function') {
      cb = args[1];
    }
  } else {
    return origConnect.apply(this, args);
  }

  if (opts.path) return origConnect.apply(this, args);

  const port = Number(opts.port);
  const host = String(opts.host || '127.0.0.1');

  if (PROTECTED_PORTS.has(port)) {
    logEvent({ kind: 'blocked-protected-port', host, port });
    const err = makeConnError(`r331b 拒绝受保护端口 ${port}`, host, port);
    queueMicrotask(() => this.destroy(err));
    return this;
  }

  if (isLoopbackHost(host)) {
    return origConnect.apply(this, args);
  }

  const rules = readRules();
  const rejectDirect = new Set((rules.rejectDirectHosts || []).map((x) => String(x).toLowerCase()));
  if (rejectDirect.has(host.toLowerCase()) || rejectDirect.has('*')) {
    logEvent({ kind: 'reject-direct', host, port });
    const err = makeConnError(`r331b 模拟直连失败 ${host}:${port}`, host, port);
    queueMicrotask(() => this.destroy(err));
    return this;
  }

  const isSynthetic = SYNTHETIC_PUBLIC_SET.has(host) || SYNTHETIC_HOST_IPS.has(host.toLowerCase());
  const invokeOrig = (nextOpts) => {
    if (wrappedArray) return origConnect.call(this, cb ? [nextOpts, cb] : [nextOpts]);
    return cb ? origConnect.call(this, nextOpts, cb) : origConnect.call(this, nextOpts);
  };

  if (!rules.blockStubHttps && isSynthetic && port === 443 && HTTPS_STUB_PORT > 0) {
    logEvent({ kind: 'reroute-https', origHost: host, origPort: port, stubPort: HTTPS_STUB_PORT });
    const nextOpts = { ...opts, host: '127.0.0.1', port: HTTPS_STUB_PORT, lookup: undefined };
    delete nextOpts.family;
    return invokeOrig(nextOpts);
  }

  logEvent({ kind: 'blocked-connect', host, port });
  const err = makeConnError(`r331b 离线环境阻断连接 ${host}:${port}`, host, port);
  queueMicrotask(() => this.destroy(err));
  return this;
};

// ---- 3. 磁盘空间外部边界仿真（仅测试 MB_DISK_FULL 时激活） ----
const origStatfs = fs.statfs ? fs.statfs.bind(fs) : null;
const origStatfsSync = fs.statfsSync ? fs.statfsSync.bind(fs) : null;
const origPromisesStatfs = fs.promises?.statfs ? fs.promises.statfs.bind(fs.promises) : null;

function makeLowDiskStat(orig, fakeFreeBytes) {
  const bsize = Number(orig?.bsize || 4096);
  const availBlocks = Math.floor(Number(fakeFreeBytes) / bsize);
  return {
    ...orig,
    bsize,
    bavail: availBlocks,
    bfree: availBlocks,
  };
}

if (origStatfs) {
  fs.statfs = function patchedStatfs(p, opts, cb) {
    const callback = typeof opts === 'function' ? opts : cb;
    const options = typeof opts === 'function' ? undefined : opts;
    const rules = readRules();
    if (rules.fakeFreeBytes === undefined || rules.fakeFreeBytes === null) {
      return options ? origStatfs(p, options, callback) : origStatfs(p, callback);
    }
    const handler = (err, stat) => {
      if (err) return callback(err);
      return callback(null, makeLowDiskStat(stat, rules.fakeFreeBytes));
    };
    return options ? origStatfs(p, options, handler) : origStatfs(p, handler);
  };
}

if (origStatfsSync) {
  fs.statfsSync = function patchedStatfsSync(p, opts) {
    const stat = opts ? origStatfsSync(p, opts) : origStatfsSync(p);
    const rules = readRules();
    if (rules.fakeFreeBytes === undefined || rules.fakeFreeBytes === null) return stat;
    return makeLowDiskStat(stat, rules.fakeFreeBytes);
  };
}

if (origPromisesStatfs) {
  fs.promises.statfs = async function patchedPromisesStatfs(p, opts) {
    const stat = opts ? await origPromisesStatfs(p, opts) : await origPromisesStatfs(p);
    const rules = readRules();
    if (rules.fakeFreeBytes === undefined || rules.fakeFreeBytes === null) return stat;
    return makeLowDiskStat(stat, rules.fakeFreeBytes);
  };
}

syncBuiltinESMExports();
