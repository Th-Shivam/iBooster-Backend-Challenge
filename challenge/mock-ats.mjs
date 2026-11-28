import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const port = Number(process.env.PORT || 4310);
const stateFile = resolve(process.env.MOCK_ATS_STATE || '.mock-ats-state.json');
const bodyLimit = 16 * 1024;

let state = { results: [], triggeredFaults: [] };
if (existsSync(stateFile)) {
  state = JSON.parse(readFileSync(stateFile, 'utf8'));
  if (!Array.isArray(state.results) || !Array.isArray(state.triggeredFaults)) {
    throw new Error('Invalid mock ATS state file.');
  }
}
mkdirSync(dirname(stateFile), { recursive: true });

function commit(nextState) {
  const temporaryFile = stateFile + '.tmp';
  writeFileSync(temporaryFile, JSON.stringify(nextState));
  renameSync(temporaryFile, stateFile);
  state = nextState;
}

function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function acceptResult(request, response) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    request.resume();
    return reply(response, 415, { error: 'Use application/json.' });
  }

  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes <= bodyLimit) chunks.push(chunk);
  }
  if (bytes > bodyLimit) return reply(response, 413, { error: 'Body exceeds 16 KiB.' });

  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return reply(response, 400, { error: 'Malformed JSON.' });
  }
  const fields = ['eventId', 'applicationId', 'outcome'];
  if (!fields.every(key => typeof payload?.[key] === 'string' && payload[key].trim())) {
    return reply(response, 400, { error: 'eventId, applicationId and outcome must be nonempty strings.' });
  }

  const { eventId, applicationId, outcome } = payload;
  const firstFault = !state.triggeredFaults.includes(eventId);
  if (firstFault && eventId.startsWith('retry-')) {
    commit({ ...state, triggeredFaults: [...state.triggeredFaults, eventId] });
    return reply(response, 503, { error: 'Temporarily unavailable.' });
  }

  const record = { receiptId: randomUUID(), eventId, applicationId, outcome };
  const dropResponse = firstFault && eventId.startsWith('lost-');
  commit({
    results: [...state.results, record],
    triggeredFaults: dropResponse ? [...state.triggeredFaults, eventId] : state.triggeredFaults,
  });
  if (dropResponse) return request.socket.destroy();
  reply(response, 201, { receiptId: record.receiptId });
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/health') {
      return reply(response, 200, { status: 'ok' });
    }
    if (request.method === 'GET' && url.pathname === '/results') {
      const eventId = url.searchParams.get('eventId');
      if (!eventId?.trim()) return reply(response, 400, { error: 'eventId query parameter is required.' });
      return reply(response, 200, { results: state.results.filter(row => row.eventId === eventId) });
    }
    if (request.method === 'POST' && url.pathname === '/results') {
      return await acceptResult(request, response);
    }
    reply(response, 404, { error: 'Unknown route.' });
  } catch {
    if (!response.destroyed) reply(response, 500, { error: 'Mock ATS request failed.' });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log('Mock ATS listening at http://127.0.0.1:' + server.address().port);
  console.log('State file: ' + stateFile);
});
