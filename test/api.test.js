'use strict';

/**
 * Integration tests for the JSON API.
 *
 * They boot the real HTTP server on an ephemeral port with a throwaway data
 * file, then exercise it over real HTTP with fetch().
 *
 * Run: node --test test/api.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServer } = require('../server.js');

let server;
let baseUrl;
let dataFile;
let createdItem;

test.before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'items-api-'));
  dataFile = path.join(dir, 'items.json');
  server = createServer({ dataFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => {
    server.close(resolve);
    // Drop keep-alive sockets so close() resolves promptly.
    server.closeAllConnections?.();
  });
  fs.rmSync(path.dirname(dataFile), { recursive: true, force: true });
});

async function json(response) {
  return response.json();
}

test('GET /api/items starts with an empty list', async () => {
  const response = await fetch(`${baseUrl}/api/items`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await json(response), []);
});

test('POST /api/items creates an item and returns 201 + Location', async () => {
  const response = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Mechanical keyboard', quantity: 2 }),
  });

  assert.equal(response.status, 201);
  createdItem = await json(response);

  assert.match(createdItem.id, /^[0-9a-f-]{36}$/);
  assert.equal(createdItem.name, 'Mechanical keyboard');
  assert.equal(createdItem.quantity, 2);
  assert.ok(!Number.isNaN(Date.parse(createdItem.createdAt)));
  assert.equal(response.headers.get('location'), `/api/items/${createdItem.id}`);
});

test('POST /api/items trims the name and defaults quantity to 1', async () => {
  const response = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '   USB-C cable   ' }),
  });

  assert.equal(response.status, 201);
  const item = await json(response);
  assert.equal(item.name, 'USB-C cable');
  assert.equal(item.quantity, 1);
});

test('POST /api/items rejects a missing name with a structured 400', async () => {
  const response = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ quantity: 3 }),
  });

  assert.equal(response.status, 400);
  const body = await json(response);
  assert.equal(body.error.code, 'VALIDATION_ERROR');
  assert.ok(body.error.details.some((detail) => detail.includes('name')));
});

test('POST /api/items rejects an invalid quantity', async () => {
  const response = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Mouse', quantity: -5 }),
  });

  assert.equal(response.status, 400);
  const body = await json(response);
  assert.equal(body.error.code, 'VALIDATION_ERROR');
});

test('POST /api/items rejects a name longer than 100 characters', async () => {
  const response = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'x'.repeat(101) }),
  });

  assert.equal(response.status, 400);
  assert.equal((await json(response)).error.code, 'VALIDATION_ERROR');
});

test('POST /api/items rejects malformed JSON with INVALID_JSON', async () => {
  const response = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"name": "broken", }',
  });

  assert.equal(response.status, 400);
  assert.equal((await json(response)).error.code, 'INVALID_JSON');
});

test('GET /api/items/:id returns a single item', async () => {
  const response = await fetch(`${baseUrl}/api/items/${createdItem.id}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await json(response), createdItem);
});

test('GET /api/items/:id returns 404 for an unknown id', async () => {
  const response = await fetch(`${baseUrl}/api/items/does-not-exist`);
  assert.equal(response.status, 404);
  assert.equal((await json(response)).error.code, 'NOT_FOUND');
});

test('GET /api/items supports ETag revalidation with 304', async () => {
  const first = await fetch(`${baseUrl}/api/items`);
  const etag = first.headers.get('etag');
  assert.ok(etag, 'expected an ETag header');

  const second = await fetch(`${baseUrl}/api/items`, { headers: { 'If-None-Match': etag } });
  assert.equal(second.status, 304);
  assert.equal(await second.text(), '');
});

test('CORS preflight (OPTIONS) is handled with 204', async () => {
  const response = await fetch(`${baseUrl}/api/items`, { method: 'OPTIONS' });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
});

test('unsupported method on the collection returns 405', async () => {
  const response = await fetch(`${baseUrl}/api/items`, { method: 'PUT', body: '{}' });
  assert.equal(response.status, 405);
  assert.equal((await json(response)).error.code, 'METHOD_NOT_ALLOWED');
});

test('unknown API route returns a JSON 404', async () => {
  const response = await fetch(`${baseUrl}/api/nope`);
  assert.equal(response.status, 404);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal((await json(response)).error.code, 'NOT_FOUND');
});

test('mutations are persisted to the JSON data file', async () => {
  const stored = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.ok(Array.isArray(stored));
  assert.ok(stored.some((item) => item.id === createdItem.id));
});

test('concurrent POSTs do not lose updates (serialized writes)', async () => {
  const before = (await json(await fetch(`${baseUrl}/api/items`))).length;

  const responses = await Promise.all(
    Array.from({ length: 10 }, (_, index) => fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `Concurrent item ${index}`, quantity: index }),
    })),
  );

  assert.ok(responses.every((response) => response.status === 201));
  const after = await json(await fetch(`${baseUrl}/api/items`));
  assert.equal(after.length, before + 10);
  assert.equal(new Set(after.map((item) => item.id)).size, after.length, 'ids must be unique');
});

test('DELETE /api/items/:id removes the item (204) and it is gone afterwards', async () => {
  const response = await fetch(`${baseUrl}/api/items/${createdItem.id}`, { method: 'DELETE' });
  assert.equal(response.status, 204);
  assert.equal(await response.text(), '');

  const check = await fetch(`${baseUrl}/api/items/${createdItem.id}`);
  assert.equal(check.status, 404);
});

test('DELETE /api/items/:id returns 404 for an unknown id', async () => {
  const response = await fetch(`${baseUrl}/api/items/does-not-exist`, { method: 'DELETE' });
  assert.equal(response.status, 404);
});

test('GET / serves the single-page front-end', async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(await response.text(), /Inventory/);
});

test('static file serving rejects path traversal', async () => {
  const response = await fetch(`${baseUrl}/..%2fserver.js`);
  assert.equal(response.status, 400);
});
