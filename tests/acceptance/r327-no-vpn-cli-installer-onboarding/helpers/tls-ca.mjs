// r327 临时自签名根 CA 与动态 SNI 服务端证书签发器（纯测试环境，不关闭 TLS 校验）
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';

function sanitizeHostForFile(host) {
  return String(host || 'localhost').toLowerCase().replace(/[^a-z0-9.-]/g, '_').slice(0, 80);
}

function isIpLiteral(host) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':');
}

export function createTestCA(tlsDir) {
  fs.mkdirSync(tlsDir, { recursive: true });
  const caKeyPath = path.join(tlsDir, 'ca.key');
  const caCertPath = path.join(tlsDir, 'ca.crt');

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', caKeyPath,
    '-out', caCertPath,
    '-days', '2',
    '-subj', '/CN=cgui-r327-offline-test-ca',
  ], { stdio: 'ignore' });

  const contextCache = new Map();
  let serialCounter = 100;

  function issueForHost(rawHost) {
    const host = String(rawHost || 'localhost').toLowerCase().replace(/:\d+$/, '').trim() || 'localhost';
    if (contextCache.has(host)) return contextCache.get(host);

    const safe = sanitizeHostForFile(host);
    const serial = (serialCounter += 1);
    const keyPath = path.join(tlsDir, `leaf-${safe}-${serial}.key`);
    const csrPath = path.join(tlsDir, `leaf-${safe}-${serial}.csr`);
    const extPath = path.join(tlsDir, `leaf-${safe}-${serial}.ext`);
    const certPath = path.join(tlsDir, `leaf-${safe}-${serial}.crt`);

    const san = isIpLiteral(host) ? `IP:${host}` : `DNS:${host}`;
    fs.writeFileSync(extPath, [
      'basicConstraints=CA:FALSE',
      'keyUsage=digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      `subjectAltName=${san}`,
    ].join('\n') + '\n');

    execFileSync('openssl', [
      'req', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath,
      '-out', csrPath,
      '-subj', `/CN=${host.slice(0, 60)}`,
    ], { stdio: 'ignore' });

    execFileSync('openssl', [
      'x509', '-req',
      '-in', csrPath,
      '-CA', caCertPath,
      '-CAkey', caKeyPath,
      '-CAcreateserial',
      '-out', certPath,
      '-days', '2',
      '-extfile', extPath,
    ], { stdio: 'ignore' });

    const key = fs.readFileSync(keyPath);
    const cert = fs.readFileSync(certPath);
    const ctx = tls.createSecureContext({ key, cert });
    contextCache.set(host, ctx);
    return ctx;
  }

  // 预签发默认兜底证书与常见测试主机
  const defaultKeyPath = path.join(tlsDir, 'default.key');
  const defaultCsrPath = path.join(tlsDir, 'default.csr');
  const defaultExtPath = path.join(tlsDir, 'default.ext');
  const defaultCertPath = path.join(tlsDir, 'default.crt');
  fs.writeFileSync(defaultExtPath, [
    'basicConstraints=CA:FALSE',
    'keyUsage=digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    'subjectAltName=DNS:localhost,IP:127.0.0.1,DNS:registry.npmmirror.com,DNS:mirrors.cloud.tencent.com,DNS:mirrors.huaweicloud.com,DNS:registry.npmjs.org',
  ].join('\n') + '\n');
  execFileSync('openssl', [
    'req', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', defaultKeyPath,
    '-out', defaultCsrPath,
    '-subj', '/CN=registry.npmmirror.com',
  ], { stdio: 'ignore' });
  execFileSync('openssl', [
    'x509', '-req',
    '-in', defaultCsrPath,
    '-CA', caCertPath,
    '-CAkey', caKeyPath,
    '-CAcreateserial',
    '-out', defaultCertPath,
    '-days', '2',
    '-extfile', defaultExtPath,
  ], { stdio: 'ignore' });

  return {
    caCertPath,
    caKeyPath,
    defaultKey: fs.readFileSync(defaultKeyPath),
    defaultCert: fs.readFileSync(defaultCertPath),
    sniCallback(servername, cb) {
      try {
        cb(null, issueForHost(servername));
      } catch (err) {
        cb(err);
      }
    },
  };
}
