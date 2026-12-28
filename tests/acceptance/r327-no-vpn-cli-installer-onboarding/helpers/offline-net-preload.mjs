// r327 进程外部边界仿真预加载（仅用于隔离测试子进程 --import）：
// 1. 重写 dns.lookup / dns.resolve* 返回可控合成 IP（默认合成公网 IP，也可按用例注入混合私网/元数据/NAT64 IP）
// 2. 重写 net.Socket.prototype.connect 将合成公网 IP / 非回环 443 流量透明导至本地可控 HTTPS 桩，
//    将 80 端口降级流量导至本地 HTTP 拒收记录桩，并硬拒一切受保护端口与真实外网出站
// 3. 在磁盘空间模拟模式下重写 fs.statfs* 返回 < 1 GiB 可用空间
// 4. 绝不导入或 mock 任何项目内部业务模块
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const HTTPS_STUB_PORT = Number(process.env.R327_HTTPS_STUB_PORT || '0');
const HTTP_STUB_PORT = Number(process.env.R327_HTTP_STUB_PORT || '0');
const RULES_FILE = process.env.R327_RULES_FILE || '';
const EVENT_LOG_FILE = process.env.R327_NET_LOG_FILE || '';
const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);

const SYNTHETIC_HOST_IPS = [
  ['npmmirror', '47.96.10.1'],
  ['taobao', '47.96.10.1'],
  ['tencent', '119.29.10.1'],
  ['huawei', '114.114.10.1'],
  ['npmjs.org', '104.16.10.1'],
  ['downloads.claude.ai', '160.79.10.1'],
  ['claude.ai', '160.79.10.1'],
  ['storage.googleapis.com', '160.79.10.2'],
  ['s3.amazonaws.com', '52.216.10.1'],
];

const SYNTHETIC_PUBLIC_SET = new Set([
  '47.96.10.1', '119.29.10.1', '114.114.10.1', '104.16.10.1',
  '160.79.10.1', '160.79.10.2', '52.216.10.1', '93.184.216.34',
]);

