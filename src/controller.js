import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  authenticate, call, HttpError, integer, json, readConfig, readJson, requireThat, secret, serve
} from './http.js';

const config = await readConfig();
const adminToken = secret(config.adminToken, 'adminToken');
requireThat(['127.0.0.1', '::1'].includes(config.bind) || config.tls,
  'Controller must bind to loopback or use TLS');
const min = integer(config.minReplicas ?? 1, 'minReplicas', 1, 256);
const max = integer(config.maxReplicas ?? 24, 'maxReplicas', min, 256);
const reconcileMs = integer(config.reconcileMs ?? 1000, 'reconcileMs', 250, 5000);
const windowMs = integer(config.autoscale?.windowMs ?? 5000, 'windowMs', 1000, 60_000);
const targetRps = integer(config.autoscale?.targetRpsPerReplica ?? 12, 'targetRpsPerReplica', 1, 10_000);
const downWindows = integer(config.autoscale?.downWindows ?? 3, 'downWindows', 1, 30);
const launch = { service: 'workload', iterations: integer(config.workload?.iterations ?? 16000, 'iterations', 1000, 50000) };
const statePath = resolve(config.stateFile ?? 'runtime/controller-state.json');
const ca = config.agentCaFile && await readFile(config.agentCaFile);
const leaseMs = 30_000;
const nodes = new Map();
const events = [];
let revision = 0;
let routes = [];
let cursor = 0;
let traffic = 0;
let rps = 0;
let lastSample = Date.now();
let lowWindows = 0;
let busy = false;

