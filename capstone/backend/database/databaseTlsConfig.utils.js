'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { X509Certificate } = require('node:crypto');

const TLS_URL_OPTIONS = new Set([
  'ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'sslpassword', 'sslcrl', 'sslcrldir',
  'ssl_min_protocol_version', 'ssl_max_protocol_version', 'sslnegotiation',
]);
// Pinned to the independently verified Railway PostgreSQL root certificate and
// its DNS SAN. A certificate or hostname change requires a reviewed trust update.
const PRODUCTION_TLS_IDENTITY = Object.freeze({
  caSha256: '9A84D18ED0BB44450D38DA6F35A3C4E22AD68192A0C91A2C96DD16E5C17C04DF',
  servername: 'localhost',
});

function rejectConnectionStringTlsOptions(connectionString) {
  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error('database connection string is invalid');
  }
  for (const key of parsed.searchParams.keys()) {
    if (TLS_URL_OPTIONS.has(key.toLowerCase())) {
      throw new Error('TLS options must not be embedded in DATABASE_URL');
    }
  }
}

function buildDatabaseTlsOptions(env = process.env, connectionString = '', trustedIdentity = PRODUCTION_TLS_IDENTITY) {
  if (connectionString) rejectConnectionStringTlsOptions(connectionString);
  const flag = env.DB_SSL;
  if (flag !== undefined && flag !== '' && flag !== 'true' && flag !== 'false') {
    throw new Error('DB_SSL must be exactly true or false');
  }
  if (env.NODE_ENV === 'production' && flag !== 'true') {
    throw new Error('TLS is required in production');
  }
  if (flag !== 'true') return false;

  const caPath = String(env.DB_SSL_CA_PATH || '').trim();
  const caPemBase64 = typeof env.DB_SSL_CA_PEM_BASE64 === 'string' ? env.DB_SSL_CA_PEM_BASE64 : '';
  const hasCaPath = caPath.length > 0;
  const hasEncodedCa = caPemBase64.length > 0;
  const configuredFingerprint = String(env.DB_SSL_CA_SHA256 || '').replace(/:/g, '').toUpperCase();
  const servername = String(env.DB_SSL_SERVERNAME || '').trim();
  const expectedFingerprint = String(trustedIdentity.caSha256 || '').replace(/:/g, '').toUpperCase();
  if (hasCaPath === hasEncodedCa) {
    throw new Error('exactly one CA source must be configured');
  }
  if ((hasCaPath && !path.isAbsolute(caPath)) || !/^[0-9A-F]{64}$/.test(expectedFingerprint) ||
      configuredFingerprint !== expectedFingerprint || servername !== trustedIdentity.servername ||
      !servername || servername.length > 253 || servername.includes('*') ||
      (!net.isIP(servername) && !/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/.test(servername))) {
    throw new Error('verified database TLS configuration is incomplete or invalid');
  }

  let pemBytes;
  if (hasEncodedCa) {
    if (caPemBase64.length > 1400000 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(caPemBase64)) {
      throw new Error('invalid CA base64');
    }
    pemBytes = Buffer.from(caPemBase64, 'base64');
    if (pemBytes.length < 1 || pemBytes.length > 1024 * 1024 ||
        pemBytes.toString('base64') !== caPemBase64) {
      throw new Error('invalid CA base64');
    }
  } else {
    let stat;
    let lstat;
    try {
      lstat = fs.lstatSync(caPath);
      stat = fs.statSync(caPath);
      if (!lstat.isFile() || lstat.isSymbolicLink() || !stat.isFile() || stat.size < 1 || stat.size > 1024 * 1024) {
        throw new Error('not a bounded regular file');
      }
      pemBytes = fs.readFileSync(caPath);
    } catch {
      throw new Error('trusted database CA file is unavailable or unsafe');
    }
  }
  const pem = pemBytes.toString('utf8');
  if (!Buffer.from(pem, 'utf8').equals(pemBytes) || pem.startsWith('\uFEFF')) {
    throw new Error('trusted database CA file is not strict UTF-8 PEM');
  }
  const certificateBlocks = [...pem.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)];
  if (certificateBlocks.length !== 1 || pem.replace(certificateBlocks[0]?.[0] || '', '').trim() !== '' ||
      !/^\s*-----BEGIN CERTIFICATE-----\s*[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(pem)) {
    throw new Error('trusted database CA file must contain exactly one PEM certificate');
  }

  let certificate;
  try {
    certificate = new X509Certificate(pem);
  } catch {
    throw new Error('invalid CA certificate');
  }
  if (!certificate.ca || !certificate.verify(certificate.publicKey) ||
      !Number.isFinite(Date.parse(certificate.validFrom)) || !Number.isFinite(Date.parse(certificate.validTo)) ||
      Date.parse(certificate.validFrom) > Date.now() || Date.parse(certificate.validTo) <= Date.now()) {
    throw new Error('invalid CA certificate');
  }
  const actualFingerprint = certificate.fingerprint256.replace(/:/g, '').toUpperCase();
  if (!crypto.timingSafeEqual(Buffer.from(actualFingerprint, 'hex'), Buffer.from(expectedFingerprint, 'hex'))) {
    throw new Error('CA fingerprint mismatch');
  }

  return {
    ca: pem,
    rejectUnauthorized: true,
    servername,
    minVersion: 'TLSv1.2',
  };
}

module.exports = { buildDatabaseTlsOptions, rejectConnectionStringTlsOptions };
