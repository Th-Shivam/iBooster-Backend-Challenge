const ATS_BASE_URL = process.env.ATS_BASE_URL || 'http://127.0.0.1:4310';

/**
 * POST /results — submit an event to the ATS.
 * Returns { ok: true, receiptId } on success, or { ok: false, status, message } on failure.
 */
export async function submitResult({ eventId, applicationId, outcome }) {
  let res;
  try {
    res = await fetch(`${ATS_BASE_URL}/results`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId, applicationId, outcome }),
    });
  } catch (err) {
    // Network error (connection refused, socket destroyed, etc.)
    return { ok: false, status: 0, message: err.message };
  }

  const body = await res.json().catch(() => ({}));

  if (res.status === 201) {
    return { ok: true, receiptId: body.receiptId };
  }

  return { ok: false, status: res.status, message: body.error || 'ATS request failed' };
}

/**
 * GET /results?eventId=... — look up records in the ATS for a given eventId.
 * Returns { ok: true, results: [...] } on success, or { ok: false, status, message } on failure.
 */
export async function findResult(eventId) {
  let res;
  try {
    res = await fetch(`${ATS_BASE_URL}/results?eventId=${encodeURIComponent(eventId)}`);
  } catch (err) {
    return { ok: false, status: 0, message: err.message };
  }

  const body = await res.json().catch(() => ({}));

  if (res.ok) {
    return { ok: true, results: body.results || [] };
  }

  return { ok: false, status: res.status, message: body.error || 'ATS lookup failed' };
}