function nodeConfig(input) {
  requireThat(typeof input.id === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(input.id), 'Invalid node ID');
  let url;
  try {
    url = new URL(input.url);
  } catch {
    throw new HttpError(400, 'Invalid agent URL');
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  requireThat(url.protocol === 'https:' || (url.protocol === 'http:' && (local || config.allowPrivateAgentHttp === true)),
    'Agent URL requires HTTPS unless HTTP is explicitly enabled on the private network');
  requireThat(!url.username && !url.password && url.pathname === '/' && !url.search && !url.hash,
    'Agent URL must be an origin');
  return { id: input.id, url: url.origin, token: secret(input.token, 'node token') };
}

function addNode(input) {
  requireThat(!nodes.has(input.id), 'Duplicate node ID', 409);
  requireThat(![...nodes.values()].some(node => node.url === input.url), 'Duplicate agent URL', 409);
  const node = { ...input, state: 'pending', capacity: 0, replicas: new Map(), lastSeenAt: null, error: null };
  nodes.set(node.id, node);
  return node;
}

let saved = {
  manual: integer(config.defaultReplicas ?? 2, 'defaultReplicas', min, max),
  autoscale: config.autoscale?.enabled !== false,
  enrolled: []
};
try {
  const previous = JSON.parse(await readFile(statePath, 'utf8'));
  integer(previous.manual, 'stored replica count', min, max);
  requireThat(typeof previous.autoscale === 'boolean' && Array.isArray(previous.enrolled), 'Invalid controller state');
  saved = previous;
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
for (const input of [...(config.nodes ?? []), ...saved.enrolled]) addNode(nodeConfig(input));
requireThat(nodes.size <= 64, 'At most 64 agents are supported');
let desired = saved.manual;

async function persist(next) {
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  const temp = statePath + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(next) + '\n', { mode: 0o600, flush: true });
  await rename(temp, statePath);
  saved = next;
}

function record(type, node, replica, detail) {
  events.push({
    sequence: ++revision, at: new Date().toISOString(), type,
    ...(node && { nodeId: node.id }),
    ...(replica && { replica: { ...replica } }),
    ...(detail && { detail })
  });
  if (events.length > 200) events.shift();
}

function agent(node, path, options = {}) {
  return call(new URL(path, node.url), { token: node.token, ca, ...options });
}

async function observe(node) {
  try {
    const snapshot = await agent(node, '/lease', { method: 'PUT', body: { ttlMs: leaseMs, nodeId: node.id } });
    requireThat(snapshot.id === node.id && Array.isArray(snapshot.replicas), 'Unexpected inventory');
    integer(snapshot.capacity, 'agent capacity', 1, 64);
    if (node.state !== 'online') record('node-online', node);
    node.state = 'online';
    node.lastSeenAt = new Date().toISOString();
    node.capacity = snapshot.capacity;
    node.error = null;
    const next = new Map(snapshot.replicas.map(replica => [replica.id, replica]));
    for (const [id, replica] of node.replicas) {
      if (!next.has(id)) record('replica-lost', node, { ...replica, state: 'lost' });
    }
    for (const [id, replica] of next) {
      const previous = node.replicas.get(id);
      if (!previous) record('replica-discovered', node, replica);
      else if (previous.state !== replica.state) record('replica-' + replica.state, node, replica);
    }
    node.replicas = next;
  } catch (error) {
    if (node.state !== 'offline') record('node-offline', node);
    node.state = 'offline';
    node.error = error.message;
  }
}

function healthy(node) {
  return [...node.replicas.values()].filter(replica => replica.state === 'healthy');
}

function refreshRoutes() {
  routes = [...nodes.values()].filter(node => node.state === 'online').flatMap(node =>
    healthy(node).map(replica => ({ node, id: replica.id })));
}

function sampleTraffic() {
  const now = Date.now();
  if (now - lastSample < windowMs) return;
  rps = traffic * 1000 / (now - lastSample);
  traffic = 0;
  lastSample = now;
  if (!saved.autoscale) return;
  const requested = Math.min(max, Math.max(saved.manual, Math.ceil(rps / targetRps)));
  if (requested > desired) {
    desired = requested;
    lowWindows = 0;
    record('autoscale-up', null, null, String(desired));
  } else if (requested < desired) {
    lowWindows++;
    if (lowWindows >= downWindows) {
      desired = requested;
      lowWindows = 0;
      record('autoscale-down', null, null, String(desired));
    }
  } else lowWindows = 0;
}

async function create(node) {
  const id = randomUUID();
  try {
    const replica = await agent(node, '/replicas/' + id, { method: 'PUT', body: launch, timeout: 5000 });
    node.replicas.set(id, replica);
    record('replica-started', node, replica);
    return true;
  } catch (error) {
    record('start-failed', node, { id, state: 'start-unknown' }, error.message);
    return false;
  }
}

async function remove(node, replica, reason) {
  try {
    await agent(node, '/replicas/' + replica.id, { method: 'DELETE', timeout: 4000 });
    node.replicas.delete(replica.id);
    const state = reason === 'unhealthy' ? 'lost' : 'stopped';
    record('replica-' + state, node, { ...replica, state }, reason);
  } catch (error) {
    record('stop-failed', node, replica, error.message);
  }
}

function leastLoaded(available, count) {
  return available.filter(node => count.get(node) < node.capacity).sort((a, b) =>
    count.get(a) - count.get(b) || a.id.localeCompare(b.id))[0];
}

async function converge() {
  const online = [...nodes.values()].filter(node => node.state === 'online');
  const stale = online.flatMap(node => [...node.replicas.values()]
    .filter(replica => replica.state === 'unhealthy').map(replica => ({ node, replica })));
  await Promise.all(stale.slice(0, 8).map(({ node, replica }) => remove(node, replica, 'unhealthy')));

  const observed = online.reduce((sum, node) => sum + healthy(node).length, 0);
  const counts = new Map(online.map(node => [node, node.replicas.size]));
  const jobs = [];
  if (observed < desired) {
    for (let i = 0; i < Math.min(8, desired - observed); i++) {
      const node = leastLoaded(online, counts);
      if (!node) break;
      counts.set(node, counts.get(node) + 1);
      jobs.push(create(node));
    }
  } else if (observed > desired) {
    const pools = new Map(online.map(node => [node, healthy(node)]));
    for (let i = 0; i < Math.min(8, observed - desired); i++) {
      const node = [...online].sort((a, b) =>
        pools.get(b).length - pools.get(a).length || b.id.localeCompare(a.id))[0];
      jobs.push(remove(node, pools.get(node).pop(), 'scale-down'));
    }
  } else if (online.length > 1) {
    const target = leastLoaded(online, counts);
    const source = [...online].sort((a, b) => healthy(b).length - healthy(a).length)[0];
    if (target && healthy(source).length - counts.get(target) >= 2 && await create(target)) {
      refreshRoutes();
      await remove(source, healthy(source).at(-1), 'rebalance');
    }
  }
  await Promise.all(jobs);
}

let queue = Promise.resolve();
function serialized(action) {
  const result = queue.then(action);
  queue = result.catch(() => {});
  return result;
}

function reconcile() {
  if (busy) return;
  busy = true;
  void serialized(async () => {
    sampleTraffic();
    await Promise.all([...nodes.values()].map(observe));
    refreshRoutes();
    await converge();
    refreshRoutes();
  }).catch(console.error).finally(() => { busy = false; });
}

function status() {
  return {
    revision, desiredReplicas: desired, manualReplicas: saved.manual,
    healthyReplicas: routes.length,
    autoscale: { enabled: saved.autoscale, requestsPerSecond: Number(rps.toFixed(2)), targetRpsPerReplica: targetRps, windowMs },
    nodes: [...nodes.values()].map(node => ({
      id: node.id, state: node.state, capacity: node.capacity, lastSeenAt: node.lastSeenAt, error: node.error,
      replicas: [...node.replicas.values()].map(replica => ({
        ...replica, state: node.state === 'online' ? replica.state : 'unknown'
      }))
    })),
    events
  };
}

async function proxy(path, res) {
  if (path.pathname === '/app/work') {
    integer(Number(path.searchParams.get('units') ?? 1), 'units', 1, 8);
    traffic++;
  }
  const choices = routes;
  requireThat(choices.length, 'No healthy replicas', 503);
  const start = cursor++ % choices.length;
  for (let offset = 0; offset < Math.min(3, choices.length); offset++) {
    const { node, id } = choices[(start + offset) % choices.length];
    try {
      const reply = await agent(node, '/replicas/' + id + path.pathname + path.search, { timeout: 6000 });
      return json(res, 200, { ...reply, nodeId: node.id });
    } catch (error) {
      if (error.status === 400) throw error;
    }
  }
  throw new HttpError(503, 'No replica answered');
}

const server = await serve(config, async (req, res) => {
  const path = new URL(req.url, 'http://localhost');
  if (req.method === 'GET') {
    if (path.pathname === '/health') return json(res, 200, { ready: true });
    if (['/app', '/app/work'].includes(path.pathname)) return proxy(path, res);
  }
  authenticate(req, adminToken);
  if (req.method === 'GET' && path.pathname === '/status') return json(res, 200, status());
  if (req.method === 'PUT' && path.pathname === '/scale') {
    const { replicas, autoscale } = await readJson(req);
    integer(replicas, 'replicas', min, max);
    requireThat(autoscale === undefined || typeof autoscale === 'boolean', 'autoscale must be boolean');
    await serialized(async () => {
      await persist({ ...saved, manual: replicas, autoscale: autoscale ?? saved.autoscale });
      desired = replicas;
      traffic = 0;
      lastSample = Date.now();
      lowWindows = 0;
      record('manual-scale', null, null, String(replicas));
    });
    reconcile();
    return json(res, 202, { desiredReplicas: desired, autoscale: saved.autoscale });
  }
  if (req.method === 'PUT' && path.pathname === '/nodes') {
    const input = nodeConfig(await readJson(req));
    await serialized(async () => {
      const existing = nodes.get(input.id);
      if (existing) {
        requireThat(existing.url === input.url && existing.token === input.token, 'Node ID is already in use', 409);
        return;
      }
      requireThat(nodes.size < 64, 'At most 64 agents are supported', 409);
      requireThat(![...nodes.values()].some(node => node.url === input.url), 'Duplicate agent URL', 409);
      await persist({ ...saved, enrolled: [...saved.enrolled, input] });
      record('node-enrolled', addNode(input));
    });
    reconcile();
    return json(res, 202, { id: input.id });
  }
  throw new HttpError(404, 'Not found');
});

reconcile();
const timer = setInterval(reconcile, reconcileMs);
function shutdown() {
  clearInterval(timer);
  server.close();
  server.closeAllConnections();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
