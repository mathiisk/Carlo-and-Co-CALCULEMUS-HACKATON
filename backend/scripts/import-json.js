const fsp = require('node:fs/promises');
const path = require('node:path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const { createPostgresPool } = require('../src/db/pool');
const { runMigrations } = require('../src/db/migrations');
const { normalizeState } = require('../src/state');
const { PostgresStateStore } = require('../src/storage/postgres-state-store');

async function main() {
  const sourcePath = path.resolve(
    process.argv[2] || process.env.JSON_IMPORT_PATH || path.join(__dirname, '..', 'data', 'db.json'),
  );
  const raw = await fsp.readFile(sourcePath, 'utf8');
  const state = normalizeState(JSON.parse(raw));
  const pool = createPostgresPool();
  const store = new PostgresStateStore({ pool });

  try {
    await runMigrations(pool);
    await store.init();
    await store.write(state);
    console.log(
      `Imported ${state.files.length} files, ${state.flashcards.length} flashcards, `
      + `${state.quiz.length} quiz questions, and ${state.chatHistory.length} chat exchanges.`,
    );
  } finally {
    await store.close();
  }
}

main().catch((error) => {
  console.error('JSON import failed.', error);
  process.exitCode = 1;
});
