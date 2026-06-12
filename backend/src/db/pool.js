const { Pool } = require('pg');

function envInt(name, fallback, minimum = 0) {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value >= minimum ? value : fallback;
}

function envBool(name, fallback) {
  const value = process.env[name];
  if (value == null) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function createPostgresPool() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required when STORAGE_DRIVER=postgres');
  }

  const useSsl = envBool('DATABASE_SSL', false);
  const pool = new Pool({
    connectionString,
    max: envInt('DATABASE_POOL_MAX', 10, 1),
    idleTimeoutMillis: envInt('DATABASE_IDLE_TIMEOUT_MS', 30_000, 1_000),
    connectionTimeoutMillis: envInt('DATABASE_CONNECT_TIMEOUT_MS', 5_000, 100),
    statement_timeout: envInt('DATABASE_STATEMENT_TIMEOUT_MS', 30_000, 100),
    application_name: process.env.DATABASE_APPLICATION_NAME || 'carlo-and-co-api',
    ssl: useSsl
      ? { rejectUnauthorized: envBool('DATABASE_SSL_REJECT_UNAUTHORIZED', true) }
      : undefined,
  });

  pool.on('error', (error) => {
    console.error(JSON.stringify({
      level: 'error',
      message: 'Unexpected PostgreSQL pool error',
      error: error.message,
    }));
  });

  return pool;
}

module.exports = { createPostgresPool };
