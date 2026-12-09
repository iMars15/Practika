import http from 'node:http';
import https from 'node:https';
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function requireThat(condition, message, status = 400) {
  if (!condition) throw new HttpError(status, message);
}

export function integer(value, name, min, max) {
  requireThat(Number.isSafeInteger(value) && value >= min && value <= max,
    name + ' must be an integer from ' + min + ' to ' + max);
  return value;
}

export function secret(value, name) {
  requireThat(typeof value === 'string' && /^[a-zA-Z0-9._~-]{32,128}$/.test(value),
    name + ' must have 32–128 token characters');
  return value;
}

export function authenticate(req, token) {
  const given = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from('Bearer ' + token);
  requireThat(given.length === expected.length && timingSafeEqual(given, expected),
    'Unauthorized', 401);
}

export function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(body);
}

export async function readJson(req) {
  const maxBytes = 8192;
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    requireThat(size <= maxBytes, 'Request exceeds 8 KiB', 413);
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value),
    'Expected a JSON object');
  return value;
}

export async function readConfig() {
  requireThat(process.argv[2], 'Usage: node <service>.js <config.json>');
  const path = resolve(process.argv[2]);
  const config = JSON.parse(await readFile(path, 'utf8'));
  const directory = dirname(path);
  if (config.tls) {
    config.tls.certFile = resolve(directory, config.tls.certFile);
    config.tls.keyFile = resolve(directory, config.tls.keyFile);
  }
  if (config.agentCaFile) config.agentCaFile = resolve(directory, config.agentCaFile);
  return config;
}

export async function serve(config, handler) {
  const listener = (req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch(error => {
      if (!error.status) console.error(error);
      if (!res.headersSent) json(res, error.status || 500, error.status ? { error: error.message } : { error: 'Internal error' });
      else res.destroy();
    });
  };
  const server = config.tls
    ? https.createServer({
      cert: await readFile(config.tls.certFile),
      key: await readFile(config.tls.keyFile)
    }, listener)
    : http.createServer(listener);
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  integer(config.port, 'port', 0, 65535);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.bind, resolve);
  });
  console.log(JSON.stringify({ event: 'listening', ...server.address() }));
  return server;
}

export function call(url, { method = 'GET', token, body, ca, timeout = 2500 } = {}) {
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = {};
    if (token) headers.authorization = 'Bearer ' + token;
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    const req = transport.request(url, {
      method, headers, ca, signal: AbortSignal.timeout(timeout)
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 1024 * 1024) response.destroy(new Error('Response exceeds 1 MiB'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (response.statusCode < 200 || response.statusCode >= 300) {
            reject(new HttpError(response.statusCode, value.error || 'Upstream returned an error'));
          } else resolve(value);
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}
