import { Router } from 'express';
import db from '../database.js';

const validationError = 'eventId, applicationId and outcome must be non-empty strings.';

export function validateEvent(payload) {
  const { eventId, applicationId, outcome } = payload ?? {};
  if (
    typeof eventId !== 'string' || !eventId.trim() ||
    typeof applicationId !== 'string' || !applicationId.trim() ||
    typeof outcome !== 'string' || !outcome.trim()
  ) {
    return { valid: false, error: validationError };
  }
  return { valid: true, event: { eventId, applicationId, outcome } };
}

export function createEventRepository(database) {
  const insertEvent = database.prepare(`
    INSERT INTO events (event_id, application_id, outcome)
    VALUES (@eventId, @applicationId, @outcome)
  `);
  const findEvent = database.prepare(`
    SELECT event_id, application_id, outcome, status, receipt_id, attempts, created_at, updated_at
    FROM events WHERE event_id = ?
  `);

  function accept(event) {
    const existing = findEvent.get(event.eventId);
    if (existing) return existing;

    try {
      insertEvent.run(event);
    } catch (error) {
      // The primary key is the idempotency key. If another request won the insert,
      // read its durable row and let the caller compare payloads.
      if (!String(error.code).startsWith('SQLITE_CONSTRAINT')) throw error;
    }
    return findEvent.get(event.eventId);
  }

  return { accept, find: (eventId) => findEvent.get(eventId) };
}

function eventResponse(event) {
  return {
    eventId: event.event_id,
    applicationId: event.application_id,
    outcome: event.outcome,
    status: event.status,
  };
}

export function createEventsRouter(database = db) {
  const router = Router();
  const events = createEventRepository(database);

  router.post('/', (req, res) => {
    const validation = validateEvent(req.body);
    if (!validation.valid) return res.status(400).json({ error: validation.error });

    const { eventId, applicationId, outcome } = validation.event;
    const stored = events.accept(validation.event);
    if (stored.application_id !== applicationId || stored.outcome !== outcome) {
      return res.status(409).json({
        error: `Event ${eventId} already exists with a different payload.`,
      });
    }

    return res.status(202).json(eventResponse(stored));
  });

  router.get('/:eventId', (req, res) => {
    const event = events.find(req.params.eventId);
    if (!event) return res.status(404).json({ error: 'Event not found.' });

    return res.json({ ...eventResponse(event), receiptId: event.receipt_id ?? null });
  });

  return router;
}

export default createEventsRouter();
