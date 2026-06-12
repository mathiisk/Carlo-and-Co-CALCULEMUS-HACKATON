const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const testRoot = path.join(os.tmpdir(), `carlo-backend-${process.pid}`);

process.env.NODE_ENV = 'test';
process.env.LOG_REQUESTS = 'false';
process.env.STORAGE_DRIVER = 'json';
process.env.DATA_DIR = path.join(testRoot, 'data');
process.env.UPLOAD_DIR = path.join(testRoot, 'uploads');
process.env.RAG_SERVICE_URL = 'http://127.0.0.1:9';

const {
  parseDocumentLocation,
  resolveVisualFollowUp,
  startServer,
  stopServer,
} = require('../server');

let baseUrl;

before(async () => {
  await fs.rm(testRoot, { recursive: true, force: true });
  const server = await startServer({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await stopServer();
  await fs.rm(testRoot, { recursive: true, force: true });
});

test('serves the frontend and health endpoint', async () => {
  const healthResponse = await fetch(`${baseUrl}/api/health`);
  const health = await healthResponse.json();
  assert.equal(healthResponse.status, 200);
  assert.equal(health.ok, true);
  assert.equal(health.environment, 'test');
  assert.equal(health.storageDriver, 'json');

  const readyResponse = await fetch(`${baseUrl}/api/ready`);
  assert.equal(readyResponse.status, 200);
  assert.deepEqual(await readyResponse.json(), {
    ok: true,
    storage: { ok: true, driver: 'json' },
  });

  const frontendResponse = await fetch(baseUrl);
  const html = await frontendResponse.text();
  assert.equal(frontendResponse.status, 200);
  assert.match(html, /Carlo & Co\. Study Companion/);
  assert.match(html, /id="folderInput"[^>]*webkitdirectory/);
  assert.equal(frontendResponse.headers.get('x-powered-by'), null);
  assert.ok(frontendResponse.headers.get('content-security-policy'));
});

test('returns JSON errors for invalid API requests', async () => {
  const chatResponse = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: '' }),
  });
  assert.equal(chatResponse.status, 400);
  assert.deepEqual(await chatResponse.json(), { error: 'message is required' });

  const missingResponse = await fetch(`${baseUrl}/api/not-a-route`);
  assert.equal(missingResponse.status, 404);
  assert.deepEqual(await missingResponse.json(), { error: 'API route not found' });
});

test('recognizes exact lecture page questions', () => {
  assert.deepEqual(
    parseDocumentLocation('what concept is being explained on slide L03 page 57'),
    { source: 'L03', page: 57 },
  );
  assert.deepEqual(
    parseDocumentLocation('slide 23 lecture 1 describe the image'),
    { source: 'lecture1', page: 23 },
  );
});

test('resolves visual follow-ups from the previous cited page', () => {
  assert.equal(
    resolveVisualFollowUp('describe the image', [{
      sources: [{ source: 'L01_introduction.pdf', location: 23 }],
    }]),
    'L01_introduction.pdf page 23: describe the image',
  );
  assert.equal(
    resolveVisualFollowUp('describe the image', []),
    'describe the image',
  );
});

test('allows the current uploads to be reindexed on demand', async () => {
  const response = await fetch(`${baseUrl}/api/rag/reindex`, { method: 'POST' });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.indexed, false);
  assert.equal(result.available, false);
});

test('answers and persists chat messages when the optional RAG service is offline', async () => {
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'What is text categorization?' }),
  });
  const answer = await response.json();

  assert.equal(response.status, 200);
  assert.equal(answer.message, 'What is text categorization?');
  assert.equal(answer.usedRag, false);
  assert.equal(typeof answer.answer, 'string');
  assert.ok(answer.answer.length > 0);

  const stateResponse = await fetch(`${baseUrl}/api/state`);
  const state = await stateResponse.json();
  assert.equal(state.chatHistory.at(-1).id, answer.id);
});

test('creates and keeps independent chat threads', async () => {
  const firstChatResponse = await fetch(`${baseUrl}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const firstChat = await firstChatResponse.json();
  assert.equal(firstChatResponse.status, 201);

  const firstAnswerResponse = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chatId: firstChat.id, message: 'First thread question' }),
  });
  const firstAnswer = await firstAnswerResponse.json();
  assert.equal(firstAnswer.chatId, firstChat.id);

  const secondChatResponse = await fetch(`${baseUrl}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const secondChat = await secondChatResponse.json();
  const secondAnswerResponse = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chatId: secondChat.id, message: 'Second thread question' }),
  });
  const secondAnswer = await secondAnswerResponse.json();
  assert.equal(secondAnswer.chatId, secondChat.id);

  const stateResponse = await fetch(`${baseUrl}/api/state`);
  const state = await stateResponse.json();
  const savedFirst = state.chats.find((chat) => chat.id === firstChat.id);
  const savedSecond = state.chats.find((chat) => chat.id === secondChat.id);
  assert.equal(savedFirst.messages.length, 1);
  assert.equal(savedFirst.messages[0].message, 'First thread question');
  assert.equal(savedSecond.messages.length, 1);
  assert.equal(savedSecond.messages[0].message, 'Second thread question');
  assert.equal(state.activeChatId, secondChat.id);
  assert.equal(state.chatHistory[0].message, 'Second thread question');
});

