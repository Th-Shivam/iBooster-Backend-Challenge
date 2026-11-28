# iBooster Event Relay

A backend service that accepts interview result events from iBooster and delivers them **exactly once** to a client's Applicant Tracking System (ATS). Events are durably stored in SQLite and delivered asynchronously via a background worker with retry logic.

## Architecture

```
┌────────────┐    POST /events     ┌──────────────────┐    POST /results    ┌───────────┐
│            │ ──────────────────▶  │  Event Relay     │ ─────────────────▶  │  Mock ATS │
│  Client /  │    GET /events/:id  │                  │    GET /results     │  :4310    │
│  HR System │ ◀────────────────── │  :3000           │ ◀───────────────── │           │
│            │                     │  ┌────────────┐  │                     └───────────┘
└────────────┘                     │  │  SQLite DB │  │
                                   │  │  (WAL mode)│  │
                                   │  └────────────┘  │
                                   │  ┌────────────┐  │
                                   │  │  Worker    │  │
                                   │  │  (polling) │  │
                                   │  └────────────┘  │
                                   └──────────────────┘
```

**Flow**: Client POSTs an event → stored durably in SQLite as `pending` → background worker picks it up → forwards to ATS → on success, marks `delivered` with the ATS receipt ID.

## Prerequisites

- **Node.js** ≥ 18 (tested on v20)
- **npm**
- A C/C++ toolchain for `better-sqlite3` native compilation (usually pre-installed on Linux/macOS; on Windows use `windows-build-tools`)

## Installation

```bash
git clone https://github.com/Th-Shivam/iBooster-Backend-Challenge.git
cd iBooster-Backend-Challenge
npm install
```

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Service listen port |
| `ATS_BASE_URL` | `http://127.0.0.1:4310` | Mock ATS base URL |
| `DB_PATH` | `data/events.db` | SQLite database file path |
| `POLL_INTERVAL_MS` | `2000` | Worker polling interval (ms) |
| `MAX_RETRIES` | `5` | Max delivery attempts before marking `needs_attention` |
| `ATS_REQUEST_TIMEOUT_MS` | `10000` | Timeout for each ATS HTTP request (ms) |

## Quick Start

### 1. Start the mock ATS

```bash
npm run mock-ats
# Mock ATS listening at http://127.0.0.1:4310
```

### 2. Start the backend (in a separate terminal)

```bash
npm start
# Event relay listening on http://127.0.0.1:3000
```

Or with custom configuration:

```bash
PORT=3001 ATS_BASE_URL=http://127.0.0.1:4310 npm start
```

## API Endpoints

### `GET /health`

Health check.

```bash
curl http://127.0.0.1:3000/health
```

```json
{"status":"ok"}
```

---

### `POST /events`

Accept an interview result event. The event is stored durably and delivered to the ATS asynchronously.

**Request:**

```bash
curl -X POST http://127.0.0.1:3000/events \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-101","applicationId":"app-42","outcome":"review"}'
```

**Success (202):**

```json
{"eventId":"evt-101","applicationId":"app-42","outcome":"review","status":"pending"}
```

**Validation error (400):**

```json
{"error":"eventId, applicationId and outcome must be non-empty strings."}
```

**Conflict — same eventId, different payload (409):**

```json
{"error":"Event evt-101 already exists with a different payload."}
```

**Idempotent replay** — submitting the same eventId with the same payload returns `202` without creating a duplicate.

---

### `GET /events/:eventId`

Look up an event's delivery status.

```bash
curl http://127.0.0.1:3000/events/evt-101
```

**Pending:**

```json
{"eventId":"evt-101","applicationId":"app-42","outcome":"review","status":"pending","receiptId":null}
```

**Delivered:**

```json
{"eventId":"evt-101","applicationId":"app-42","outcome":"review","status":"delivered","receiptId":"a1b2c3d4-..."}
```

**Needs attention:**

```json
{"eventId":"evt-101","applicationId":"app-42","outcome":"review","status":"needs_attention","receiptId":null}
```

**Unknown event (404):**

```json
{"error":"Event not found."}
```

## Running Automated Tests

```bash
npm test
```

Run individual layers with `npm run test:unit` and `npm run test:integration`.

The unit suite covers validation/idempotency, persistence constraints, ATS HTTP/network handling, retry/backoff, lost-response reconciliation, and status transitions. The integration suite covers input validation, idempotency/conflicts, concurrent duplicate requests, normal delivery, `retry-*` recovery, `lost-*` recovery without duplicates, restart recovery, and `needs_attention` escalation. Integration tests use isolated ports (3099/4399) and a separate database so they won't interfere with a running dev instance.