function readRules() {
  if (!RULES_FILE) return {};
  try {
    return JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function logNetEvent(evt) {
  if (!EVENT_LOG_FILE) return;
  try {
    fs.appendFileSync(EVENT_LOG_FILE, JSON.stringify({ at: Date.now(), ...evt }) + '\n');
  } catch {
    // ignore
  }
}

function isLoopbackHost(h) {
  const s = String(h || '').toLowerCase();
  return s === '127.0.0.1' || s === 'localhost' || s === '::1' || s === '::ffff:127.0.0.1';
}

function isIpLiteral(h) {
  const s = String(h || '');
  return net.isIP(s) !== 0;
}

function resolveSyntheticIps(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  const rules = readRules();
  const overrides = rules.dnsHosts || {};
  if (overrides[h]) {
    const arr = Array.isArray(overrides[h]) ? overrides[h] : [overrides[h]];
    return arr.map((address) => ({
      address: String(address),
      family: net.isIP(String(address)) === 6 ? 6 : 4,
    }));
  }
  for (const [sub, ip] of Object.entries(overrides)) {
    if (sub.startsWith('*.') && h.endsWith(sub.slice(1))) {
      const arr = Array.isArray(ip) ? ip : [ip];
      return arr.map((address) => ({
        address: String(address),
        family: net.isIP(String(address)) === 6 ? 6 : 4,
      }));
    }
  }
  for (const [kw, ip] of SYNTHETIC_HOST_IPS) {
    if (h.includes(kw)) return [{ address: ip, family: 4 }];
  }
  return [{ address: '93.184.216.34', family: 4 }];
}

function makeEconnRefused(msg, addr, port) {
  const err = new Error(msg);
  err.code = 'ECONNREFUSED';
  err.errno = -61;
  err.syscall = 'connect';
  err.address = addr;
  err.port = port;
  return err;
}

// ---- 1. DNS 拦截 ----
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

  const ips = resolveSyntheticIps(hostname);
  logNetEvent({ kind: 'dns', hostname, ips: ips.map((x) => x.address) });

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
  let cb = typeof options === 'function' ? options : callback;
  const ips = resolveSyntheticIps(hostname).filter((x) => x.family === 4).map((x) => x.address);
  logNetEvent({ kind: 'resolve4', hostname, ips });
  queueMicrotask(() => cb(null, ips));
};

dns.resolve6 = function patchedResolve6(hostname, options, callback) {
  let cb = typeof options === 'function' ? options : callback;
  const ips = resolveSyntheticIps(hostname).filter((x) => x.family === 6).map((x) => x.address);
  logNetEvent({ kind: 'resolve6', hostname, ips });
  queueMicrotask(() => cb(null, ips));
};

dns.promises.resolve4 = (h) => new Promise((res, rej) => dns.resolve4(h, (e, v) => (e ? rej(e) : res(v))));
dns.promises.resolve6 = (h) => new Promise((res, rej) => dns.resolve6(h, (e, v) => (e ? rej(e) : res(v))));

// ---- 2. TCP 出站重路由与受保护端口硬拒 ----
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

  // Unix domain socket 放行
  if (opts.path) return origConnect.apply(this, args);

  const port = Number(opts.port);
  const host = String(opts.host || '127.0.0.1');

  if (PROTECTED_PORTS.has(port)) {
    logNetEvent({ kind: 'blocked-protected-port', host, port });
    const err = makeEconnRefused(`r327 拒绝受保护端口 ${port}`, host, port);
    queueMicrotask(() => this.destroy(err));
    return this;
  }

  if (isLoopbackHost(host)) {
    return origConnect.apply(this, args);
  }

  // 检查是否需要重路由到本地离线桩
  const isSynthetic = SYNTHETIC_PUBLIC_SET.has(host);
  const isHostname = !isIpLiteral(host);
  const invokeOrig = (nextOpts) => {
    if (wrappedArray) return origConnect.call(this, cb ? [nextOpts, cb] : [nextOpts]);
    return cb ? origConnect.call(this, nextOpts, cb) : origConnect.call(this, nextOpts);
  };

  if ((isSynthetic || isHostname) && port === 443 && HTTPS_STUB_PORT > 0) {
    logNetEvent({ kind: 'reroute-https', origHost: host, origPort: port, stubPort: HTTPS_STUB_PORT });
    const nextOpts = { ...opts, host: '127.0.0.1', port: HTTPS_STUB_PORT, lookup: undefined };
    delete nextOpts.family;
    return invokeOrig(nextOpts);
  }

  if ((isSynthetic || isHostname) && port === 80 && HTTP_STUB_PORT > 0) {
    logNetEvent({ kind: 'reroute-http-downgrade', origHost: host, origPort: port, stubPort: HTTP_STUB_PORT });
    const nextOpts = { ...opts, host: '127.0.0.1', port: HTTP_STUB_PORT, lookup: undefined };
    delete nextOpts.family;
    return invokeOrig(nextOpts);
  }

  // 其它非回环连接一律离线拒绝并记录（私网/元数据/非 443/真实公网）
  logNetEvent({ kind: 'blocked-connect', host, port });
  const err = makeEconnRefused(`r327 离线环境阻断连接 ${host}:${port}`, host, port);
  queueMicrotask(() => this.destroy(err));
  return this;
};

// ---- 3. 磁盘可用空间低水位仿真 ----
function maybeFakeStatFs() {
  const rules = readRules();
  if (typeof rules.diskFreeBytes !== 'number') return null;
  const bsize = 4096;
  const bavail = Math.max(0, Math.floor(rules.diskFreeBytes / bsize));
  return {
    type: 0,
    bsize,
    blocks: Math.max(bavail + 1024, 1000000),
    bfree: bavail,
    bavail,
    files: 100000,
    ffree: 90000,
  };
}

if (typeof fs.statfsSync === 'function') {
  const origStatfsSync = fs.statfsSync.bind(fs);
  fs.statfsSync = function patchedStatfsSync(p, opts) {
    const fake = maybeFakeStatFs();
    if (fake) return fake;
    return origStatfsSync(p, opts);
  };
}
if (typeof fs.statfs === 'function') {
  const origStatfs = fs.statfs.bind(fs);
  fs.statfs = function patchedStatfs(p, opts, cb) {
    const callback = typeof opts === 'function' ? opts : cb;
    const fake = maybeFakeStatFs();
    if (fake) {
      queueMicrotask(() => callback(null, fake));
      return;
    }
    return typeof opts === 'function' ? origStatfs(p, opts) : origStatfs(p, opts, cb);
  };
}
if (fs.promises && typeof fs.promises.statfs === 'function') {
  const origPStatfs = fs.promises.statfs.bind(fs.promises);
  fs.promises.statfs = async function patchedPStatfs(p, opts) {
    const fake = maybeFakeStatFs();
    if (fake) return fake;
    return origPStatfs(p, opts);
  };
}

syncBuiltinESMExports();
