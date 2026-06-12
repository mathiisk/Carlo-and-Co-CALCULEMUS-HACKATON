const path = require('node:path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const { createPostgresPool } = require('../src/db/pool');
const { runMigrations } = require('../src/db/migrations');

async function main() {
  const pool = createPostgresPool();
  try {
    const result = await runMigrations(pool);
    console.log(`Database migrations complete: ${result.applied.length} applied, ${result.total} total.`);
    for (const name of result.applied) {
      console.log(`Applied ${name}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('Database migration failed.', error);
  process.exitCode = 1;
});
