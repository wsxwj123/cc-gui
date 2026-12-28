// r332 进程外部边界仿真预加载（仅用于隔离测试子进程 --import）：
// 1. 控制 dns.lookup / dns.resolve*：对受控测试域名返回合成公网 IP、私网回绑 IP 或 ENOTFOUND 错误
// 2. 控制 net.Socket.prototype.connect：将合成公网 IP / 受控主机 443 流量透明导向本地可控 HTTPS 桩，
//    硬拒一切受保护端口 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799} 与真实公网出站
// 3. 绝不导入或 mock 任何项目内部模块
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const HTTPS_STUB_PORT = Number(process.env.R332_HTTPS_STUB_PORT || '0');
const RULES_FILE = process.env.R332_RULES_FILE || '';
const EVENT_LOG_FILE = process.env.R332_NET_LOG_FILE || '';
const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);

const SYNTHETIC_HOST_IPS = new Map([
  ['api.github.com', '140.82.114.5'],
  ['raw.githubusercontent.com', '185.199.108.133'],
  ['github.com', '140.82.114.4'],
  ['gitee.com', '180.76.198.77'],
  ['redirect-to-internal.r332.example', '93.184.216.34'],
  ['mirror.r332.example', '93.184.216.35'],
]);

const SYNTHETIC_PUBLIC_SET = new Set([
  '140.82.114.5', '185.199.108.133', '140.82.114.4',
  '180.76.198.77', '93.184.216.34', '93.184.216.35',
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
  return net.isIP(String(h || '')) !== 0;
}

function makeDnsNotFound(hostname) {
  const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
  err.code = 'ENOTFOUND';
  err.errno = -3008;
  err.syscall = 'getaddrinfo';
  err.hostname = hostname;
  return err;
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

function resolveSynthetic(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  const rules = readRules();
  const nxHosts = new Set((rules.nxHosts || []).map((x) => String(x).toLowerCase()));
  if (nxHosts.has(h) || h.endsWith('.invalid')) {
    return { error: makeDnsNotFound(h) };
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
  if (rules.offlineAllUnknown) {
    return { error: makeDnsNotFound(h) };
  }
  return { ips: [{ address: '93.184.216.34', family: 4 }] };
}

// ---- 1. DNS 外部边界拦截 ----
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
  if (res.error) {
    logNetEvent({ kind: 'dns-fail', hostname, code: res.error.code });
    queueMicrotask(() => cb(res.error));
    return;
  }

  const ips = res.ips;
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
  const cb = typeof options === 'function' ? options : callback;
  const res = resolveSynthetic(hostname);
  if (res.error) {
    queueMicrotask(() => cb(res.error));
    return;
  }
  const ips = res.ips.filter((x) => x.family === 4).map((x) => x.address);
  queueMicrotask(() => cb(null, ips));
};

dns.resolve6 = function patchedResolve6(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  const res = resolveSynthetic(hostname);
  if (res.error) {
    queueMicrotask(() => cb(res.error));
    return;
  }
  const ips = res.ips.filter((x) => x.family === 6).map((x) => x.address);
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

  if (opts.path) return origConnect.apply(this, args);

  const port = Number(opts.port);
  const host = String(opts.host || '127.0.0.1');

  if (PROTECTED_PORTS.has(port)) {
    logNetEvent({ kind: 'blocked-protected-port', host, port });
    const err = makeEconnRefused(`r332 拒绝受保护端口 ${port}`, host, port);
    queueMicrotask(() => this.destroy(err));
    return this;
  }

  if (isLoopbackHost(host)) {
    return origConnect.apply(this, args);
  }

  const rules = readRules();
  const isSynthetic = SYNTHETIC_PUBLIC_SET.has(host);
  const isKnownHost = SYNTHETIC_HOST_IPS.has(host.toLowerCase());
  const invokeOrig = (nextOpts) => {
    if (wrappedArray) return origConnect.call(this, cb ? [nextOpts, cb] : [nextOpts]);
    return cb ? origConnect.call(this, nextOpts, cb) : origConnect.call(this, nextOpts);
  };

  if (!rules.blockStubHttps && (isSynthetic || isKnownHost) && port === 443 && HTTPS_STUB_PORT > 0) {
    logNetEvent({ kind: 'reroute-https', origHost: host, origPort: port, stubPort: HTTPS_STUB_PORT });
    const nextOpts = { ...opts, host: '127.0.0.1', port: HTTPS_STUB_PORT, lookup: undefined };
    delete nextOpts.family;
    return invokeOrig(nextOpts);
  }

  logNetEvent({ kind: 'blocked-connect', host, port });
  const err = makeEconnRefused(`r332 离线环境阻断连接 ${host}:${port}`, host, port);
  queueMicrotask(() => this.destroy(err));
  return this;
};

syncBuiltinESMExports();
