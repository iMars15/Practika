import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';

const [destination, ...specs] = process.argv.slice(2);
if (!destination || !specs.length || specs.length > 64) {
  console.error('Usage: node deploy/make-configs.mjs NEW_DIR node-a=10.0.0.11 [node-b=10.0.0.12 ...]');
  process.exit(2);
}
const nodes = specs.map(spec => {
  const [id, ip, ...rest] = spec.split('=');
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id) || !isIP(ip) || rest.length || ['ca', 'controller'].includes(id)) {
    throw new Error('Expected a unique node ID and a private IP: ' + spec);
  }
  return { id, ip, url: 'https://' + (isIP(ip) === 6 ? '[' + ip + ']' : ip) + ':9100' };
});
if (new Set(nodes.map(n => n.id)).size !== nodes.length || new Set(nodes.map(n => n.ip)).size !== nodes.length) {
  throw new Error('Node IDs and IPs must be unique');
}

function openssl(...args) {
  const command = spawnSync('openssl', args, { stdio: 'inherit', windowsHide: true });
  if (command.error) throw command.error;
  if (command.status !== 0) throw new Error('OpenSSL command failed: ' + args[0]);
}

const token = () => randomBytes(32).toString('hex');
const dir = resolve(destination);
const json = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const ca = join(dir, 'ca');
const controller = join(dir, 'controller');
openssl('version');
process.umask(0o077);
mkdirSync(dir, { mode: 0o700 });
mkdirSync(ca);
mkdirSync(controller);
openssl('req', '-new', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '365',
  '-subj', '/CN=Bare Cluster Demo CA', '-addext', 'basicConstraints=critical,CA:TRUE',
  '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  '-keyout', join(ca, 'ca.key'), '-out', join(ca, 'ca.crt'));
copyFileSync(join(ca, 'ca.crt'), join(controller, 'ca.crt'));
const enrollment = [];
for (const node of nodes) {
  const folder = join(dir, node.id);
  mkdirSync(folder);
  writeFileSync(join(folder, 'tls.cnf'), [
    'basicConstraints=critical,CA:FALSE', 'extendedKeyUsage=serverAuth',
    'keyUsage=critical,digitalSignature,keyEncipherment', 'subjectAltName=IP:' + node.ip
  ].join('\n') + '\n');
  openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + node.id,
    '-keyout', join(folder, 'agent.key'), '-out', join(folder, 'agent.csr'));
  openssl('x509', '-req', '-in', join(folder, 'agent.csr'), '-CA', join(ca, 'ca.crt'),
    '-CAkey', join(ca, 'ca.key'), '-set_serial', '0x' + randomBytes(16).toString('hex'),
    '-days', '90', '-extfile', join(folder, 'tls.cnf'), '-out', join(folder, 'agent.crt'));
  rmSync(join(folder, 'agent.csr'));
  rmSync(join(folder, 'tls.cnf'));
  const credential = token();
  enrollment.push({ id: node.id, url: node.url, token: credential });
  json(join(folder, 'agent.json'), {
    id: node.id, bind: node.ip, port: 9100, capacity: 8, token: credential,
    tls: { certFile: '/etc/bare-cluster-agent/agent.crt', keyFile: '/etc/bare-cluster-agent/agent.key' }
  });
}
json(join(controller, 'controller.json'), {
  bind: '127.0.0.1', port: 8080, adminToken: token(),
  agentCaFile: '/etc/bare-cluster-controller/ca.crt',
  stateFile: '/var/lib/bare-cluster/controller-state.json',
  defaultReplicas: 2, minReplicas: 1, maxReplicas: 16,
  autoscale: { enabled: true, targetRpsPerReplica: 12, windowMs: 5000, downWindows: 3 },
  workload: { iterations: 16000 }, nodes: [enrollment[0]]
});
for (const entry of enrollment.slice(1)) json(join(controller, 'enroll-' + entry.id + '.json'), entry);
console.log('Created private deployment files in ' + dir);
