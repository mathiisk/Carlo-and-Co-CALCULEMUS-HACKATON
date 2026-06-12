const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { JsonStateStore } = require('../src/storage/json-state-store');

test('JSON state store normalizes and persists state atomically', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'carlo-json-store-'));
  const store = new JsonStateStore({ dataDir });
  try {
    await store.init();
    const initial = await store.read();
    assert.deepEqual(initial.files, []);
    assert.equal(initial.progress.level, 1);

    initial.progress.xp = 40;
    initial.files.push({
      id: '2c3ad97c-8c29-4f58-a720-159d68d1232e',
      originalName: 'notes.txt',
      storedName: 'stored.txt',
      size: 10,
      text: 'test text',
    });
    await store.write(initial);

    const saved = await store.read();
    assert.equal(saved.progress.xp, 40);
    assert.equal(saved.files[0].originalName, 'notes.txt');
    assert.deepEqual(await store.health(), { ok: true, driver: 'json' });

    const files = await fs.readdir(dataDir);
    assert.deepEqual(files, ['db.json']);

    await Promise.all(Array.from({ length: 10 }, () => store.update((state) => {
      state.progress.xp += 1;
    })));
    assert.equal((await store.read()).progress.xp, 50);

    await store.write({
      ...saved,
      chats: [],
      activeChatId: null,
      chatHistory: [{
        id: 'a5f7d652-d93d-44e7-a83d-26d02f0ad2e9',
        message: 'Legacy question',
        answer: 'Legacy answer',
        createdAt: '2026-06-12T12:00:00.000Z',
      }],
    });
    const migrated = await store.read();
    assert.equal(migrated.chats.length, 1);
    assert.equal(migrated.chats[0].title, 'Previous chat');
    assert.equal(migrated.chatHistory[0].message, 'Legacy question');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
