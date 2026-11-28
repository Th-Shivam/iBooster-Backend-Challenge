import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';

// --- Config (use non-default ports so tests don't clash with a running dev instance) ---

const SVC_PORT = 3099;
const ATS_PORT = 4399;
const SVC_URL = `http://127.0.0.1:${SVC_PORT}`;
const ATS_URL = `http://127.0.0.1:${ATS_PORT}`;
const DB_PATH = resolve('data/test-events.db');
const ATS_STATE = resolve('data/.mock-ats-test-state.json');

// --- Helpers ---

function cleanState() {
  for (const f of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`, ATS_STATE, `${ATS_STATE}.tmp`]) {
    try { rmSync(f); } catch {}
  }
}

function startProc(cmd, args, env = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let settled = false;
    const timeout = setTimeout(() => fail(new Error(`Process startup timeout:\n${output}`)), 10_000);
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    };
    const ready = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(proc);
    };
    const handler = (data) => {
      output += data.toString();
      if (output.toLowerCase().includes('listening')) {
        ready();
      }
    };
    proc.stdout.on('data', handler);
    proc.stderr.on('data', handler);
    proc.on('error', fail);
    proc.on('exit', (code, signal) => fail(new Error(`Process exited during startup (${code ?? signal}):\n${output}`)));
  });
}

function stopProc(proc) {
  return new Promise((res) => {
    if (!proc || proc.killed) return res();
    proc.on('exit', res);
    proc.kill('SIGTERM');
    setTimeout(() => { if (!proc.killed) proc.kill('SIGKILL'); res(); }, 3000);
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(path, body) {
  const res = await fetch(`${SVC_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function get(path) {
  const res = await fetch(`${SVC_URL}${path}`);
  return { status: res.status, body: await res.json() };
}

function startServer(extra = {}) {
  return startProc('node', ['src/server.js'], {
    PORT: String(SVC_PORT),
    DB_PATH,
    ATS_BASE_URL: ATS_URL,
    POLL_INTERVAL_MS: '300',
    ...extra,
  });
}

function startAts() {
  return startProc('node', ['challenge/mock-ats.mjs'], {
    PORT: String(ATS_PORT),
    MOCK_ATS_STATE: ATS_STATE,
  });
}

// ==================== Tests ====================

// --- 1–4: POST /events validation ---

describe('POST /events — validation', () => {
  let server;

  before(async () => {
    cleanState();
    server = await startServer();
  });
  after(async () => {
    await stopProc(server);
    cleanState();
  });

  it('1. accepts valid input and returns 202', async () => {
    const r = await post('/events', { eventId: 'v-1', applicationId: 'app-1', outcome: 'pass' });
    assert.equal(r.status, 202);
    assert.equal(r.body.eventId, 'v-1');
    assert.equal(r.body.status, 'pending');
  });

  it('2. rejects missing fields with 400', async () => {
    const r = await post('/events', { eventId: 'v-2' });
    assert.equal(r.status, 400);
    assert.ok(r.body.error);
  });

  it('2b. rejects empty-string fields with 400', async () => {
    const r = await post('/events', { eventId: 'v-3', applicationId: '', outcome: 'pass' });
    assert.equal(r.status, 400);
  });

  it('3. returns 202 for duplicate with identical payload', async () => {
    const r = await post('/events', { eventId: 'v-1', applicationId: 'app-1', outcome: 'pass' });
    assert.equal(r.status, 202);
    assert.equal(r.body.eventId, 'v-1');
  });

  it('4. returns 409 for duplicate with different payload', async () => {
    const r = await post('/events', { eventId: 'v-1', applicationId: 'app-1', outcome: 'fail' });
    assert.equal(r.status, 409);
    assert.ok(r.body.error);
  });
});

// --- 5: GET /events/:eventId ---

describe('GET /events/:eventId', () => {
  let server;

  before(async () => {
    cleanState();
    server = await startServer();
    await post('/events', { eventId: 'g-1', applicationId: 'app-1', outcome: 'review' });
  });
  after(async () => {
    await stopProc(server);
    cleanState();
  });

  it('5a. returns existing event with pending status', async () => {
    const r = await get('/events/g-1');
    assert.equal(r.status, 200);
    assert.equal(r.body.eventId, 'g-1');
    assert.equal(r.body.status, 'pending');
    assert.equal(r.body.receiptId, null);
  });

  it('5b. returns 404 for unknown event', async () => {
    const r = await get('/events/unknown-999');
    assert.equal(r.status, 404);
  });
});

// --- 6: Normal ATS delivery ---

describe('ATS delivery — normal', () => {
  let server, ats;

  before(async () => {
    cleanState();
    ats = await startAts();
    server = await startServer();
  });
  after(async () => {
    await stopProc(server);
    await stopProc(ats);
    cleanState();
  });

  it('6. delivers concurrent duplicate submissions exactly once', async () => {
    const event = { eventId: 'del-1', applicationId: 'app-1', outcome: 'pass' };
    const responses = await Promise.all([post('/events', event), post('/events', event)]);
    assert.deepEqual(responses.map((response) => response.status), [202, 202]);
    await wait(2000);
    const r = await get('/events/del-1');
    assert.equal(r.body.status, 'delivered');
    assert.ok(r.body.receiptId);

    const atsRes = await (await fetch(`${ATS_URL}/results?eventId=del-1`)).json();
    assert.equal(atsRes.results.length, 1);
    assert.equal(atsRes.results[0].receiptId, r.body.receiptId);
  });
});

// --- 7: retry-* failure and recovery ---

describe('ATS delivery — retry-* recovery', () => {
  let server, ats;

  before(async () => {
    cleanState();
    ats = await startAts();
    server = await startServer();
  });
  after(async () => {
    await stopProc(server);
    await stopProc(ats);
    cleanState();
  });

  it('7. recovers from 503 and delivers on retry', async () => {
    await post('/events', { eventId: 'retry-t1', applicationId: 'app-1', outcome: 'review' });
    await wait(4000);
    const r = await get('/events/retry-t1');
    assert.equal(r.body.status, 'delivered');
    assert.ok(r.body.receiptId);

    // Exactly one record in the ATS
    const atsRes = await (await fetch(`${ATS_URL}/results?eventId=retry-t1`)).json();
    assert.equal(atsRes.results.length, 1);
  });
});

// --- 8: lost-* recovery without duplicate ATS records ---

describe('ATS delivery — lost-* recovery', () => {
  let server, ats;

  before(async () => {
    cleanState();
    ats = await startAts();
    server = await startServer();
  });
  after(async () => {
    await stopProc(server);
    await stopProc(ats);
    cleanState();
  });

  it('8. recovers from lost response with exactly one ATS record', async () => {
    await post('/events', { eventId: 'lost-t1', applicationId: 'app-1', outcome: 'fail' });
    await wait(4000);
    const r = await get('/events/lost-t1');
    assert.equal(r.body.status, 'delivered');
    assert.ok(r.body.receiptId);

    // Critical: must not create a duplicate in the ATS
    const atsRes = await (await fetch(`${ATS_URL}/results?eventId=lost-t1`)).json();
    assert.equal(atsRes.results.length, 1, 'Must have exactly 1 ATS record');
  });
});

// --- 9: Restart recovery ---

describe('Restart recovery', () => {
  it('9. delivers pending event after service restart', async () => {
    cleanState();

    // Start server WITHOUT ATS
    let server = await startServer();
    await post('/events', { eventId: 'rs-1', applicationId: 'app-1', outcome: 'pass' });
    await wait(500);

    // Confirm pending
    const before = await get('/events/rs-1');
    assert.equal(before.body.status, 'pending');

    // Stop server
    await stopProc(server);
    await wait(500);

    // Start ATS, then restart server
    const ats = await startAts();
    server = await startServer();
    await wait(3000);

    // Should now be delivered
    const after = await get('/events/rs-1');
    assert.equal(after.body.status, 'delivered');
    assert.ok(after.body.receiptId);

    await stopProc(server);
    await stopProc(ats);
    cleanState();
  });
});

// --- 10: needs_attention after MAX_RETRIES ---

describe('needs_attention after max retries', () => {
  let server;

  before(async () => {
    cleanState();
    // No ATS running — every delivery attempt will fail
    server = await startServer({ MAX_RETRIES: '2' });
  });
  after(async () => {
    await stopProc(server);
    cleanState();
  });

  it('10. marks event as needs_attention when retries are exhausted', async () => {
    await post('/events', { eventId: 'na-1', applicationId: 'app-1', outcome: 'review' });
    await wait(8000);
    const r = await get('/events/na-1');
    assert.equal(r.body.status, 'needs_attention');
    assert.equal(r.body.receiptId, null);
  });
});
