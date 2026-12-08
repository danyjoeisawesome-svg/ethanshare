// Self-signed TLS certificate, generated once per installation and reused so its
// fingerprint stays stable (phones remember the exception; native apps can pin it).
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import selfsigned from 'selfsigned';

const RENEW_BEFORE_MS = 30 * 24 * 3600 * 1000;
const VALIDITY_DAYS = 397; // stay under Apple's 398-day ceiling

function localIPs() {
  const ips = new Set(['127.0.0.1']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' || a.family === 4) ips.add(a.address);
  }
  return [...ips];
}

export async function loadOrCreateCertificate(dir, log = console) {
  const certFile = path.join(dir, 'tls-cert.pem');
  const keyFile = path.join(dir, 'tls-key.pem');
  try {
    const [cert, key] = await Promise.all([fsp.readFile(certFile, 'utf8'), fsp.readFile(keyFile, 'utf8')]);
    const x509 = new crypto.X509Certificate(cert);
    if (new Date(x509.validTo).getTime() - Date.now() > RENEW_BEFORE_MS) {
      return describe(cert, key);
    }
    log.info?.('[tls] certificate is about to expire; generating a new one');
  } catch {
    // missing or unreadable: generate below
  }

  const notBefore = new Date(Date.now() - 24 * 3600 * 1000);
  const notAfter = new Date(notBefore.getTime() + VALIDITY_DAYS * 24 * 3600 * 1000);
  const host = os.hostname().replace(/[^a-zA-Z0-9.-]/g, '-').slice(0, 60) || 'ethanshare';
  const pems = await selfsigned.generate([{ name: 'commonName', value: `EthanShare (${host})` }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notBeforeDate: notBefore,
    notAfterDate: notAfter,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: 'localhost' },
          { type: 7, ip: '::1' },
          ...localIPs().map((ip) => ({ type: 7, ip })),
        ],
      },
    ],
  });
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(keyFile, pems.private, { mode: 0o600 });
  await fsp.writeFile(certFile, pems.cert, { mode: 0o644 });
  log.info?.('[tls] generated new self-signed certificate');
  return describe(pems.cert, pems.private);
}

function describe(cert, key) {
  const x509 = new crypto.X509Certificate(cert);
  const fingerprint = x509.fingerprint256; // "AB:CD:..."
  const fingerprintB64 = Buffer.from(fingerprint.replace(/:/g, ''), 'hex').toString('base64url');
  return { cert, key, fingerprint, fingerprintB64, validTo: x509.validTo };
}
