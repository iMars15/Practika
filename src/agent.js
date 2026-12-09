import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import {
  authenticate, call, HttpError, integer, json, readConfig, readJson, requireThat, secret, serve
} from './http.js';

const config = await readConfig();
const { id, bind } = config;
const token = secret(config.token, 'token');
const capacity = integer(config.capacity ?? 8, 'capacity', 1, 64);
requireThat(typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(id), 'Invalid node ID');
requireThat(bind === '127.0.0.1' || config.tls || config.allowPrivateHttp === true,
  'Use TLS or explicitly allow HTTP on a protected private network');
const service = fileURLToPath(new URL('./workload.js', import.meta.url));
const replicas = new Map();
let leaseUntil = 0;
let shuttingDown = false;

function info(replica, state) {
  return {
    id: replica.id, state, pid: replica.child.pid ?? null,
    startedAt: replica.startedAt,
    uptimeSeconds: Math.floor((Date.now() - Date.parse(replica.startedAt)) / 1000)
  };
}

function replicaCall(replica, path, timeout) {
  return call(new URL(path, 'http://127.0.0.1:' + replica.port), { timeout });
}

function stop(replica) {
  if (replica.stopping) return replica.stopping;
  replica.stopping = (async () => {
    replica.child.kill();
    const force = setTimeout(() => replica.child.kill('SIGKILL'), 2200);
    try {
      await replica.closed;
    } finally {
      clearTimeout(force);
    }
  })();
  return replica.stopping;
}

async function start(replicaId, launch) {
  requireThat(!shuttingDown && Date.now() < leaseUntil, 'No active controller lease', 409);
  const iterations = integer(launch.iterations, 'iterations', 1000, 50000);
  requireThat(launch.service === 'workload', 'Unknown workload');
  const current = replicas.get(replicaId);
  if (current) {
    requireThat(!current.stopping && current.iterations === iterations,
      'Replica ID is already in use', 409);
    await current.ready;
    return current;
  }
  requireThat(replicas.size < capacity, 'Node is at capacity', 409);
  const child = fork(service, [], {
    env: { REPLICA_ID: replicaId, WORK_ITERATIONS: String(iterations), SystemRoot: process.env.SystemRoot },
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  const replica = { id: replicaId, child, iterations, startedAt: new Date().toISOString() };
  replicas.set(replicaId, replica);
  replica.closed = new Promise(resolve => {
    child.once('close', () => {
      replicas.delete(replicaId);
      resolve();
    });
  });
  child.on('error', error => console.error(error.message));
  replica.ready = (async () => {
    const signal = AbortSignal.timeout(2400);
    try {
      const { port } = await Promise.race([
        once(child, 'message', { signal }).then(([message]) => message),
        replica.closed.then(() => { throw new Error('Workload exited'); })
      ]);
      replica.port = integer(port, 'workload port', 1, 65535);
      return await replicaCall(replica, '/health', 750);
    } catch (error) {
      void stop(replica);
      throw new HttpError(503, 'Workload failed to start: ' + error.message);
    }
  })();
  await replica.ready;
  return replica;
}

async function probe(replica) {
  if (replica.stopping) return info(replica, 'stopping');
  if (!replica.port) return info(replica, 'starting');
  try {
    const health = await replicaCall(replica, '/health', 900);
    return info(replica, health.id === replica.id ? 'healthy' : 'unhealthy');
  } catch {
    return info(replica, 'unhealthy');
  }
}

const server = await serve(config, async (req, res) => {
  authenticate(req, token);
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/lease' && req.method === 'PUT') {
    requireThat(!shuttingDown, 'Agent is shutting down', 503);
    const { ttlMs, nodeId } = await readJson(req);
    requireThat(nodeId === id, 'Unexpected node ID', 409);
    leaseUntil = Date.now() + integer(ttlMs, 'ttlMs', 10_000, 120_000);
    const inventory = await Promise.all([...replicas.values()].map(probe));
    return json(res, 200, { id, capacity, replicas: inventory });
  }
  const route = /^\/replicas\/([a-f0-9-]{36})(\/app(?:\/work)?)?$/.exec(url.pathname);
  requireThat(route, 'Not found', 404);
  const [, replicaId, app] = route;
  const replica = replicas.get(replicaId);
  if (!app && req.method === 'PUT') {
    const created = await start(replicaId, await readJson(req));
    return json(res, 200, info(created, 'healthy'));
  }
  if (!app && req.method === 'DELETE') {
    if (replica) await stop(replica);
    return json(res, 200, { id: replicaId, removed: true });
  }
  if (app && req.method === 'GET') {
    requireThat(replica?.port && !replica.stopping && Date.now() < leaseUntil,
      'Replica is unavailable', 503);
    try {
      return json(res, 200, await replicaCall(replica, app + url.search, 5500));
    } catch (error) {
      if (error.status) throw error;
      throw new HttpError(503, 'Replica is unavailable');
    }
  }
  throw new HttpError(405, 'Method not allowed');
});

const watchdog = setInterval(() => {
  if (Date.now() >= leaseUntil) {
    for (const replica of replicas.values()) void stop(replica);
  }
}, 500);
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(watchdog);
  server.close();
  await Promise.all([...replicas.values()].map(stop));
  server.closeAllConnections();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
