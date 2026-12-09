'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const serverSource = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const loginOtpSource = fs.readFileSync(path.join(__dirname, 'loginOtp.utils.js'), 'utf8');

test('accounts queries use explicit projections rather than row wildcards', () => {
  const accountWildcard = /\bSELECT\s+(?:[a-z_][\w]*\.)?\*\s+FROM\s+(?:public\.)?accounts\b/i;
  assert.doesNotMatch(serverSource, accountWildcard);
  assert.doesNotMatch(loginOtpSource, accountWildcard);
});

