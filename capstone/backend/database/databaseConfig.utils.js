'use strict';

const net = require('node:net');
const { buildDatabaseTlsOptions } = require('./databaseTlsConfig.utils');

const buildDatabaseTransportConfig = (databaseUrl, tlsServername) => {
  const parsed = new URL(databaseUrl);
  const tcpHost = parsed.hostname;
  if (!tlsServername || tcpHost === tlsServername) {
    return { connectionString: databaseUrl };
  }

  // node-postgres 8.17.x replaces tls.servername with its logical host. Keep
  // the certificate identity as the logical host while routing TCP to Railway.
  parsed.hostname = tlsServername;
  return {
    connectionString: parsed.toString(),
    stream: () => {
      const socket = new net.Socket();
      const connect = socket.connect.bind(socket);
      socket.connect = (port) => connect(port, tcpHost);
      return socket;
    },
  };
};

const buildDatabaseConfig = (env = process.env) => {
  if (env.NODE_ENV === 'production' && !String(env.DATABASE_URL || '').trim()) {
    throw new Error('DATABASE_URL is required in production');
  }

  const databaseUrl = String(env.DATABASE_URL || '');
  const ssl = buildDatabaseTlsOptions(env, databaseUrl);
  if (databaseUrl) {
    return { ...buildDatabaseTransportConfig(databaseUrl, ssl && ssl.servername), ssl };
  }

  return {
    host: env.PGHOST || "localhost",
    user: env.PGUSER || "postgres",
    password: env.PGPASSWORD || "",
    database: env.PGDATABASE || "Capstone",
    port: Number(env.PGPORT) || 5432,
    ...(env.DB_SSL === 'true' ? { ssl } : {}),
  };
};

module.exports = { buildDatabaseConfig, buildDatabaseTransportConfig };
