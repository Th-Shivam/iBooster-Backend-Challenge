import { Router } from 'express';
import db from '../database.js';

const router = Router();

// Prepared statements
const insertEvent = db.prepare(`
  INSERT INTO events (event_id, application_id, outcome)
  VALUES (@eventId, @applicationId, @outcome)
`);

const findEvent = db.prepare(`
  SELECT event_id, application_id, outcome, status, receipt_id, attempts, created_at, updated_at
  FROM events WHERE event_id = ?
`);

// POST /events — accept an interview result event
router.post('/', (req, res) => {
  const { eventId, applicationId, outcome } = req.body ?? {};

  // Validate required fields are non-empty strings
  if (
    typeof eventId !== 'string' || !eventId.trim() ||
    typeof applicationId !== 'string' || !applicationId.trim() ||
    typeof outcome !== 'string' || !outcome.trim()
  ) {
    return res.status(400).json({
      error: 'eventId, applicationId and outcome must be non-empty strings.',
    });
  }

  // Check for existing event with the same ID
  const existing = findEvent.get(eventId);

  if (existing) {
    // Same ID, same payload → idempotent accept
    if (existing.application_id === applicationId && existing.outcome === outcome) {
      return res.status(202).json({
        eventId: existing.event_id,
        applicationId: existing.application_id,
        outcome: existing.outcome,
        status: existing.status,
      });
    }
    // Same ID, different payload → conflict
    return res.status(409).json({
      error: `Event ${eventId} already exists with a different payload.`,
    });
  }

  // Insert new event atomically
  try {
    insertEvent.run({ eventId, applicationId, outcome });
  } catch (err) {
    // Handle race condition: another request inserted between our check and insert
    if (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
      const race = findEvent.get(eventId);
      if (race && race.application_id === applicationId && race.outcome === outcome) {
        return res.status(202).json({
          eventId: race.event_id,
          applicationId: race.application_id,
          outcome: race.outcome,
          status: race.status,
        });
      }
      return res.status(409).json({
        error: `Event ${eventId} already exists with a different payload.`,
      });
    }
    throw err;
  }

  return res.status(202).json({ eventId, applicationId, outcome, status: 'pending' });
});

// GET /events/:eventId — look up event status
router.get('/:eventId', (req, res) => {
  const event = findEvent.get(req.params.eventId);

  if (!event) {
    return res.status(404).json({ error: 'Event not found.' });
  }

  return res.json({
    eventId: event.event_id,
    applicationId: event.application_id,
    outcome: event.outcome,
    status: event.status,
    receiptId: event.receipt_id ?? null,
  });
});

export default router;
