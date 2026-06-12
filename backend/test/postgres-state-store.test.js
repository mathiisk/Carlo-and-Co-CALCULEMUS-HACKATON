const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { test } = require('node:test');
const { Pool } = require('pg');

const { runMigrations } = require('../src/db/migrations');
const { emptyState } = require('../src/state');
const { PostgresStateStore } = require('../src/storage/postgres-state-store');

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgreSQL migrations and state adapter round-trip application state', {
  skip: !connectionString,
}, async () => {
  const pool = new Pool({ connectionString, max: 2 });
  const userId = randomUUID();
  const courseId = randomUUID();
  const store = new PostgresStateStore({ pool, userId, courseId });

  try {
    const firstMigration = await runMigrations(
      pool,
      path.join(__dirname, '..', 'migrations'),
    );
    assert.ok(firstMigration.total >= 1);

    const secondMigration = await runMigrations(
      pool,
      path.join(__dirname, '..', 'migrations'),
    );
    assert.equal(secondMigration.applied.length, 0);

    await store.init();
    const state = emptyState();
    const fileId = randomUUID();
    state.files.push({
      id: fileId,
      originalName: 'database-notes.txt',
      storedName: 'database-notes.txt',
      size: 72,
      mimeType: 'text/plain',
      uploadedAt: '2026-06-12T12:00:00.000Z',
      status: 'processed',
      error: null,
      text: 'PostgreSQL transactions keep related application writes consistent.',
      summary: 'PostgreSQL transaction notes.',
      ragChunks: [{
        text: 'PostgreSQL transactions keep related writes atomic.',
        page: 3,
      }],
    });
    state.flashcards.push({
      id: randomUUID(),
      front: 'Why use a transaction?',
      back: 'To keep related writes atomic.',
      topic: 'transactions',
      source: 'database-notes.txt',
      type: 'Concept',
    });
    state.quiz.push({
      id: randomUUID(),
      question: 'What does atomic mean?',
      options: ['All or nothing', 'Eventually', 'Only reads', 'No constraints'],
      correctIndex: 0,
      topic: 'transactions',
      source: 'database-notes.txt',
      explanation: 'The transaction commits all writes or rolls them back.',
      order: 1,
    });
    state.deadlines.push({
      id: randomUUID(),
      title: 'Submit database assignment',
      date: '2026-06-30',
      source: 'database-notes.txt',
      status: 'detected',
    });
    state.progress = {
      xp: 80,
      streak: 3,
      level: 2,
      weakTopics: ['transactions'],
      completedTasks: ['read-notes'],
      quizHistory: [{
        id: randomUUID(),
        score: 1,
        total: 1,
        percent: 100,
        createdAt: '2026-06-12T12:30:00.000Z',
      }],
    };
    state.chatHistory.push({
      id: randomUUID(),
      message: 'Why use transactions?',
      answer: 'They make related writes atomic.',
      confidence: 'high',
      sources: [{ source: 'database-notes.txt' }],
      usedRag: false,
      mode: 'keyword',
      createdAt: '2026-06-12T12:45:00.000Z',
    });

    await store.write(state);
    const saved = await store.read();

    assert.equal(saved.files[0].id, fileId);
    assert.deepEqual(saved.files[0].ragChunks, state.files[0].ragChunks);
    assert.equal(saved.flashcards[0].topic, 'transactions');
    assert.deepEqual(saved.quiz[0].options, state.quiz[0].options);
    assert.equal(saved.deadlines[0].date, '2026-06-30');
    assert.equal(saved.progress.xp, 80);
    assert.equal(saved.progress.quizHistory.length, 1);
    assert.equal(saved.chatHistory[0].usedRag, false);
    assert.equal((await store.health()).driver, 'postgres');

    await Promise.all(Array.from({ length: 5 }, () => store.update((current) => {
      current.progress.xp += 1;
    })));
    assert.equal((await store.read()).progress.xp, 85);
  } finally {
    await pool.query('DELETE FROM courses WHERE id = $1', [courseId]).catch(() => {});
    await pool.query('DELETE FROM app_users WHERE id = $1', [userId]).catch(() => {});
    await store.close();
  }
});
