import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createAtsClient } from './ats-client.js';
import { createDatabase } from './database.js';
import { createEventRepository, validateEvent } from './routes/events.js';
import { backoffMs, createWorker, isReadyForRetry } from './worker.js';

const silentLogger = { log() {}, error() {} };
const databases = [];

function memoryDatabase() {
  const database = createDatabase(':memory:');
  databases.push(database);
  return database;
}

function insertEvent(database, eventId = 'evt-1') {
  database.prepare(`
    INSERT INTO events (event_id, application_id, outcome)
    VALUES (?, 'app-1', 'review')
  `).run(eventId);
}

function eventRow(database, eventId = 'evt-1') {
  return database.prepare('SELECT * FROM events WHERE event_id = ?').get(eventId);
}

function ageEvent(database, eventId = 'evt-1') {
  database.prepare("UPDATE events SET updated_at = '2000-01-01 00:00:00' WHERE event_id = ?").run(eventId);
}

function response(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

afterEach(() => {
  while (databases.length) databases.pop().close();
});

describe('event validation and durable idempotency', () => {
  it('rejects non-strings and whitespace-only required fields', () => {
    assert.deepEqual(validateEvent({ eventId: 'evt', applicationId: 'app', outcome: 'review' }).valid, true);
    assert.equal(validateEvent({ eventId: 'evt', applicationId: ' ', outcome: 'review' }).valid, false);
    assert.equal(validateEvent({ eventId: 1, applicationId: 'app', outcome: 'review' }).valid, false);
  });

  it('uses event_id as the idempotency key without creating a second row', () => {
    const database = memoryDatabase();
    const events = createEventRepository(database);
    const event = { eventId: 'evt-1', applicationId: 'app-1', outcome: 'review' };

    assert.equal(events.accept(event).status, 'pending');
    assert.equal(events.accept(event).event_id, 'evt-1');
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM events').get().count, 1);
    assert.equal(events.accept({ ...event, outcome: 'fail' }).outcome, 'review');
  });

  it('enforces valid persisted statuses and non-negative attempt counts', () => {
    const database = memoryDatabase();
    assert.throws(() => database.prepare(`
      INSERT INTO events (event_id, application_id, outcome, status)
      VALUES ('invalid-status', 'app', 'review', 'unknown')
    `).run());
    assert.throws(() => database.prepare(`
      INSERT INTO events (event_id, application_id, outcome, attempts)
      VALUES ('invalid-attempts', 'app', 'review', -1)
    `).run());
  });
});

describe('ATS client', () => {
  it('sends the expected payload and returns a 201 receipt', async () => {
    const calls = [];
    const client = createAtsClient({
      baseUrl: 'http://ats.example/',
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return response(201, { receiptId: 'receipt-1' });
      },
    });

    assert.deepEqual(await client.submitResult({ eventId: 'evt-1', applicationId: 'app-1', outcome: 'review' }), {
      ok: true,
      receiptId: 'receipt-1',
    });
    assert.equal(calls[0].url, 'http://ats.example/results');
    assert.equal(calls[0].options.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].options.body), {
      eventId: 'evt-1', applicationId: 'app-1', outcome: 'review',
    });
  });

  it('returns HTTP and network failures without throwing', async () => {
    const httpClient = createAtsClient({ fetchImpl: async () => response(503, { error: 'offline' }) });
    assert.deepEqual(await httpClient.submitResult({ eventId: 'evt', applicationId: 'app', outcome: 'review' }), {
      ok: false, status: 503, message: 'offline',
    });

    const networkClient = createAtsClient({ fetchImpl: async () => { throw new Error('socket closed'); } });
    const result = await networkClient.findResult('evt/a');
    assert.equal(result.ok, false);
    assert.equal(result.status, 0);
    assert.equal(result.message, 'socket closed');
  });

  it('treats a malformed successful lookup as a failure', async () => {
    const client = createAtsClient({ fetchImpl: async () => response(200, {}) });
    assert.deepEqual(await client.findResult('evt-1'), {
      ok: false, status: 200, message: 'ATS lookup failed',
    });

    const missingReceiptClient = createAtsClient({ fetchImpl: async () => response(200, { results: [{}] }) });
    assert.equal((await missingReceiptClient.findResult('evt-1')).ok, false);
  });
});

describe('worker retry, recovery, and status transitions', () => {
  it('calculates bounded exponential backoff deterministically', () => {
    assert.equal(backoffMs(0), 1000);
    assert.equal(backoffMs(3), 8000);
    assert.equal(backoffMs(20), 60_000);
    assert.equal(isReadyForRetry({ attempts: 1, updated_at: '2026-01-01 00:00:00' }, Date.parse('2026-01-01T00:00:00.999Z')), false);
    assert.equal(isReadyForRetry({ attempts: 1, updated_at: '2026-01-01 00:00:00' }, Date.parse('2026-01-01T00:00:01.000Z')), true);
  });

  it('records an attempt before issuing the external request', async () => {
    const database = memoryDatabase();
    insertEvent(database);
    const worker = createWorker({
      database,
      logger: silentLogger,
      atsClient: {
        findResult: async () => ({ ok: true, results: [] }),
        submitResult: async () => {
          assert.equal(eventRow(database).attempts, 1);
          return { ok: false, status: 0, message: 'dropped reply' };
        },
      },
    });

    await worker.pollOnce();
    assert.equal(eventRow(database).status, 'pending');
    assert.equal(eventRow(database).attempts, 1);
  });

  it('recovers a lost response by lookup without a duplicate submit', async () => {
    const database = memoryDatabase();
    insertEvent(database, 'lost-unit');
    let submits = 0;
    const worker = createWorker({
      database,
      logger: silentLogger,
      atsClient: {
        findResult: async () => ({ ok: true, results: [{ receiptId: 'receipt-lost' }] }),
        submitResult: async () => {
          submits += 1;
          return { ok: false, status: 0, message: 'connection reset' };
        },
      },
    });

    await worker.pollOnce();
    ageEvent(database, 'lost-unit');
    await worker.pollOnce();

    assert.equal(submits, 1);
    assert.equal(eventRow(database, 'lost-unit').status, 'delivered');
    assert.equal(eventRow(database, 'lost-unit').receipt_id, 'receipt-lost');
  });

  it('retries failed delivery, then moves to needs_attention after the retry budget', async () => {
    const database = memoryDatabase();
    insertEvent(database, 'retry-unit');
    let submits = 0;
    const worker = createWorker({
      database,
      maxRetries: 2,
      logger: silentLogger,
      atsClient: {
        findResult: async () => ({ ok: true, results: [] }),
        submitResult: async () => {
          submits += 1;
          return { ok: false, status: 503, message: 'temporary' };
        },
      },
    });

    await worker.pollOnce();
    ageEvent(database, 'retry-unit');
    await worker.pollOnce();
    ageEvent(database, 'retry-unit');
    await worker.pollOnce();

    assert.equal(submits, 2);
    assert.equal(eventRow(database, 'retry-unit').status, 'needs_attention');
    assert.equal(eventRow(database, 'retry-unit').receipt_id, null);
  });
});
