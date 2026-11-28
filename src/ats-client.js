const ATS_BASE_URL = process.env.ATS_BASE_URL || 'http://127.0.0.1:4310';
const REQUEST_TIMEOUT_MS = Number(process.env.ATS_REQUEST_TIMEOUT_MS) || 10_000;

function endpoint(baseUrl, path) {
  return new URL(path, `${baseUrl.replace(/\/+$/, '')}/`).toString();
}

export function createAtsClient({
  baseUrl = ATS_BASE_URL,
  fetchImpl = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  async function request(url, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }

  async function submitResult({ eventId, applicationId, outcome }) {
    let res;
    try {
      res = await request(endpoint(baseUrl, '/results'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, applicationId, outcome }),
      });
    } catch (error) {
      // A timeout or dropped connection is ambiguous: the worker looks up this
      // event before it ever submits again.
      return { ok: false, status: 0, message: error.message };
    }

    const body = await res.json().catch(() => ({}));
    if (res.status === 201 && typeof body.receiptId === 'string' && body.receiptId) {
      return { ok: true, receiptId: body.receiptId };
    }
    return {
      ok: false,
      status: res.status,
      message: body.error || (res.status === 201 ? 'ATS response missing receiptId' : 'ATS request failed'),
    };
  }

  async function findResult(eventId) {
    let res;
    try {
      const url = new URL(endpoint(baseUrl, '/results'));
      url.searchParams.set('eventId', eventId);
      res = await request(url.toString());
    } catch (error) {
      return { ok: false, status: 0, message: error.message };
    }

    const body = await res.json().catch(() => ({}));
    const validResults = Array.isArray(body.results) && body.results.every((result) => (
      typeof result?.receiptId === 'string' && result.receiptId.trim()
    ));
    if (res.ok && validResults) return { ok: true, results: body.results };
    return { ok: false, status: res.status, message: body.error || 'ATS lookup failed' };
  }

  return { submitResult, findResult };
}

const defaultClient = createAtsClient();

export const submitResult = defaultClient.submitResult;
export const findResult = defaultClient.findResult;
