import { pbkdf2 } from 'node:crypto';
import { promisify } from 'node:util';
import { integer, json, requireThat, serve } from './http.js';

const work = promisify(pbkdf2);
const id = process.env.REPLICA_ID;
const iterations = integer(Number(process.env.WORK_ITERATIONS), 'iterations', 1000, 50000);
requireThat(id && process.send, 'Start this service through an agent');
const startedAt = new Date().toISOString();
let inFlight = 0;
const server = await serve({ bind: '127.0.0.1', port: 0 }, async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  requireThat(req.method === 'GET', 'Method not allowed', 405);
  if (url.pathname === '/health' || url.pathname === '/app') {
    return json(res, 200, { id, startedAt, uptimeSeconds: Math.floor(process.uptime()) });
  }
  if (url.pathname === '/app/work') {
    const units = integer(Number(url.searchParams.get('units') ?? 1), 'units', 1, 8);
    requireThat(inFlight < 16, 'Replica is busy', 503);
    inFlight++;
    try {
      const digest = await work(id, 'benchmark', iterations * units, 16, 'sha256');
      return json(res, 200, { id, units, digest: digest.toString('hex') });
    } finally {
      inFlight--;
    }
  }
  json(res, 404, { error: 'Not found' });
});

process.send({ port: server.address().port });
function stop() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.once('disconnect', stop);
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
