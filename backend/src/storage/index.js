const path = require('node:path');

const { createPostgresPool } = require('../db/pool');
const { JsonStateStore } = require('./json-state-store');
const { PostgresStateStore } = require('./postgres-state-store');

function createStateStore({
  driver = process.env.STORAGE_DRIVER || 'json',
  dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data')),
} = {}) {
  if (driver === 'json') {
    return new JsonStateStore({ dataDir });
  }
  if (driver === 'postgres') {
    return new PostgresStateStore({ pool: createPostgresPool() });
  }
  throw new Error(`Unsupported STORAGE_DRIVER: ${driver}`);
}

module.exports = { createStateStore };
