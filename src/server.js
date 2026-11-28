import express from 'express';
import { closeDatabase } from './database.js';
import eventsRouter from './routes/events.js';
import { startWorker } from './worker.js';

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '16kb' }));

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Event routes
app.use('/events', eventsRouter);

app.use((error, _req, res, _next) => {
  if (error instanceof SyntaxError && 'body' in error) {
    return res.status(400).json({ error: 'Malformed JSON.' });
  }
  if (error.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Body exceeds 16 KiB.' });
  }
  console.error('Request failed:', error.message);
  return res.status(500).json({ error: 'Internal server error.' });
});

const server = app.listen(PORT, () => {
  console.log(`Event relay listening on http://127.0.0.1:${PORT}`);
});

// Start background delivery worker
const worker = startWorker();

// Graceful shutdown
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} received — shutting down`);
  await worker.stop();
  server.close(() => {
    closeDatabase();
    console.log('Server closed');
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export default app;
