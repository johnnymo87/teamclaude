import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy, proxyForHost, resolveFallbackProxy,
} from '../src/upstream-proxy.js';
import { getEgressFallback, configureEgressFallback, resetEgressFallback, DEFAULT_FALLBACK_HOSTS } from '../src/egress-fallback.js';
import { upstreamFetch, proxyFetch } from '../src/upstream-fetch.js';
import { loadConfig } from '../src/config.js';

// Hermetic: no ambient HTTPS_PROXY / NO_PROXY, and a clean fallback singleton.
test.beforeEach(() => { setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})); resetEgressFallback(); });
test.afterEach(() => { resetUpstreamProxy(); resetEgressFallback(); });

const FB = { host: '100.64.0.9', port: 8888, username: null, password: null };
const connectErr = () => Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'connect' });

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// ── proxyForHost ─────────────────────────────────────────────

test('proxyForHost: off by default, fallback not consulted', () => {
  assert.equal(proxyForHost('api.anthropic.com'), null);
});

test('proxyForHost: returns the fallback only while FALLBACK, and only for listed hosts', () => {
  const fb = configureEgressFallback({ proxy: FB });
  assert.equal(proxyForHost('api.anthropic.com'), null, 'DIRECT');
  fb.noteConnectFailure(connectErr());
  fb.stop();
  assert.equal(proxyForHost('api.anthropic.com'), FB);
  assert.equal(proxyForHost('platform.claude.com'), FB);
  assert.equal(proxyForHost('example.com'), null);
});

test('proxyForHost: an explicit upstream proxy wins and the fallback is inert', () => {
  const fb = configureEgressFallback({ proxy: FB });
  fb.noteConnectFailure(connectErr());
  fb.stop();
  setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: 'corp:3128' }, {}));
  assert.equal(proxyForHost('api.anthropic.com').host, 'corp');
  // Even for a host NO_PROXY bypasses: the operator chose the egress, not us.
  setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: 'corp:3128', noProxy: 'anthropic.com' }, {}));
  assert.equal(proxyForHost('api.anthropic.com'), null);
});

test('proxyForHost: a proxy marked down is skipped', () => {
  const fb = configureEgressFallback({ proxy: FB });
  fb.noteConnectFailure(connectErr());
  fb.stop();
  fb.noteProxyConnectFailure();
  assert.equal(proxyForHost('api.anthropic.com'), null);
});

// ── Config parsing ───────────────────────────────────────────

test('resolveFallbackProxy: absent is off; hosts default; value parsed like upstreamProxy', () => {
  assert.deepEqual(resolveFallbackProxy({}), { proxy: null, hosts: DEFAULT_FALLBACK_HOSTS });
  const r = resolveFallbackProxy({ fallbackProxy: 'http://100.123.122.47:8888' });
  assert.equal(r.proxy.host, '100.123.122.47');
  assert.equal(r.proxy.port, 8888);
  assert.deepEqual(r.hosts, DEFAULT_FALLBACK_HOSTS);
  assert.deepEqual(resolveFallbackProxy({ fallbackProxy: 'p:1', fallbackProxyHosts: ['Example.com'] }).hosts, ['example.com']);
  // A malformed hosts list falls back to the default rather than disabling coverage.
  assert.deepEqual(resolveFallbackProxy({ fallbackProxy: 'p:1', fallbackProxyHosts: 'api.anthropic.com' }).hosts, DEFAULT_FALLBACK_HOSTS);
});

test('resolveFallbackProxy: a bad value reports an error and is off, never throws', () => {
  for (const bad of ['socks5://h:1', 'https://h:1', 'http://h:99999']) {
    const r = resolveFallbackProxy({ fallbackProxy: bad });
    assert.equal(r.proxy, null, bad);
    assert.match(r.error, /./);
  }
  assert.equal(resolveFallbackProxy({ fallbackProxy: false }).proxy, null);
  assert.equal(resolveFallbackProxy({ fallbackProxy: 42 }).proxy, null);
});

async function withConfig(raw, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'tc-fallback-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify(raw));
  const prev = process.env.TEAMCLAUDE_CONFIG;
  process.env.TEAMCLAUDE_CONFIG = path;
  try { await fn(); } finally {
    if (prev === undefined) delete process.env.TEAMCLAUDE_CONFIG; else process.env.TEAMCLAUDE_CONFIG = prev;
  }
}

