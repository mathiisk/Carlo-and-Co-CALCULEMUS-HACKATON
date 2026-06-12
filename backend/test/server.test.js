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

const { startServer, stopServer } = require('../server');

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
