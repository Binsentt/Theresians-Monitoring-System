'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { applyRailwayHsts } = require('./railwayHsts');

function responseHarness(initialHeaders = {}) {
  const headers = Object.fromEntries(
    Object.entries(initialHeaders).map(([name, value]) => [name.toLowerCase(), value])
  );
  return {
    headers,
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
  };
}

test('adds the staged HSTS policy when Railway reports HTTPS', () => {
  const response = responseHarness();
  assert.equal(applyRailwayHsts({ headers: { 'x-forwarded-proto': 'https' } }, response), true);
  assert.equal(response.headers['strict-transport-security'], 'max-age=86400');
});

test('does not add HSTS for HTTP, missing, or ambiguous forwarded protocol', () => {
  for (const value of ['http', undefined, 'https,http', ['https']]) {
    const response = responseHarness();
    const headers = value === undefined ? {} : { 'x-forwarded-proto': value };
    assert.equal(applyRailwayHsts({ headers }, response), false, String(value));
    assert.equal(response.headers['strict-transport-security'], undefined, String(value));
  }
});

test('normalizes the forwarded scheme and replaces an existing value instead of duplicating it', () => {
  const response = responseHarness({ 'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload' });
  assert.equal(applyRailwayHsts({ headers: { 'x-forwarded-proto': ' HTTPS ' } }, response), true);
  assert.equal(response.headers['strict-transport-security'], 'max-age=86400');
  assert.equal(Object.keys(response.headers).filter((name) => name === 'strict-transport-security').length, 1);
});
