'use strict';

/**
 * Full-stack integration demo API.
 *
 * A zero-dependency Node.js server that:
 *   - serves the single-page front-end from ./public
 *   - exposes a JSON REST API at /api/items
 *   - persists data to a local JSON file with atomic, serialized writes
 *
 * Run:  node server.js
 * Test: node --test test/api.test.js
 */

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_PORT = Number(process.env.PORT) || 3000;
const DEFAULT_DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'items.json');
const DEFAULT_PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_BYTES = 10 * 1024; // 10 KiB is plenty for an item payload

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

// ---------------------------------------------------------------------------
// Data layer
// ---------------------------------------------------------------------------

async function readItems(dataFile) {
  try {
    const raw = await fs.readFile(dataFile, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    if (err instanceof SyntaxError) {
      // A corrupt data file should not take the whole API down.
      console.error(`[data] ${dataFile} is not valid JSON, starting from an empty list`);
      return [];
    }
    throw err;
  }
}

async function writeItems(dataFile, items) {
  await fs.mkdir(path.dirname(dataFile), { recursive: true });
  const tmp = `${dataFile}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(items, null, 2), 'utf8');
  // Atomic replace: readers never observe a half-written file.
  await fs.rename(tmp, dataFile);
}

/**
 * Serializes read-modify-write cycles so two concurrent POST/DELETE requests
 * cannot overwrite each other's changes (lost update).
 */
function createMutator(dataFile) {
  let queue = Promise.resolve();

  return function mutate(mutator) {
    const run = queue.then(async () => {
      const items = await readItems(dataFile);
      const result = await mutator(items);
      await writeItems(dataFile, items);
      return result;
    });
    // Keep the chain alive even if one mutation fails.
    queue = run.catch(() => {});
    return run;
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const NAME_MAX = 100;
const QUANTITY_MAX = 100_000;

function validateItem(body) {
  const errors = [];

  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { errors: ['Request body must be a JSON object'], value: null };
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) errors.push('"name" is required and must be a non-empty string');
  else if (name.length > NAME_MAX) errors.push(`"name" must be at most ${NAME_MAX} characters`);

  const quantity = body.quantity === undefined ? 1 : body.quantity;
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > QUANTITY_MAX) {
    errors.push(`"quantity" must be an integer between 0 and ${QUANTITY_MAX}`);
  }

  return { errors, value: { name, quantity } };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function setBaseHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, If-None-Match');
  res.setHeader('Access-Control-Expose-Headers', 'ETag, Location');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, code, message, details) {
  const error = { code, message };
  if (details && details.length) error.details = details;
  sendJson(res, status, { error });
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

/**
 * Reads and parses a JSON request body with a size limit.
 * Resolves to { ok: true, value } or { ok: false, statusCode, code, error }.
 */
function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        return finish({
          ok: false,
          statusCode: 413,
          code: 'PAYLOAD_TOO_LARGE',
          error: `Request body must be at most ${limit} bytes`,
        });
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        return finish({ ok: false, code: 'INVALID_JSON', error: 'Request body must be valid JSON' });
      }
      try {
        finish({ ok: true, value: JSON.parse(raw) });
      } catch {
        finish({ ok: false, code: 'INVALID_JSON', error: 'Request body must be valid JSON' });
      }
    });

    req.on('error', () => {
      finish({ ok: false, code: 'INVALID_JSON', error: 'Could not read request body' });
    });
  });
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

function createHandler({ dataFile, publicDir }) {
  const mutateItems = createMutator(dataFile);

  function resolveStaticPath(pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    const requested = decoded === '/' ? '/index.html' : decoded;
    const resolved = path.resolve(publicDir, `.${requested}`);
    if (resolved !== publicDir && !resolved.startsWith(publicDir + path.sep)) return null;
    return resolved;
  }

  async function serveStatic(req, res, pathname) {
    const filePath = resolveStaticPath(pathname);
    if (!filePath) return sendText(res, 400, 'Bad request');

    try {
      const stat = await fs.stat(filePath);
      if (stat.isDirectory()) return sendText(res, 404, 'Not found');
      const body = await fs.readFile(filePath);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Content-Length': body.length,
        'Cache-Control': 'no-cache',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return sendText(res, 404, 'Not found');
      throw err;
    }
  }

  async function handleCollection(req, res) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const items = await readItems(dataFile);
      const etag = `"${crypto.createHash('sha1').update(JSON.stringify(items)).digest('hex')}"`;
      res.setHeader('ETag', etag);
      // The client may cache, but must revalidate so it never shows stale data.
      res.setHeader('Cache-Control', 'no-cache');

      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304);
        return res.end();
      }

      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end();
      }
      return sendJson(res, 200, items);
    }

    if (req.method === 'POST') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        return sendError(res, parsed.statusCode || 400, parsed.code, parsed.error);
      }

      const { errors, value } = validateItem(parsed.value);
      if (errors.length) {
        return sendError(res, 400, 'VALIDATION_ERROR', 'Item validation failed', errors);
      }

      const item = await mutateItems((items) => {
        const created = {
          id: crypto.randomUUID(),
          name: value.name,
          quantity: value.quantity,
          createdAt: new Date().toISOString(),
        };
        items.push(created);
        return created;
      });

      return sendJson(res, 201, item, { Location: `/api/items/${item.id}` });
    }

    return sendError(res, 405, 'METHOD_NOT_ALLOWED', `Method ${req.method} is not allowed on /api/items`, [
      'Allowed methods: GET, POST',
    ]);
  }

  async function handleItem(req, res, id) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const items = await readItems(dataFile);
      const item = items.find((entry) => entry.id === id);
      if (!item) return sendError(res, 404, 'NOT_FOUND', `Item ${id} was not found`);
      return sendJson(res, 200, item);
    }

    if (req.method === 'DELETE') {
      const removed = await mutateItems((items) => {
        const index = items.findIndex((entry) => entry.id === id);
        if (index === -1) return null;
        return items.splice(index, 1)[0];
      });
      if (!removed) return sendError(res, 404, 'NOT_FOUND', `Item ${id} was not found`);
      res.writeHead(204);
      return res.end();
    }

    return sendError(res, 405, 'METHOD_NOT_ALLOWED', `Method ${req.method} is not allowed on /api/items/:id`, [
      'Allowed methods: GET, DELETE',
    ]);
  }

  async function handleApi(req, res, pathname) {
    const parts = pathname.split('/').filter(Boolean); // ['api', 'items', ':id']
    if (parts[1] !== 'items' || parts.length > 3) {
      return sendError(res, 404, 'NOT_FOUND', `Unknown API route ${pathname}`);
    }
    if (parts.length === 2) return handleCollection(req, res);
    return handleItem(req, res, parts[2]);
  }

  return async function handler(req, res) {
    setBaseHeaders(res);

    if (req.method === 'OPTIONS') {
      // CORS preflight: answer before doing any work.
      res.writeHead(204, { 'Access-Control-Max-Age': '86400' });
      return res.end();
    }

    let pathname;
    try {
      pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
    } catch {
      return sendText(res, 400, 'Bad request');
    }

    try {
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        return await handleApi(req, res, pathname);
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        return await serveStatic(req, res, pathname);
      }
      return sendError(res, 405, 'METHOD_NOT_ALLOWED', `Method ${req.method} is not allowed here`);
    } catch (err) {
      console.error('[server]', err);
      if (res.headersSent) return res.destroy();
      if (err.statusCode) {
        return sendError(res, err.statusCode, err.code || 'ERROR', err.message);
      }
      return sendError(res, 500, 'INTERNAL_ERROR', 'Unexpected server error');
    }
  };
}

function createServer(options = {}) {
  const dataFile = options.dataFile || DEFAULT_DATA_FILE;
  const publicDir = options.publicDir || DEFAULT_PUBLIC_DIR;
  const handler = createHandler({ dataFile, publicDir });
  return http.createServer((req, res) => {
    handler(req, res);
  });
}

if (require.main === module) {
  const server = createServer();
  server.listen(DEFAULT_PORT, () => {
    console.log(`Full-stack integration demo running at http://localhost:${DEFAULT_PORT}`);
    console.log(`Serving API from /api/items, front-end from ${DEFAULT_PUBLIC_DIR}`);
  });
}

module.exports = { createServer, validateItem };
