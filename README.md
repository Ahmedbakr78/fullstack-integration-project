# Full-Stack Integration Project

A small inventory app that demonstrates front-end/back-end integration over a JSON REST API.
The back end is a **zero-dependency Node.js HTTP server** (`node:http`) that persists data to a
local JSON file; the front end is a **single-page vanilla JS client** served by the same server.

Everything runs locally with nothing but Node.js 18+.

---

## 1. Architecture

```
┌──────────────────────────┐          JSON over HTTP          ┌────────────────────────────┐
│  Browser                 │  GET / POST / DELETE /api/items  │  Node.js http server       │
│  public/index.html       │ ───────────────────────────────▶ │  server.js                 │
│                          │ ◀─────────────────────────────── │                            │
│  • optimistic UI         │    JSON responses + ETags        │  • routing + validation    │
│  • debounced filter      │                                  │  • serialized mutations    │
│  • AbortController       │                                  │  • atomic JSON-file writes │
│  • ETag revalidation     │                                  │  • static file serving     │
└──────────────────────────┘                                  └──────────────┬─────────────┘
                                                                             │ read / write
                                                                             ▼
                                                                   data/items.json
```

One process serves both the static front end and the API, so there is no CORS problem in normal
use. The API still sends permissive CORS headers (and answers `OPTIONS` preflight) so the client
can also be opened from a separate dev server or a `file://` origin.

### Project structure

```
full-stack-integration/
├── server.js            # HTTP server: static files + JSON REST API
├── public/
│   └── index.html       # SPA: markup, styles, and client-side JS
├── test/
│   └── api.test.js      # 19 integration tests (node:test + fetch)
├── data/
│   └── items.json       # runtime persistence (gitignored)
├── package.json
└── README.md
```

---

## 2. Running it

```bash
# Start the app (http://localhost:3000)
npm start

# Run the test suite (starts its own server on a random port)
npm test
```

Environment variables: `PORT` (default `3000`), `DATA_FILE` (default `data/items.json`).

---

## 3. JSON API contract

Base URL: `/api/items`

### Item resource

```json
{
  "id": "438c62f4-2fd7-423f-a3a0-4c9ec3735698",
  "name": "Mechanical keyboard",
  "quantity": 2,
  "createdAt": "2026-12-20T17:00:55.572Z"
}
```

| Field       | Type   | Rules                                              |
| ----------- | ------ | -------------------------------------------------- |
| `id`        | string | UUID v4, assigned by the server                     |
| `name`      | string | Required, trimmed, 1–100 characters                 |
| `quantity`  | number | Integer 0–100000, defaults to `1`                   |
| `createdAt` | string | ISO-8601 timestamp, assigned by the server          |

### Endpoints

| Method | Path             | Request body          | Success response                          |
| ------ | ---------------- | --------------------- | ----------------------------------------- |
| GET    | `/api/items`     | –                     | `200` → `Item[]`, `ETag` header            |
| POST   | `/api/items`     | `{ name, quantity? }` | `201` → `Item`, `Location` header          |
| GET    | `/api/items/:id` | –                     | `200` → `Item`                            |
| DELETE | `/api/items/:id` | –                     | `204` → no body                           |

`GET /api/items` also supports conditional requests: send the previous `ETag` back as
`If-None-Match` and the server answers `304 Not Modified` with no body when nothing changed.

### Error shape

Every error is JSON with a stable shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Item validation failed",
    "details": ["\"name\" is required and must be a non-empty string"]
  }
}
```

`details` is optional and only present when there is more than one thing to say.

| Status | Code                 | When                                              |
| ------ | -------------------- | ------------------------------------------------- |
| 400    | `INVALID_JSON`       | Body is empty or not parseable JSON                |
| 400    | `VALIDATION_ERROR`   | Body is valid JSON but a field failed validation   |
| 404    | `NOT_FOUND`          | Unknown item id or unknown API route               |
| 405    | `METHOD_NOT_ALLOWED` | Method not supported on that route                |
| 413    | `PAYLOAD_TOO_LARGE`   | Body larger than 10 KiB                           |
| 500    | `INTERNAL_ERROR`     | Unexpected server failure                         |

### Example session

```bash
curl -s http://localhost:3000/api/items
# []

curl -s -X POST http://localhost:3000/api/items \
  -H 'Content-Type: application/json' \
  -d '{"name":"Mechanical keyboard","quantity":2}'