## Verifying Delivery Scenarios

### Replay — idempotent duplicate

```bash
# Submit the same event twice
curl -s -X POST http://127.0.0.1:3000/events \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-1","applicationId":"app-1","outcome":"pass"}'

curl -s -X POST http://127.0.0.1:3000/events \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-1","applicationId":"app-1","outcome":"pass"}'

# Verify exactly one record in the ATS
curl -s "http://127.0.0.1:4310/results?eventId=evt-1"
# → results array should contain exactly 1 entry
```

### retry-* — 503 recovery

```bash
# The mock ATS returns 503 on the first POST for retry-* IDs
curl -s -X POST http://127.0.0.1:3000/events \
  -H "Content-Type: application/json" \
  -d '{"eventId":"retry-1","applicationId":"app-1","outcome":"review"}'

# Wait a few seconds for the worker to retry
sleep 4

curl -s http://127.0.0.1:3000/events/retry-1
# → status: "delivered", receiptId present

curl -s "http://127.0.0.1:4310/results?eventId=retry-1"
# → exactly 1 record
```

### lost-* — dropped connection recovery

```bash
# The mock ATS saves the record but destroys the socket on the first POST for lost-* IDs
curl -s -X POST http://127.0.0.1:3000/events \
  -H "Content-Type: application/json" \
  -d '{"eventId":"lost-1","applicationId":"app-1","outcome":"fail"}'

# Worker detects the network error, then checks the ATS before re-submitting
sleep 4

curl -s http://127.0.0.1:3000/events/lost-1
# → status: "delivered", receiptId present

curl -s "http://127.0.0.1:4310/results?eventId=lost-1"
# → exactly 1 record (no duplicate)
```

## Restart Recovery

Events are persisted in SQLite the moment `POST /events` returns `202`. If the service restarts, the background worker automatically picks up all `pending` events and resumes delivery.

**Manual verification:**

```bash
# 1. Stop the mock ATS (or don't start it)
# 2. Submit an event
curl -s -X POST http://127.0.0.1:3000/events \
  -H "Content-Type: application/json" \
  -d '{"eventId":"restart-1","applicationId":"app-1","outcome":"pass"}'

# 3. Stop the backend (Ctrl+C or kill)
# 4. Start the mock ATS
npm run mock-ats

# 5. Restart the backend
npm start

# 6. After a few seconds, check the event
curl -s http://127.0.0.1:3000/events/restart-1
# → status: "delivered"
```

## Handling Stuck Events (`needs_attention`)

If delivery fails after `MAX_RETRIES` attempts (default: 5), the event is marked `needs_attention` and the worker stops retrying it.

### Finding stuck events

```bash
# Query SQLite directly
sqlite3 data/events.db "SELECT event_id, attempts, updated_at FROM events WHERE status = 'needs_attention';"
```

Or via the API:

```bash
curl -s http://127.0.0.1:3000/events/<eventId>
# → status: "needs_attention"
```

### Recovering a stuck event

Once the root cause is resolved (ATS back online, network fixed), reset the event to `pending`:

```bash
sqlite3 data/events.db "UPDATE events SET status = 'pending', attempts = 0, updated_at = datetime('now') WHERE event_id = '<eventId>';"
```

The worker will pick it up on the next poll cycle and attempt delivery again.

## Persistent Data

All event data lives in a single SQLite file:

```
data/events.db          # Main database
data/events.db-wal      # Write-ahead log (WAL mode)
data/events.db-shm      # Shared memory file
```

The `data/` directory is excluded from Git. To reset all state, delete `data/events.db` and restart the service.

**Schema:**

| Column | Type | Description |
|---|---|---|
| `event_id` | TEXT (PK) | Unique event identifier |
| `application_id` | TEXT | Application reference |
| `outcome` | TEXT | Interview result |
| `status` | TEXT | `pending`, `delivered`, or `needs_attention` |
| `receipt_id` | TEXT | ATS receipt ID (null until delivered) |
| `attempts` | INTEGER | Delivery-recovery failures consumed from the retry budget |
| `created_at` | TEXT | When the event was accepted |
| `updated_at` | TEXT | Last status change |

## Production Limitation

**Single-instance only.** The current architecture uses an in-memory `inflight` set to prevent concurrent processing of the same event, and SQLite is designed for single-writer access. Running multiple service instances would risk duplicate ATS submissions and database lock contention.

**How to address it:** Replace SQLite with PostgreSQL (or another multi-writer database) and use row-level locking (`SELECT ... FOR UPDATE SKIP LOCKED`) to safely distribute work across multiple worker instances. This would also enable horizontal scaling behind a load balancer.

## License

UNLICENSED — interview exercise.
