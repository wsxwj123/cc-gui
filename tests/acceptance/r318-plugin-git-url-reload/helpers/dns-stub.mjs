// r318 黑盒验收测试外部环境级 DNS 解析桩（通过 node --import 注入子进程启动边界）
// 仅按测试临时目录中的 R318_DNS_MAP_FILE 查表控制指定测试域名的 A/AAAA 解析结果，
// 不导入任何项目内部模块；127.0.0.1 / ::1 与未配置域名走原系统 DNS（或按配置返回 ENOTFOUND）。
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const MAP_FILE = process.env.R318_DNS_MAP_FILE;
const LOG_FILE = process.env.R318_DNS_LOG_FILE;

if (MAP_FILE) {
  const origLookup = dns.lookup.bind(dns);
  const origResolve4 = dns.resolve4.bind(dns);
  const origResolve6 = dns.resolve6.bind(dns);
  const origResolve = dns.resolve.bind(dns);
  const origPLookup = dnsPromises.lookup.bind(dnsPromises);
  const origPResolve4 = dnsPromises.resolve4.bind(dnsPromises);
  const origPResolve6 = dnsPromises.resolve6.bind(dnsPromises);
  const origPResolve = dnsPromises.resolve.bind(dnsPromises);

  const origResolverResolve4 = dns.Resolver.prototype.resolve4;
  const origResolverResolve6 = dns.Resolver.prototype.resolve6;
  const origResolverResolve = dns.Resolver.prototype.resolve;
  const origPResolverResolve4 = dnsPromises.Resolver.prototype.resolve4;
  const origPResolverResolve6 = dnsPromises.Resolver.prototype.resolve6;
  const origPResolverResolve = dnsPromises.Resolver.prototype.resolve;

  const logDns = (op, hostname, result) => {
    if (!LOG_FILE) return;
    try {
      fs.appendFileSync(LOG_FILE, `${JSON.stringify({ t: Date.now(), op, hostname, result })}\n`);
    } catch {}
  };

  const readMap = () => {
    try {
      return JSON.parse(fs.readFileSync(MAP_FILE, 'utf8'));
    } catch {
      return { hosts: {}, defaultUnresolved: false };
    }
  };

  const makeDnsError = (code, syscall, hostname) => {
    const err = new Error(`${syscall} ${code} ${hostname}`);
    err.code = code;
    err.syscall = syscall;
    err.hostname = hostname;
    return err;
  };

  /**
   * 查表返回：{ hit: false } 或 { hit: true, error?: string, ipv4: string[], ipv6: string[] }
   * 永不拦截字面 IP（如 127.0.0.1 / ::1）以免影响测试后端监听与本地回环连接。
   */
  const lookupEntry = (hostname) => {
    if (typeof hostname !== 'string') return { hit: false };
    const clean = hostname.trim().toLowerCase().replace(/\.$/, '');
    if (!clean || net.isIP(clean) !== 0 || clean === 'localhost') {
      return { hit: false };
    }
    const cfg = readMap();
    const hosts = (cfg && typeof cfg.hosts === 'object' && cfg.hosts) || {};
    if (Object.prototype.hasOwnProperty.call(hosts, clean)) {
      const rec = hosts[clean];
      if (!rec || rec.error) {
        return { hit: true, error: (rec && rec.error) || 'ENOTFOUND', ipv4: [], ipv6: [] };
      }
      return {
        hit: true,
        ipv4: Array.isArray(rec.ipv4) ? rec.ipv4 : [],
        ipv6: Array.isArray(rec.ipv6) ? rec.ipv6 : [],
      };
    }
    if (cfg && cfg.defaultUnresolved) {
      return { hit: true, error: 'ENOTFOUND', ipv4: [], ipv6: [] };
    }
    return { hit: false };
  };

  const buildLookupRecords = (entry, familyOpt) => {
    const fam = familyOpt === 4 || familyOpt === 'IPv4' ? 4 : (familyOpt === 6 || familyOpt === 'IPv6' ? 6 : 0);
    const out = [];
    if (fam === 0 || fam === 4) {
      for (const addr of entry.ipv4) out.push({ address: addr, family: 4 });
    }
    if (fam === 0 || fam === 6) {
      for (const addr of entry.ipv6) out.push({ address: addr, family: 6 });
    }
    return out;
  };

  const formatResolve = (addrs, options) => {
    if (options && typeof options === 'object' && options.ttl) {
      return addrs.map((address) => ({ address, ttl: 60 }));
    }
    return [...addrs];
  };

  const stubLookupPromise = async (hostname, options) => {
    const entry = lookupEntry(hostname);
    if (!entry.hit) return origPLookup(hostname, options);
    const opts = typeof options === 'number' ? { family: options } : (options || {});
    if (entry.error) {
      logDns('lookup', hostname, { error: entry.error });
      throw makeDnsError(entry.error, 'getaddrinfo', hostname);
    }
    const records = buildLookupRecords(entry, opts.family || 0);
    if (!records.length) {
      logDns('lookup', hostname, { error: 'ENOTFOUND' });
      throw makeDnsError('ENOTFOUND', 'getaddrinfo', hostname);
    }
    logDns('lookup', hostname, { records });
    return opts.all ? records : records[0];
  };

  const stubLookupCb = (hostname, options, callback) => {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    const entry = lookupEntry(hostname);
    if (!entry.hit) return origLookup(hostname, opts, cb);
    const normOpts = typeof opts === 'number' ? { family: opts } : (opts || {});
    queueMicrotask(() => {
      if (entry.error) {
        logDns('lookup_cb', hostname, { error: entry.error });
        cb(makeDnsError(entry.error, 'getaddrinfo', hostname));
        return;
      }
      const records = buildLookupRecords(entry, normOpts.family || 0);
      if (!records.length) {
        logDns('lookup_cb', hostname, { error: 'ENOTFOUND' });
        cb(makeDnsError('ENOTFOUND', 'getaddrinfo', hostname));
        return;
      }
      logDns('lookup_cb', hostname, { records });
      if (normOpts.all) cb(null, records);
      else cb(null, records[0].address, records[0].family);
    });
    return undefined;
  };

  const stubResolveFamilyPromise = (family, origFn) => async (hostname, options) => {
    const entry = lookupEntry(hostname);
    if (!entry.hit) return origFn(hostname, options);
    const syscall = family === 4 ? 'queryA' : 'queryAaaa';
    if (entry.error) {
      logDns(syscall, hostname, { error: entry.error });
      throw makeDnsError(entry.error, syscall, hostname);
    }
    const list = family === 4 ? entry.ipv4 : entry.ipv6;
    if (!list.length) {
      logDns(syscall, hostname, { error: 'ENODATA' });
      throw makeDnsError('ENODATA', syscall, hostname);
    }
    logDns(syscall, hostname, { addrs: list });
    return formatResolve(list, options);
  };

  const stubResolveFamilyCb = (family, origFn) => function stubbedResolveCb(hostname, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = undefined;
    }
    const entry = lookupEntry(hostname);
    if (!entry.hit) return origFn.call(this, hostname, ...(opts !== undefined ? [opts, cb] : [cb]));
    const syscall = family === 4 ? 'queryA' : 'queryAaaa';
    queueMicrotask(() => {
      if (entry.error) {
        logDns(syscall, hostname, { error: entry.error });
        cb(makeDnsError(entry.error, syscall, hostname));
        return;
      }
      const list = family === 4 ? entry.ipv4 : entry.ipv6;
      if (!list.length) {
        logDns(syscall, hostname, { error: 'ENODATA' });
        cb(makeDnsError('ENODATA', syscall, hostname));
        return;
      }
      logDns(syscall, hostname, { addrs: list });
      cb(null, formatResolve(list, opts));
    });
    return undefined;
  };

  const stubResolveGenericPromise = (origFn) => async (hostname, rrtype = 'A') => {
    if (rrtype === 'A') return stubResolveFamilyPromise(4, origPResolve4)(hostname);
    if (rrtype === 'AAAA') return stubResolveFamilyPromise(6, origPResolve6)(hostname);
    return origFn(hostname, rrtype);
  };

  const stubResolveGenericCb = (origFn) => function stubbedGeneric(hostname, rrtype, callback) {
    let rt = rrtype;
    let cb = callback;
    if (typeof rt === 'function') {
      cb = rt;
      rt = 'A';
    }
    if (rt === 'A') return stubResolveFamilyCb(4, origResolve4).call(this, hostname, cb);
    if (rt === 'AAAA') return stubResolveFamilyCb(6, origResolve6).call(this, hostname, cb);
    return origFn.call(this, hostname, rt, cb);
  };

  dns.lookup = stubLookupCb;
  dns.resolve4 = stubResolveFamilyCb(4, origResolve4);
  dns.resolve6 = stubResolveFamilyCb(6, origResolve6);
  dns.resolve = stubResolveGenericCb(origResolve);

  dnsPromises.lookup = stubLookupPromise;
  dnsPromises.resolve4 = stubResolveFamilyPromise(4, origPResolve4);
  dnsPromises.resolve6 = stubResolveFamilyPromise(6, origPResolve6);
  dnsPromises.resolve = stubResolveGenericPromise(origPResolve);

  // 同步 dns.promises 与 node:dns/promises 的引用
  if (dns.promises && dns.promises !== dnsPromises) {
    dns.promises.lookup = stubLookupPromise;
    dns.promises.resolve4 = dnsPromises.resolve4;
    dns.promises.resolve6 = dnsPromises.resolve6;
    dns.promises.resolve = dnsPromises.resolve;
  }

  dns.Resolver.prototype.resolve4 = stubResolveFamilyCb(4, origResolverResolve4);
  dns.Resolver.prototype.resolve6 = stubResolveFamilyCb(6, origResolverResolve6);
  dns.Resolver.prototype.resolve = stubResolveGenericCb(origResolverResolve);

  dnsPromises.Resolver.prototype.resolve4 = function r4(hostname, options) {
    return stubResolveFamilyPromise(4, origPResolverResolve4.bind(this))(hostname, options);
  };
  dnsPromises.Resolver.prototype.resolve6 = function r6(hostname, options) {
    return stubResolveFamilyPromise(6, origPResolverResolve6.bind(this))(hostname, options);
  };
  dnsPromises.Resolver.prototype.resolve = function rGen(hostname, rrtype = 'A') {
    return stubResolveGenericPromise(origPResolverResolve.bind(this))(hostname, rrtype);
  };

  try { syncBuiltinESMExports(); } catch {}
}