test('loadConfig applies fallbackProxy; reloading the same value keeps an active episode', async () => {
  await withConfig({ accounts: [], upstreamProxy: false, fallbackProxy: 'http://100.64.0.9:8888' }, async () => {
    await loadConfig();
    const fb = getEgressFallback();
    assert.equal(fb.configured, true);
    fb.noteConnectFailure(connectErr());
    fb.stop();
    const since = fb.since;
    await loadConfig();      // every token persist, /teamclaude/reload
    assert.equal(getEgressFallback(), fb);
    assert.equal(fb.state, 'FALLBACK');
    assert.equal(fb.since, since);
  });
});

test('loadConfig with a bad fallbackProxy logs once, does not exit, and treats it as off', async () => {
  const realExit = process.exit;
  const realErr = console.error;
  const lines = [];
  let exited = false;
  process.exit = () => { exited = true; throw new Error('exit called'); };
  console.error = (...a) => lines.push(a.join(' '));
  try {
    await withConfig({ accounts: [], upstreamProxy: false, fallbackProxy: 'socks5://h:1080' }, async () => {
      const config = await loadConfig();
      await loadConfig();
      assert.ok(config, 'the config still loads');
    });
  } finally {
    process.exit = realExit;
    console.error = realErr;
  }
  assert.equal(exited, false);
  assert.equal(getEgressFallback().configured, false);
  assert.equal(lines.filter(l => /fallbackProxy/.test(l)).length, 1, `one error, not one per load: ${lines.join(' | ')}`);
});

test('removing fallbackProxy from the config turns the feature off', async () => {
  await withConfig({ accounts: [], upstreamProxy: false, fallbackProxy: 'http://100.64.0.9:8888' }, async () => {
    await loadConfig();
    assert.equal(getEgressFallback().configured, true);
  });
  await withConfig({ accounts: [], upstreamProxy: false }, async () => {
    await loadConfig();
    assert.equal(getEgressFallback().configured, false);
  });
});

// ── The tunnel to the fallback proxy ─────────────────────────

// A refused CONNECT, or a proxy that is not there, is a proxy-health event, not
// an upstream failure.
test('a refused CONNECT to the fallback proxy marks it down (and routing goes direct)', async () => {
  const proxy = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  proxy.on('connect', (_req, sock) => { sock.write('HTTP/1.1 403 Forbidden\r\n\r\n'); sock.end(); });
  const proxyPort = await listen(proxy);
  const fb = configureEgressFallback({ proxy: { host: '127.0.0.1', port: proxyPort, username: null, password: null }, hosts: ['198.51.100.7'] });
  fb.noteConnectFailure(connectErr());
  fb.stop();
  try {
    const err = await upstreamFetch('http://198.51.100.7:443/x', { method: 'GET', headersTimeoutMs: 8000 }).then(() => null, e => e);
    assert.match(err.message, /refused CONNECT: HTTP\/1\.1 403/);
    assert.equal(err.fallbackProxyUnavailable, true, 'recognisable without matching the message');
    assert.ok(fb.proxyDownUntil > Date.now(), 'marked down');
    assert.equal(proxyForHost('198.51.100.7'), null);
  } finally {
    proxy.close();
  }
});

test('an unreachable fallback proxy marks it down', async () => {
  const closed = net.createServer();
  const port = await listen(closed);
  await new Promise(r => closed.close(r));
  const fb = configureEgressFallback({ proxy: { host: '127.0.0.1', port, username: null, password: null }, hosts: ['198.51.100.7'] });
  fb.noteConnectFailure(connectErr());
  fb.stop();
  await assert.rejects(upstreamFetch('http://198.51.100.7:443/x', { method: 'GET', headersTimeoutMs: 8000 }),
    { code: 'ECONNREFUSED', fallbackProxyUnavailable: true });   // the original code survives the marking
  assert.ok(fb.proxyDownUntil > Date.now());
});

test('an explicit upstreamProxy that refuses CONNECT does not touch the fallback health', async () => {
  const proxy = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  proxy.on('connect', (_req, sock) => { sock.write('HTTP/1.1 403 Forbidden\r\n\r\n'); sock.end(); });
  const proxyPort = await listen(proxy);
  const fb = configureEgressFallback({ proxy: FB, hosts: ['198.51.100.7'] });
  fb.noteConnectFailure(connectErr());
  fb.stop();
  setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: `127.0.0.1:${proxyPort}` }, {}));
  try {
    const err = await upstreamFetch('http://198.51.100.7:443/x', { method: 'GET', headersTimeoutMs: 8000 }).then(() => null, e => e);
    assert.match(err.message, /upstream proxy refused CONNECT/);
    assert.equal(err.fallbackProxyUnavailable, undefined, 'only the fallback proxy is marked');
    assert.equal(fb.proxyDownUntil, null);
  } finally {
    proxy.close();
  }
});

