'use strict';

const KNOWN_DEVELOPMENT_JWT_SECRET = 'change-this-in-production';
const MIN_PRODUCTION_JWT_SECRET_BYTES = 32;

function resolveJwtSecret(env = process.env) {
  const configured = env.JWT_SECRET;
  if (env.NODE_ENV === 'production') {
    if (typeof configured !== 'string'
      || configured.trim().length === 0
      || configured === KNOWN_DEVELOPMENT_JWT_SECRET
      || Buffer.byteLength(configured, 'utf8') < MIN_PRODUCTION_JWT_SECRET_BYTES) {
      throw new Error('Production requires a non-placeholder JWT_SECRET of at least 32 UTF-8 bytes.');
    }
    return configured;
  }
  return configured || KNOWN_DEVELOPMENT_JWT_SECRET;
}

module.exports = { resolveJwtSecret };