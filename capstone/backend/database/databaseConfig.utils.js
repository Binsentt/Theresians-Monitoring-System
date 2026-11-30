const { buildDatabaseTlsOptions } = require('./databaseTlsConfig.utils');

const buildDatabaseConfig = (env = process.env) => {
  const ssl = buildDatabaseTlsOptions(env, env.DATABASE_URL || '');
  if (env.DATABASE_URL) {
    return {
      connectionString: env.DATABASE_URL,
      ssl,
    };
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

module.exports = {
  buildDatabaseConfig,
};
