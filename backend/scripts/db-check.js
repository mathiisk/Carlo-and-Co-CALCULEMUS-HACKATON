const path = require('node:path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const { createPostgresPool } = require('../src/db/pool');

async function main() {
  const pool = createPostgresPool();
  try {
    const result = await pool.query(`
      SELECT
        current_database() AS database,
        current_user AS user,
        current_setting('server_version') AS version
    `);
    const row = result.rows[0];
    console.log(`PostgreSQL ready: database=${row.database} user=${row.user} version=${row.version}`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('PostgreSQL readiness check failed.', error);
  process.exitCode = 1;
});
