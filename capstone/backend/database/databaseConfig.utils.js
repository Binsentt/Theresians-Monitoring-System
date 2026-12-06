'use strict';

const { buildDatabaseTlsOptions } = require('./databaseTlsConfig.utils');

const buildDatabaseConfig = (env = process.env) => {
  if (env.NODE_ENV === 'production' && !String(env.DATABASE_URL || '').trim()) {
    throw new Error('DATABASE_URL is required in production');
  }

  const databaseUrl = String(env.DATABASE_URL || '');
  const ssl = buildDatabaseTlsOptions(env, databaseUrl);
  if (databaseUrl) {
    return { connectionString: databaseUrl, ssl };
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

module.exports = { buildDatabaseConfig };