// ── Control-plane calls (OAuth refresh/profile/usage) ────────

test('a connect failure on a direct proxyFetch flips the state; the next call is tunneled', async () => {
  const origin = http.createServer((_req, res) => { res.writeHead(200); res.end('refreshed'); });
  const originPort = await listen(origin);
  const targets = [];
  const fakeProxy = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  fakeProxy.on('connect', (req, client) => {
    targets.push(req.url);
    const up = net.connect(originPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n');
      client.pipe(up); up.pipe(client);
    });
    up.on('error', () => client.destroy());
    client.on('error', () => up.destroy());
  });
  const fbPort = await listen(fakeProxy);
  const dead = net.createServer();
  const deadPort = await listen(dead);
  await new Promise(r => dead.close(r));
  const fb = configureEgressFallback({ proxy: { host: '127.0.0.1', port: fbPort, username: null, password: null }, hosts: ['127.0.0.1'] });
  try {
    await assert.rejects(proxyFetch(`http://127.0.0.1:${deadPort}/oauth/token`, { method: 'POST', body: '{}' }));
    assert.equal(fb.state, 'FALLBACK');
    fb.stop();
    const res = await proxyFetch(`http://127.0.0.1:${deadPort}/oauth/token`, { method: 'POST', body: '{}', headersTimeoutMs: 8000 });
    assert.equal(await res.text(), 'refreshed');
    assert.equal(targets.length, 1);
  } finally {
    fakeProxy.close();
    origin.close();
  }
});

test('a non-connect failure on a direct proxyFetch leaves the state alone', async () => {
  const origin = http.createServer((req) => req.socket.destroy());
  const port = await listen(origin);
  const fb = configureEgressFallback({ proxy: FB, hosts: ['127.0.0.1'] });
  try {
    await assert.rejects(proxyFetch(`http://127.0.0.1:${port}/x`, { method: 'POST', body: '{}' }));
    assert.equal(fb.state, 'DIRECT');
  } finally { origin.close(); }
});

// ── resolveFallbackProxy: self-proxy guard, no secrets in logs ──

test('resolveFallbackProxy: a fallback pointing at our own listener is off with an error', () => {
  const cfg = { proxy: { port: 3456 }, fallbackProxy: 'http://127.0.0.1:3456' };
  const r = resolveFallbackProxy(cfg, {});
  assert.equal(r.proxy, null);
  assert.match(r.error, /own listener|this server/);
  // The same host on another port is a different listener.
  assert.equal(resolveFallbackProxy({ ...cfg, fallbackProxy: '127.0.0.1:8888' }, {}).proxy.port, 8888);
});

test('resolveFallbackProxy: an error never echoes the configured value (it may carry a password)', () => {
  for (const bad of ['socks5://bob:hunter2@h:1080', 'https://bob:hunter2@h:1', 'http://bob:hunter2@h:99999', 'http://bob:hunter2@:80']) {
    const r = resolveFallbackProxy({ fallbackProxy: bad }, {});
    assert.equal(r.proxy, null, bad);
    assert.ok(r.error, bad);
    assert.ok(!r.error.includes('hunter2'), `${bad} -> ${r.error}`);
    assert.ok(!r.error.includes('bob'), `${bad} -> ${r.error}`);
  }
  const self = resolveFallbackProxy({ proxy: { port: 3456 }, fallbackProxy: 'http://bob:hunter2@127.0.0.1:3456' }, {});
  assert.ok(!JSON.stringify(self).includes('hunter2'));
});

test('loadConfig never logs the raw bad fallbackProxy value', async () => {
  const realErr = console.error;
  const lines = [];
  console.error = (...a) => lines.push(a.join(' '));
  try {
    await withConfig({ accounts: [], upstreamProxy: false, fallbackProxy: 'socks5://bob:hunter2@h:1080' }, async () => { await loadConfig(); });
  } finally { console.error = realErr; }
  assert.ok(lines.some(l => /fallbackProxy/.test(l)));
  assert.ok(!lines.join('\n').includes('hunter2'));
});
