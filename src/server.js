import express from 'express';
import eventsRouter from './routes/events.js';
import { startWorker } from './worker.js';

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json());

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Event routes
app.use('/events', eventsRouter);


const server = app.listen(PORT, () => {
  console.log(`Event relay listening on http://127.0.0.1:${PORT}`);
});

// Start background delivery worker
const worker = startWorker();

// Graceful shutdown
function shutdown(signal) {
  console.log(`\n${signal} received — shutting down`);
  worker.stop();
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export default app;
