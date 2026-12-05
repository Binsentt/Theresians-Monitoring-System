'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { applyRailwayHsts } = require('../shared/railwayHsts');

const PAGE_PATH = path.join(__dirname, 'public', 'index.html');
const PAGE = fs.readFileSync(PAGE_PATH, 'utf8');
const HOST = '0.0.0.0';

function getPort(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,4}$/.test(value)) {
    throw new Error('PORT must be an integer from 1 to 65535.');
  }
  const port = Number(value);
  if (port < 1 || port > 65535) {
    throw new Error('PORT must be an integer from 1 to 65535.');
  }
  return port;
}

function createMaintenanceHandler(page = PAGE) {
  const body = Buffer.from(page, 'utf8');
  const securityHeaders = {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
  };

  return (request, response) => {
    applyRailwayHsts(request, response);
    for (const [name, value] of Object.entries(securityHeaders)) {
      response.setHeader(name, value);
    }

    let pathname;
    try {
      pathname = new URL(request.url || '/', 'http://maintenance.invalid').pathname;
    } catch {
      response.statusCode = 400;
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.end('Bad request');
      return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.statusCode = 405;
      response.setHeader('Allow', 'GET, HEAD');
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.end('Method not allowed');
      return;
    }

    if (pathname !== '/' && pathname !== '/index.html') {
      response.statusCode = 404;
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.end('Not found');
      return;
    }

    response.statusCode = 200;
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.setHeader('Content-Length', String(body.length));
    response.end(request.method === 'HEAD' ? undefined : body);
  };
}

function startServer(env = process.env) {
  const port = getPort(env.PORT);
  const server = http.createServer(createMaintenanceHandler());
  server.listen(port, HOST);
  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = { createMaintenanceHandler, getPort, startServer };