# {"id":"438c...","name":"Mechanical keyboard","quantity":2,"createdAt":"..."}

curl -s http://localhost:3000/api/items/438c...
curl -s -X DELETE http://localhost:3000/api/items/438c... -o /dev/null -w '%{http_code}\n'
# 204
```

---

## 4. Front-end integration

`public/index.html` is a single file with markup, styles, and the client script. Integration
features worth pointing out:

- **Fetch wrapper with structured errors** – non-2xx responses are converted into an `Error`
  carrying the server's `error.message` and `error.details`, so the UI can display exactly what
  the API rejected.
- **Loading states** – a status badge (`connecting…` / `syncing…` / `API connected` / `API error`),
  a loading placeholder, a submit button that becomes `Adding…`, and per-item disabled delete
  buttons while a request is pending.
- **Client + server validation** – the form checks name/quantity before sending anything, and
  still surfaces server-side 400s (the server is the source of truth).
- **Optimistic updates with rollback** – new items appear immediately (dimmed, dashed) and are
  replaced by the server's canonical record on success; on failure the ghost is removed. Deletes
  disappear immediately and are restored if the request fails.
- **Error banner with retry** – a failed list request shows the message and a Retry button.
- **Safe rendering** – item names are inserted with `textContent`, never `innerHTML`, so stored
  values cannot inject markup.

---

## 5. Integration issues debugged

These are the real problems hit while wiring the two halves together, and how they were fixed.

1. **CORS preflight failures.** Opening the page from a different origin made `POST`/`DELETE`
   fail before the request even ran, because the browser sends an `OPTIONS` preflight for
   non-simple requests and the server answered `405`.
   *Fix:* answer `OPTIONS` with `204` plus `Access-Control-Allow-Origin/Methods/Headers`, and add
   those headers to every response. Expose `ETag` and `Location` so the client can read them.

2. **`400 INVALID_JSON` on a valid-looking form submit.** The client was sending the body
   without `Content-Type: application/json` (and once sent a `FormData` object), so the server
   received something that was not JSON.
   *Fix:* always `JSON.stringify(...)` the payload and set the header explicitly.

3. **Server crash on malformed JSON.** `JSON.parse` inside an async handler rejected a promise
   nobody awaited, and the request hung until it timed out.
   *Fix:* a `readJsonBody` helper that never throws: it resolves `{ ok: false }` and the API
   responds `400 INVALID_JSON`. The whole handler is also wrapped in `try/catch` with a JSON 500
   fallback.

4. **Lost updates under concurrent writes.** Two rapid `POST`s read the same file, each appended
   to its own copy, and the second write silently discarded the first item.
   *Fix:* all read-modify-write cycles go through a promise queue (`createMutator`) so mutations
   are serialized, and writes go to a temp file that is `rename`d over the data file (atomic
   replace) so readers never see a half-written file. Covered by the "concurrent POSTs" test.

5. **Out-of-order responses (race condition).** Typing in the filter or hitting Retry quickly
   could leave an older `GET /api/items` response arriving last and overwriting newer state.
   *Fix:* keep an `AbortController` for the in-flight list request and abort it before starting
   the next one; ignore `AbortError`.

6. **Ghost items in the UI.** With optimistic updates, a failed `POST` left the temporary item
   on screen forever.
   *Fix:* keep the optimistic id, and on error remove it from state (and re-render). Deletes take
   a snapshot and restore it on failure.

7. **Double-delete after a failed request.** Deleting an item that was already deleted returned
   `404`, which the UI treated as an error even though the desired state was reached.
   *Fix:* treat `404` on `DELETE` as success (idempotent client behavior).

8. **Stored XSS via item names.** The first list renderer used `innerHTML` with the item name.
   *Fix:* build DOM nodes and set `textContent` instead.

9. **Path traversal on the static server.** `/..%2fserver.js` would have escaped `public/`.
   *Fix:* resolve the path and require it to stay inside the public directory (returns `400`),
   covered by a test.

---

## 6. Performance optimizations

- **ETag / `304 Not Modified`.** `GET /api/items` hashes the JSON payload into an `ETag`. Repeat
  loads send `If-None-Match` and get an empty `304` back, so the body is not transferred or
  re-rendered when nothing changed.
- **Aborting in-flight requests.** `AbortController` cancels superseded list requests instead of
  letting both download and compete.
- **Debounced filtering (200 ms).** Search filters the already-loaded array in memory; the debounce
  avoids a re-render on every keystroke and no extra API calls are made for filtering.
- **Minimal payloads.** API responses use compact `JSON.stringify` output (the data file is the only
  pretty-printed JSON), and the item resource contains only the four fields the client needs.
- **`Content-Length` on every response** so clients know exactly when a response ends, and Node's
  default keep-alive reuses the connection across requests.
- **`Cache-Control: no-cache`** – the client may store responses but must revalidate, which is the
  cheap correct default for mutable data.
- **Serialized, atomic writes** – avoids corrupt files and lost work; `rename` is cheap and leaves
  the data file always readable.
- **DOM built once per render** – `replaceChildren` swaps the list in one operation instead of
  incremental, layout-thrashing updates.

---

## 7. Tests

`test/api.test.js` boots the real server on an ephemeral port with a temporary data file and
exercises it over real HTTP with `fetch` (no mocks, no external dependencies):

```bash
npm test
```

Coverage (19 tests, all passing):

- empty list on first `GET`
- `POST` creates an item (`201`, UUID, `Location` header, timestamps)
- name trimming and default quantity
- validation failures: missing name, negative quantity, name > 100 chars
- malformed JSON → `INVALID_JSON`
- `GET /api/items/:id` for existing and unknown ids
- `ETag` revalidation → `304`
- CORS preflight → `204`
- `405` for unsupported methods, JSON `404` for unknown API routes
- persistence to the JSON file
- **10 concurrent `POST`s do not lose updates**
- `DELETE` → `204` then `404`; deleting an unknown id → `404`
- static front end served at `/`
- path traversal rejected

Latest run:

```
# tests 19
# pass 19
# fail 0
```

---

## 8. How Copilot assisted

A reflective summary of where Microsoft Copilot helped at each step, and where it did not.

**1. Scaffolding and architecture.** Copilot suggested the smallest sensible shape for the project:
one Node process serving both the static front end and the API, with a JSON file for persistence.
That removed a whole class of setup problems (no bundler, no database) and kept the focus on the
integration itself. I refined the plan by adding the test file and the error contract it proposed
but did not flesh out.

**2. Generating the back end.** I prompted for a REST handler with `GET/POST/GET :id/DELETE :id`,
validation, and file persistence. Copilot produced a working first draft using `http.createServer`.
I then refined it: extracted `sendJson`/`sendError` helpers, added status codes it initially missed
(`201` with `Location`, `204` for delete), and made the handler fully async with a top-level
`try/catch`.

**3. JSON structures for API communication.** Copilot proposed the item shape
(`id/name/quantity/createdAt`) and the nested error envelope
`{ error: { code, message, details } }`. I kept the envelope because it lets the client branch on a
stable `code` while showing a human-readable `message`, and documented both in this README before
writing the client, so both sides were built against the same contract.

**4. Front-end integration.** Copilot generated the first `fetch` calls and the list/form
rendering. The useful refinements came from asking "what can go wrong here?" – that is where the
optimistic-update rollback, the pending state per item, and the loading/error states came from. I
rewrote the renderer to use `textContent` after noticing the injection risk.

**5. Debugging.** Copilot was most helpful when I pasted the actual failing response and headers
rather than asking generically. It correctly explained the CORS preflight failure and the
read-modify-write race, and proposed the serialized mutation queue and atomic `rename` write. For
the hanging request caused by malformed JSON it initially suggested a bare `try/catch` around
`JSON.parse`; I refined that into a non-throwing `readJsonBody` helper.

**6. Performance.** Copilot listed the usual suspects (debouncing, caching, aborting requests). I
chose the ones that fit this app – ETag revalidation, `AbortController`, debounced in-memory
filtering, compact payloads – and implemented and documented each one, adding the ETag test to
prove the `304` path actually works.

**7. Testing.** Copilot drafted the first tests. I expanded them to cover the bugs found in step 5
(concurrent writes, malformed JSON, path traversal), because a test that reproduces a past bug is
worth more than one that just checks the happy path.

**Takeaway.** Copilot was a fast pair for boilerplate and for naming the likely cause of an
integration bug, but every final decision – the error contract, the concurrency fix, the security
fixes, what to test – needed review and refinement. The workflow that worked best was: generate a
draft, run it, paste back the real error, and iterate.
