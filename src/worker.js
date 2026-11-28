import db from './database.js';
import { submitResult, findResult } from './ats-client.js';

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const POLL_INTERVAL_MS = positiveInteger(process.env.POLL_INTERVAL_MS, 2000);
const MAX_BACKOFF_MS = 60_000;
const MAX_RETRIES = positiveInteger(process.env.MAX_RETRIES, 5);

/** Backoff delay based on attempt count: 1s, 2s, 4s, … capped at MAX_BACKOFF_MS */
export function backoffMs(attempts, maxBackoffMs = MAX_BACKOFF_MS) {
  return Math.min(1000 * 2 ** attempts, maxBackoffMs);
}

/** Check whether an event is ready for its next attempt based on backoff timing */
export function isReadyForRetry(event, now = Date.now()) {
  if (event.attempts === 0) return true;
  const updatedAt = new Date(event.updated_at + 'Z').getTime();
  return now - updatedAt >= backoffMs(event.attempts - 1);
}

export function createWorker({
  database = db,
  atsClient = { submitResult, findResult },
  pollIntervalMs = POLL_INTERVAL_MS,
  maxRetries = MAX_RETRIES,
  logger = console,
} = {}) {
  const getPending = database.prepare(`
    SELECT event_id, application_id, outcome, attempts, updated_at
    FROM events WHERE status = 'pending' ORDER BY created_at ASC
  `);
  const markDelivered = database.prepare(`
    UPDATE events SET status = 'delivered', receipt_id = @receiptId, updated_at = datetime('now')
    WHERE event_id = @eventId AND status = 'pending'
  `);
  const markNeedsAttention = database.prepare(`
    UPDATE events SET status = 'needs_attention', updated_at = datetime('now')
    WHERE event_id = @eventId AND status = 'pending'
  `);
  // Persist this before crossing the network boundary. If the process dies after
  // the ATS commits but before replying, restart recovery performs a lookup first.
  const startAttempt = database.prepare(`
    UPDATE events SET attempts = attempts + 1, updated_at = datetime('now')
    WHERE event_id = @eventId AND status = 'pending'
  `);
  const defer = database.prepare(`
    UPDATE events SET updated_at = datetime('now') WHERE event_id = @eventId AND status = 'pending'
  `);
  const inflight = new Set();
  let timer;
  let stopped = false;
  let running = false;
  let activePoll = Promise.resolve();

  async function processEvent(event) {
    const { event_id: eventId, application_id: applicationId, outcome } = event;

    // A previous submission may have succeeded even when its response was lost.
    // Resolve that ambiguity before considering the retry limit.
    if (event.attempts > 0) {
      const lookup = await atsClient.findResult(eventId);
      if (lookup.ok && lookup.results.length > 0) {
        markDelivered.run({ eventId, receiptId: lookup.results[0].receiptId });
        logger.log(`[worker] ${eventId} — found in ATS, marked delivered`);
        return;
      }
      if (!lookup.ok) {
        // A failed recovery check is also an unsuccessful delivery cycle. Do not
        // retry forever while the ATS is unavailable; surface it to an operator
        // once the configured retry budget is spent.
        if (event.attempts + 1 >= maxRetries) {
          markNeedsAttention.run({ eventId });
          logger.log(`[worker] ${eventId} — ATS lookup failed; marked needs_attention`);
        } else {
          startAttempt.run({ eventId });
          logger.log(`[worker] ${eventId} — ATS lookup failed, will retry later`);
        }
        return;
      }
    }

    if (event.attempts >= maxRetries) {
      markNeedsAttention.run({ eventId });
      logger.log(`[worker] ${eventId} — max retries (${maxRetries}) reached, marked needs_attention`);
      return;
    }

    startAttempt.run({ eventId });
    const result = await atsClient.submitResult({ eventId, applicationId, outcome });
    if (result.ok) {
      markDelivered.run({ eventId, receiptId: result.receiptId });
      logger.log(`[worker] ${eventId} — delivered (receipt: ${result.receiptId})`);
      return;
    }

    logger.log(`[worker] ${eventId} — delivery failed (status ${result.status}), attempt ${event.attempts + 1}`);
  }

  async function pollOnce() {
    const pending = getPending.all();
    for (const event of pending) {
      const eventId = event.event_id;
      if (inflight.has(eventId) || !isReadyForRetry(event)) continue;

      inflight.add(eventId);
      try {
        await processEvent(event);
      } catch (error) {
        // Keep the event pending after unexpected local errors. A subsequent
        // cycle uses the persisted attempt state to recover safely.
        defer.run({ eventId });
        logger.error(`[worker] ${eventId} — unexpected error: ${error.message}`);
      } finally {
        inflight.delete(eventId);
      }
    }
  }

  function runPoll() {
    if (stopped || running) return activePoll;
    running = true;
    activePoll = pollOnce()
      .catch((error) => logger.error(`[worker] poll failed: ${error.message}`))
      .finally(() => { running = false; });
    return activePoll;
  }

  return {
    pollOnce,
    start() {
      logger.log(`[worker] started — polling every ${pollIntervalMs}ms`);
      timer = setInterval(runPoll, pollIntervalMs);
      void runPoll();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await activePoll;
    },
  };
}

/** Start the polling loop. Returns a handle to stop it. */
export function startWorker(options) {
  const worker = createWorker(options);
  worker.start();
  return worker;
}
