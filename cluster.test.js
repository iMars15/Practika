import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { call } from '../src/http.js';

const token = () => randomBytes(32).toString('hex');

async function eventually(check, timeout = 20_000) {
  const end = Date.now() + timeout;
  let latest;
  do {
    latest = await check();
    if (latest) return latest;
    await sleep(100);
  } while (Date.now() < end);
  throw new Error('Cluster did not converge within ' + timeout + ' ms');
}

test('cluster converges after scaling, failures and enrollment', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bare-cluster-'));
  const cleanup = [];
  t.after(async () => {
    await Promise.all(cleanup.reverse().map(stop => stop()));
    await rm(dir, { recursive: true, force: true });
  });

  async function launch(role, name, config) {
    const file = join(dir, name + '.json');
    await writeFile(file, JSON.stringify({ bind: '127.0.0.1', port: 0, ...config }));
    const child = spawn(process.execPath, ['src/' + role + '.js', file], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const closed = once(child, 'close');
    const discardRejection = closed.catch(() => {});
    async function stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await discardRejection;
    }
    cleanup.push(stop);
    const lines = createInterface({ input: child.stdout });
    const listening = once(lines, 'line', { signal: AbortSignal.timeout(8000) });
    const [line] = await Promise.race([
      listening,
      closed.then(() => { throw new Error(name + ' stopped before listening: ' + stderr); })
    ]);
    const { port } = JSON.parse(line);
    return { url: 'http://127.0.0.1:' + port, port, stop };
  }

  async function node(id) {
    const credentials = { id, token: token() };
    const agent = await launch('agent', id, { ...credentials, capacity: 8 });
    return { entry: { ...credentials, url: agent.url }, stop: agent.stop };
  }

  const a = await node('a');
  const b = await node('b');
  const config = {
    adminToken: token(), stateFile: join(dir, 'state.json'), defaultReplicas: 2,
    reconcileMs: 300, maxReplicas: 6, nodes: [a.entry, b.entry],
    workload: { iterations: 1000 },
    autoscale: { enabled: false, windowMs: 1000, targetRpsPerReplica: 3, downWindows: 2 }
  };
  let controller = await launch('controller', 'controller', config);
  const api = (path, method, body, authenticated = true) => call(new URL(path, controller.url), {
    method, body, token: authenticated ? config.adminToken : undefined
  });
  const status = () => api('/status');
  const wait = condition => eventually(async () => {
    const current = await status();
    return condition(current) && current;
  });
  const count = (current, id) => current.nodes.find(node => node.id === id)?.replicas
    .filter(replica => replica.state === 'healthy').length;
  const scale = (replicas, autoscale = false) => api('/scale', 'PUT', { replicas, autoscale });

  await t.test('startup, authenticated status, and round-robin proxy', async () => {
    const current = await wait(s => s.healthyReplicas === 2);
    assert.deepEqual([count(current, 'a'), count(current, 'b')], [1, 1]);
    for (const replica of current.nodes.flatMap(node => node.replicas)) {
      assert.match(replica.id, /^[a-f0-9-]{36}$/);
      assert.ok(replica.uptimeSeconds >= 0);
    }
    await assert.rejects(api('/status', 'GET', undefined, false), { status: 401 });
    await assert.rejects(call(new URL('/lease', a.entry.url), { method: 'PUT', body: {} }), { status: 401 });
    const replies = new Set();
    for (let i = 0; i < 4; i++) replies.add((await api('/app', 'GET', undefined, false)).id);
    assert.equal(replies.size, 2);
  });

  await t.test('manual scaling up and down', async () => {
    await scale(6);
    const current = await wait(s => s.healthyReplicas === 6);
    assert.deepEqual([count(current, 'a'), count(current, 'b')], [3, 3]);
    await scale(2);
    await wait(s => s.healthyReplicas === 2 && s.events.some(e => e.detail === 'scale-down'));
  });

  await t.test('process loss is recorded and repaired', async () => {
    const current = await wait(s => count(s, 'a') === 1 && count(s, 'b') === 1);
    const doomed = current.nodes.find(node => node.id === 'a').replicas[0];
    process.kill(doomed.pid, 'SIGKILL');
    const fixed = await wait(s => s.healthyReplicas === 2 &&
      s.events.some(e => e.type === 'replica-lost' && e.replica.id === doomed.id));
    assert.ok(!fixed.nodes.flatMap(node => node.replicas).some(replica => replica.id === doomed.id));
  });

  await t.test('offline host triggers failover and the new host gets replicas', async () => {
    await a.stop();
    const moved = await wait(s => s.nodes[0].state === 'offline' && count(s, 'b') === 2);
    assert.ok(moved.events.some(e => e.type === 'node-offline' && e.nodeId === 'a'));
    const c = await node('c');
    await api('/nodes', 'PUT', c.entry);
    await wait(s => count(s, 'c') === 1 && count(s, 'b') === 1);
    await scale(4);
    await wait(s => count(s, 'c') === 2 && count(s, 'b') === 2);
  });

  await t.test('autoscaler adds replicas under load and reduces after cooldown', async () => {
    await scale(2, true);
    await wait(s => s.healthyReplicas === 2);
    let load = true;
    const pressure = (async () => {
      while (load) {
        const batch = await Promise.allSettled(Array.from({ length: 16 },
          () => api('/app/work?units=2', 'GET', undefined, false)));
        assert.ok(batch.some(result => result.status === 'fulfilled' && result.value.digest));
        await sleep(160);
      }
    })();
    try {
      await wait(s => s.healthyReplicas > 2 && s.events.some(e => e.type === 'autoscale-up'));
    } finally {
      load = false;
      await pressure;
    }
    await wait(s => s.healthyReplicas === 2 && s.events.some(e => e.type === 'autoscale-down'));
  });

  await t.test('controller restart restores settings and discovers surviving replicas', async () => {
    await scale(3, false);
    const previous = await wait(s => s.healthyReplicas === 3);
    const ids = snapshot => snapshot.nodes.filter(node => node.state === 'online')
      .flatMap(node => node.replicas.map(replica => replica.id)).sort();
    await controller.stop();
    controller = await launch('controller', 'controller', config);
    const recovered = await wait(s => s.healthyReplicas === 3);
    assert.deepEqual(ids(recovered), ids(previous));
    assert.equal(recovered.autoscale.enabled, false);
    assert.equal(recovered.manualReplicas, 3);
    assert.ok(recovered.events.some(e => e.type === 'replica-discovered'));
  });
});
