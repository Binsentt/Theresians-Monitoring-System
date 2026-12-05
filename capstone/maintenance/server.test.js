'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

function request(method, url, requestHeaders = {}) {
  const { createMaintenanceHandler } = require('./server');
  const response = {
    headers: {},
    body: undefined,
    statusCode: undefined,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(body) { this.body = body; },
  };
  createMaintenanceHandler()({ method, url, headers: requestHeaders }, response);
  return response;
}

test('GET / returns a no-store temporary maintenance page with restrictive headers', () => {
  const response = request('GET', '/');
  assert.equal(response.statusCode, 200);
  assert.match(response.headers['content-type'], /^text\/html; charset=utf-8$/);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.equal(response.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.match(response.body.toString('utf8'), /temporary maintenance/i);
  assert.match(response.body.toString('utf8'), /sign-in, account services, monitoring, and game features are temporarily unavailable/i);
  assert.equal(response.headers['content-security-policy'].includes("default-src 'none'"), true);
});

test('HEAD / returns headers without an HTML body', () => {
  const response = request('HEAD', '/');
  assert.equal(response.statusCode, 200);
  assert.equal(response.body, undefined);
  assert.ok(Number(response.headers['content-length']) > 0);
});

test('maintenance responses include staged HSTS only when Railway reports HTTPS', () => {
  const httpsResponse = request('GET', '/', { 'x-forwarded-proto': 'https' });
  assert.equal(httpsResponse.headers['strict-transport-security'], 'max-age=86400');

  const httpResponse = request('GET', '/', { 'x-forwarded-proto': 'http' });
  assert.equal(httpResponse.headers['strict-transport-security'], undefined);

  const directResponse = request('GET', '/');
  assert.equal(directResponse.headers['strict-transport-security'], undefined);

  const httpsNotFound = request('GET', '/missing', { 'x-forwarded-proto': 'https' });
  assert.equal(httpsNotFound.statusCode, 404);
  assert.equal(httpsNotFound.headers['strict-transport-security'], 'max-age=86400');
});

test('non-GET methods are rejected without accepting a business route', () => {
  const response = request('POST', '/');
  assert.equal(response.statusCode, 405);
  assert.equal(response.headers.allow, 'GET, HEAD');
});

test('login, API, and other paths are not served', () => {
  for (const url of ['/login', '/api/auth/login', '/api/progress', '/anything']) {
    assert.equal(request('GET', url).statusCode, 404, url);
  }
});

test('Railway port parsing accepts only a valid TCP port', () => {
  const { getPort } = require('./server');
  assert.equal(getPort('8080'), 8080);
  for (const value of [undefined, '', '0', '65536', 'abc', '8080x']) {
    assert.throws(() => getPort(value), /PORT/);
  }
});
test('static artifacts have no database, authentication, or third-party content path', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const serverSource = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(serverSource, /DATABASE_URL|\bpg\b|express|fetch\s*\(/i);
  assert.doesNotMatch(page, /<script\b|<form\b|https?:\/\//i);
});