test('uploads, exposes, and deletes a supported text file', async () => {
  const form = new FormData();
  form.append(
    'files',
    new Blob([
      'A production test note with enough text to be indexed and summarized. '
      + 'The assignment deadline is 30 June 2026.',
    ]),
    'notes.txt',
  );

  const uploadResponse = await fetch(`${baseUrl}/api/files`, {
    method: 'POST',
    body: form,
  });
  const upload = await uploadResponse.json();
  assert.equal(uploadResponse.status, 201);
  assert.equal(upload.uploaded.length, 1);
  assert.equal(upload.uploaded[0].originalName, 'notes.txt');
  assert.equal(upload.uploaded[0].status, 'processed');
  assert.equal(upload.state.deadlines[0].date, '2026-06-30');

  const stateResponse = await fetch(`${baseUrl}/api/state`);
  const state = await stateResponse.json();
  assert.equal(state.files.length, 1);
  assert.equal(Object.hasOwn(state.files[0], 'text'), false);

  const deleteResponse = await fetch(`${baseUrl}/api/files/${upload.uploaded[0].id}`, {
    method: 'DELETE',
  });
  const deletedState = await deleteResponse.json();
  assert.equal(deleteResponse.status, 200);
  assert.equal(deletedState.files.length, 0);
});

test('generates and persists study material from uploaded document facts', async () => {
  const form = new FormData();
  form.append(
    'files',
    new Blob([
      'Transactions transactions make a group of database writes succeed or fail together. '
      + 'Normalization normalization reduces duplicated data by organizing attributes into related tables. '
      + 'Indexes indexes speed up selected queries by maintaining an additional searchable data structure. '
      + 'Constraints constraints protect data integrity by rejecting values that violate declared rules. '
      + 'Joins joins combine rows from related tables using matching column values. '
      + 'Isolation isolation controls how concurrent transactions can observe one another.',
    ]),
    'database-study-notes.txt',
  );

  const uploadResponse = await fetch(`${baseUrl}/api/files`, {
    method: 'POST',
    body: form,
  });
  const upload = await uploadResponse.json();

  assert.equal(uploadResponse.status, 201);
  assert.equal(upload.generation.mode, 'document_fallback');
  assert.ok(upload.state.flashcards.length >= 4);
  assert.ok(upload.state.quiz.length >= 1);
  assert.equal(
    upload.state.flashcards.every((card) => card.source === 'database-study-notes.txt'),
    true,
  );
  assert.equal(
    upload.state.flashcards.some((card) => card.front === 'What should you remember from this sentence?'),
    false,
  );
  assert.equal(
    upload.state.quiz.flatMap((question) => question.options).some((option) => (
      option === 'This statement is not supported by the uploaded material.'
    )),
    false,
  );

  const stateResponse = await fetch(`${baseUrl}/api/state`);
  const saved = await stateResponse.json();
  assert.deepEqual(saved.flashcards, upload.state.flashcards);
  assert.deepEqual(saved.quiz, upload.state.quiz);

  const file = upload.uploaded[0];
  await fetch(`${baseUrl}/api/files/${file.id}`, { method: 'DELETE' });
});

test('answers deadline questions from structured dates instead of unrelated chunks', async () => {
  const form = new FormData();
  form.append(
    'files',
    new Blob([
      'Course schedule 2026. Submit the draft on December 9. '
      + 'The final assignment is due January 5.',
    ]),
    'schedule.txt',
  );

  const uploadResponse = await fetch(`${baseUrl}/api/files`, {
    method: 'POST',
    body: form,
  });
  assert.equal(uploadResponse.status, 201);

  const response = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'What are the deadlines?' }),
  });
  const answer = await response.json();

  assert.equal(response.status, 200);
  assert.equal(answer.mode, 'deadlines');
  assert.equal(answer.usedRag, false);
  assert.match(answer.answer, /December 9, 2026/);
  assert.match(answer.answer, /January 5, 2027/);
  assert.equal(answer.sources.every((source) => source.source === 'schedule.txt'), true);
});

test('deduplicates deadline examples and prioritizes upcoming items', async () => {
  const form = new FormData();
  form.append(
    'files',
    new Blob([
      'Deadline: October 7, 2025. Tuesday October 7 is the deadline. '
      + 'December 9: submit a draft of your first few sections. '
      + 'January 5: submit the paper and code.',
    ]),
    'L04_text_categorization.txt',
  );
  form.append(
    'files',
    new Blob([
      'The assignment deadline is 30 June 2026. '
      + 'Deadline: 30 June 2026.',
    ]),
    'course_schedule.txt',
  );

  const uploadResponse = await fetch(`${baseUrl}/api/files`, {
    method: 'POST',
    body: form,
  });
  assert.equal(uploadResponse.status, 201);

  const response = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'What are the deadlines?' }),
  });
  const answer = await response.json();

  assert.equal(response.status, 200);
  assert.match(answer.answer, /Upcoming deadlines:/);
  assert.equal((answer.answer.match(/June 30, 2026/g) || []).length, 1);
  assert.doesNotMatch(answer.answer, /October 7, 2025/);
  assert.match(answer.answer, /past deadlines? (?:was|were) omitted/);
  assert.ok(answer.sources.length <= 4);
  assert.equal(answer.sources[0].source, 'course_schedule.txt');
});

test('refuses questions that are unsupported by uploaded files', async () => {
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'What is the capital of France?' }),
  });
  const answer = await response.json();

  assert.equal(response.status, 200);
  assert.equal(answer.mode, 'insufficient_evidence');
  assert.equal(
    answer.answer,
    "Sorry, I don't have enough knowledge in the files you uploaded to answer this question.",
  );
  assert.deepEqual(answer.sources, []);
});

test('rejects unsupported upload types', async () => {
  const form = new FormData();
  form.append('files', new Blob(['not allowed']), 'payload.exe');

  const response = await fetch(`${baseUrl}/api/files`, {
    method: 'POST',
    body: form,
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Unsupported file type/);
});
