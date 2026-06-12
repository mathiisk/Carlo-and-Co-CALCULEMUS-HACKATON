const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

const MIGRATION_LOCK_ID = 184726381;

async function listMigrationFiles(migrationsDir) {
  const entries = await fsp.readdir(migrationsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && /^\d+.*\.sql$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

async function runMigrations(pool, migrationsDir = path.join(__dirname, '..', '..', 'migrations')) {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const files = await listMigrationFiles(migrationsDir);
    const appliedResult = await client.query('SELECT name, checksum FROM schema_migrations');
    const applied = new Map(appliedResult.rows.map((row) => [row.name, row.checksum]));
    const completed = [];

    for (const name of files) {
      const sql = await fsp.readFile(path.join(migrationsDir, name), 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');

      if (applied.has(name)) {
        if (applied.get(name) !== checksum) {
          throw new Error(`Migration ${name} changed after it was applied`);
        }
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)',
          [name, checksum],
        );
        await client.query('COMMIT');
        completed.push(name);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }

    return { applied: completed, total: files.length };
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    client.release();
  }
}

module.exports = { listMigrationFiles, runMigrations };
