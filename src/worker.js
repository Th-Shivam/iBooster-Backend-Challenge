import db from './database.js';
import { submitResult, findResult } from './ats-client.js';

const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 2000;
const MAX_BACKOFF_MS = 60_000;
const MAX_RETRIES = Number(process.env.MAX_RETRIES) || 5;

// Prepared statements
const getPending = db.prepare(`
  SELECT event_id, application_id, outcome, attempts, updated_at
  FROM events
  WHERE status = 'pending'
  ORDER BY created_at ASC
`);

const markDelivered = db.prepare(`
  UPDATE events
  SET status = 'delivered', receipt_id = @receiptId, updated_at = datetime('now')
  WHERE event_id = @eventId
`);

const markNeedsAttention = db.prepare(`
  UPDATE events
  SET status = 'needs_attention', updated_at = datetime('now')
  WHERE event_id = @eventId
`);

const bumpAttempts = db.prepare(`
  UPDATE events
  SET attempts = attempts + 1, updated_at = datetime('now')
  WHERE event_id = @eventId
`);

// In-flight set prevents concurrent processing of the same event
const inflight = new Set();

/** Backoff delay based on attempt count: 1s, 2s, 4s, … capped at MAX_BACKOFF_MS */
function backoffMs(attempts) {
  return Math.min(1000 * 2 ** attempts, MAX_BACKOFF_MS);
}

/** Check whether an event is ready for its next attempt based on backoff timing */
function isReadyForRetry(event) {
  if (event.attempts === 0) return true;
  const updatedAt = new Date(event.updated_at + 'Z').getTime();
  return Date.now() - updatedAt >= backoffMs(event.attempts - 1);
}

/** Process a single pending event */
async function processEvent(event) {
  const { event_id: eventId, application_id: applicationId, outcome } = event;

  // If retries exhausted, mark as needs_attention
  if (event.attempts >= MAX_RETRIES) {
    markNeedsAttention.run({ eventId });
    console.log(`[worker] ${eventId} — max retries (${MAX_RETRIES}) reached, marked needs_attention`);
    return;
  }

  // If we've tried before, check the ATS first to avoid duplicate records
  if (event.attempts > 0) {
    const lookup = await findResult(eventId);
    if (lookup.ok && lookup.results.length > 0) {
      // ATS already has this event — save the receipt and mark delivered
      markDelivered.run({ eventId, receiptId: lookup.results[0].receiptId });
      console.log(`[worker] ${eventId} — found in ATS, marked delivered`);
      return;
    }
    // If lookup itself failed (ATS down), skip this cycle
    if (!lookup.ok) {
      console.log(`[worker] ${eventId} — ATS lookup failed, will retry later`);
      bumpAttempts.run({ eventId });
      return;
    }
  }

  // Submit to ATS
  const result = await submitResult({ eventId, applicationId, outcome });

  if (result.ok) {
    markDelivered.run({ eventId, receiptId: result.receiptId });
    console.log(`[worker] ${eventId} — delivered (receipt: ${result.receiptId})`);
    return;
  }

  // Temporary failure — bump attempts for backoff
  bumpAttempts.run({ eventId });
  console.log(`[worker] ${eventId} — delivery failed (status ${result.status}), attempt ${event.attempts + 1}`);
}

/** One poll cycle: pick all ready pending events and process them */
async function pollOnce() {
  const pending = getPending.all();

  for (const event of pending) {
    const eventId = event.event_id;
    if (inflight.has(eventId)) continue;
    if (!isReadyForRetry(event)) continue;

    inflight.add(eventId);
    try {
      await processEvent(event);
    } catch (err) {
      console.error(`[worker] ${eventId} — unexpected error:`, err.message);
      bumpAttempts.run({ eventId });
    } finally {
      inflight.delete(eventId);
    }
  }
}

/** Start the polling loop. Returns a handle to stop it. */
export function startWorker() {
  console.log(`[worker] started — polling every ${POLL_INTERVAL_MS}ms`);

  const timer = setInterval(pollOnce, POLL_INTERVAL_MS);

  // Run the first poll immediately
  pollOnce();

  return { stop: () => clearInterval(timer) };
}
