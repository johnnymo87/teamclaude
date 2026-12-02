import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, forwardRequest } from '../src/server.js';
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';
import { getEgressFallback, configureEgressFallback, resetEgressFallback } from '../src/egress-fallback.js';

// The whole path: a direct connect failure inside forwardRequest, the state
// flip, and the single retry of the same request through a fake CONNECT proxy.
// "Direct" is a closed loopback port (ECONNREFUSED, syscall connect); the fake
// proxy ignores the CONNECT target and dials the real origin, standing in for
// a path that works where the direct one does not.

test.beforeEach(() => { setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})); resetEgressFallback(); });
test.afterEach(() => { resetUpstreamProxy(); resetEgressFallback(); });

const listen = (server) => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const closedPort = async () => {
  const s = net.createServer();
  const port = await listen(s);
  await new Promise(r => s.close(r));
  return port;
};
const accounts = (names) => names.map(n => ({ name: n, type: 'apikey', apiKey: `k-${n}` }));

function fakeOrigin(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.headers['x-api-key'] || 'none');
    handler(req, res);
  });
  return { server, hits };
}
const ok = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); };

function fakeConnectProxy(originPort, { refuse = false } = {}) {
  const targets = [];
  const server = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  server.on('connect', (req, client, head) => {
    targets.push(req.url);
    if (refuse) { client.write('HTTP/1.1 403 Forbidden\r\n\r\n'); client.end(); return; }
    const upstream = net.connect(originPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      client.pipe(upstream); upstream.pipe(client);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  return { server, targets };
}

async function post(port) {
  const logs = [];
  const realLog = console.log, realErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5', messages: [] }),
    });
    return { status: res.status, body: await res.text(), logs };
  } catch {
    return { status: 'closed', logs };
  } finally {
    console.log = realLog; console.error = realErr;
  }
}

function fallbackTo(proxyPort, hosts = ['127.0.0.1']) {
  const fb = configureEgressFallback({ proxy: { host: '127.0.0.1', port: proxyPort, username: null, password: null }, hosts });
  fb.stop();   // no background probes in a test
  return fb;
}

// `direct: 'closed'` points the account upstream at a closed port (connect
// fails); `direct: 'origin'` points it at the real origin (connect succeeds).
async function fixture({ originHandler = ok, refuse = false, configure = true, hosts = ['127.0.0.1'], direct = 'closed', active = false, proxyPortOverride = null } = {}) {
  const { server: origin, hits } = fakeOrigin(originHandler);
  const originPort = await listen(origin);
  const { server: fakeProxy, targets } = fakeConnectProxy(originPort, { refuse });
  const fbPort = await listen(fakeProxy);
  const fb = configure ? fallbackTo(proxyPortOverride ?? fbPort, hosts) : null;
  // `active`: begin inside an episode, as if an earlier request had already
  // seen the direct route fail.
  if (active) fb.noteConnectFailure(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'connect' }));
  fb?.stop();
  const am = new AccountManager(accounts(['a', 'b']), 0.98);
  const upstreamPort = direct === 'closed' ? await closedPort() : originPort;
  const server = createProxyServer(am, { proxy: {}, upstream: `http://127.0.0.1:${upstreamPort}` });
  const port = await listen(server);
  const close = () => { server.close(); origin.close(); fakeProxy.close(); };
  return { port, fb, hits, targets, am, close };
}

test('a direct connect failure is retried once via the fallback and the client gets the 200', async () => {
  const f = await fixture();
  try {
    const got = await post(f.port);
    assert.equal(got.status, 200, got.logs.join('\n'));
    assert.equal(got.body, '{"ok":true}');
    assert.equal(f.targets.length, 1, 'the retry went through the fallback proxy');
    assert.equal(f.fb.state, 'FALLBACK');
    assert.equal(f.fb.reason, 'ECONNREFUSED');
    assert.deepEqual(f.hits, ['k-a'], 'the SAME account served the retry');
    assert.ok(got.logs.some(l => /Connect failed direct \(ECONNREFUSED\) — retrying "a" via egress fallback/.test(l)), got.logs.join('\n'));
    // Sticky: the next request goes via the fallback from the start.
    assert.equal((await post(f.port)).status, 200);
    assert.equal(f.targets.length, 2);
    assert.deepEqual(f.hits, ['k-a', 'k-a']);
  } finally { f.close(); }
});

test('a read-phase failure is not retried via the fallback', async () => {
  // The connect succeeds; the origin then resets the socket after the request
  // was written. Bytes may have reached upstream, so replaying would risk a
  // double-billed prompt.
  const f = await fixture({ originHandler: (req) => req.socket.destroy(), direct: 'origin' });
  try {
    const got = await post(f.port);
    assert.equal(got.status, 'closed', 'transient failure: connection closed for the client to retry');
    assert.equal(f.targets.length, 0, 'the fallback proxy was never asked');
    assert.equal(f.fb.state, 'DIRECT');
  } finally { f.close(); }
});

test('without fallbackProxy a direct connect failure behaves as before (closed, no state)', async () => {
  const f = await fixture({ configure: false });
  try {
    const got = await post(f.port);
    assert.equal(got.status, 'closed');
    assert.equal(f.targets.length, 0);
    assert.equal(getEgressFallback().state, 'DIRECT');
    assert.equal(getEgressFallback().configured, false);
    assert.ok(!got.logs.some(l => /egress fallback/i.test(l)));
  } finally { f.close(); }
});

test('a host outside fallbackProxyHosts is not retried', async () => {
  const f = await fixture({ hosts: ['api.anthropic.com'] });
  try {
    const got = await post(f.port);
    assert.equal(got.status, 'closed');
    assert.equal(f.targets.length, 0);
    assert.equal(f.fb.state, 'DIRECT');
  } finally { f.close(); }
});

test('the retry happens once: a fallback that fails too ends the request', async () => {
  const f = await fixture({ refuse: true });
  try {
    const got = await post(f.port);
    assert.notEqual(got.status, 200);
    assert.equal(f.targets.length, 1, 'one CONNECT, not a loop');
    assert.equal(f.fb.state, 'FALLBACK');
    assert.ok(f.fb.proxyDownUntil > Date.now(), 'the refused CONNECT marked the proxy down');
    // While the proxy is down the next request goes direct (and fails direct) without touching it.
    const again = await post(f.port);
    assert.notEqual(again.status, 200);
    assert.equal(f.targets.length, 1);
  } finally { f.close(); }
});

test('the status endpoint reports the fallback state without credentials', async () => {
  const f = await fixture();
  try {
    await post(f.port);
    const res = await fetch(`http://127.0.0.1:${f.port}/teamclaude/status`);
    const status = await res.json();
    assert.equal(status.egressFallback.configured, true);
    assert.equal(status.egressFallback.state, 'FALLBACK');
    assert.equal(status.egressFallback.reason, 'ECONNREFUSED');
    assert.equal(status.egressFallback.episodes, 1);
    assert.match(status.egressFallback.proxy, /^http:\/\/127\.0\.0\.1:\d+$/);
  } finally { f.close(); }
});

// ── Review follow-ups ────────────────────────────────────────

test('the retry is pinned to the SAME account even when selection would now choose another', async () => {
  const f = await fixture();
  // Simulate selection drifting between the failure and the retry (a detour, a
  // better-scored sibling): every call after the first prefers the other account.
  const pick = f.am.getActiveAccount.bind(f.am);
  let calls = 0;
  f.am.getActiveAccount = (...args) => {
    calls += 1;
    const first = pick(...args);
    return calls === 1 ? first : f.am.accounts.find(a => a.index !== first.index);
  };
  try {
    const got = await post(f.port);
    assert.equal(got.status, 200, got.logs.join('\n'));
    assert.deepEqual(f.hits, ['k-a'], 'the retry served from the account that failed to connect, not its sibling');
    assert.equal(calls, 1, 'the retry did not walk selection (it would move the fleet cursor)');
  } finally { f.close(); }
});

// forwardRequest called directly, so the retry's own preconditions can be held
// false while the failure is still the direct route's.
async function directCall({ f, retryCount = 0, ctxExtra = {} }) {
  const server = http.createServer(async (req, res) => {
    const ctx = { account: null, status: null, tried: new Set(), reauthed: new Set(), model: 'claude-opus-5', pinnedIndex: null, delivered: false, abandoned: false, signal: new AbortController().signal, ...ctxExtra };
    const realLog = console.log, realErr = console.error;
    console.log = () => {}; console.error = () => {};
    try {
      await forwardRequest(req, res, Buffer.from('{"model":"claude-opus-5","messages":[]}'), f.am, `http://127.0.0.1:${f.upstreamPort}`, retryCount, {}, 'r1', ctx, null, null);
    } finally { console.log = realLog; console.error = realErr; }
    if (!res.writableEnded) res.end();
  });
  const port = await listen(server);
  try {
    await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', body: '{}' }).catch(() => {});
  } finally { server.close(); }
}

test('a direct connect failure flips the state even when the retry is not allowed (already retried)', async () => {
  const f = await fixture();
  f.upstreamPort = await closedPort();
  try {
    await directCall({ f, ctxExtra: { egressFallbackRetried: true } });
    assert.equal(f.fb.state, 'FALLBACK', 'the next request must not have to rediscover the outage');
    assert.equal(f.targets.length, 0, 'but this request was not retried');
  } finally { f.close(); }
});

test('a direct connect failure flips the state even when retries are exhausted', async () => {
  const f = await fixture();
  f.upstreamPort = await closedPort();
  try {
    await directCall({ f, retryCount: f.am.accounts.length });
    assert.equal(f.fb.state, 'FALLBACK');
    assert.equal(f.targets.length, 0);
  } finally { f.close(); }
});

test('a fallback proxy that refuses the tunnel falls back to DIRECT once, on the same account', async () => {
  const f = await fixture({ refuse: true, direct: 'origin', active: true });
  const pick = f.am.getActiveAccount.bind(f.am);
  let calls = 0;
  f.am.getActiveAccount = (...args) => { calls += 1; const first = pick(...args); return calls === 1 ? first : f.am.accounts.find(a => a.index !== first.index); };
  try {
    const got = await post(f.port);
    assert.equal(got.status, 200, got.logs.join('\n'));
    assert.equal(f.targets.length, 1, 'the fallback proxy was tried first and refused');
    assert.deepEqual(f.hits, ['k-a'], 'direct retry on the same account');
    assert.ok(f.fb.proxyDownUntil > Date.now());
    assert.ok(got.logs.some(l => /Fallback proxy unavailable.*retrying "a" direct/.test(l)), got.logs.join('\n'));
  } finally { f.close(); }
});

test('an unreachable fallback proxy falls back to DIRECT too', async () => {
  const dead = net.createServer();
  const deadPort = await listen(dead);
  await new Promise(r => dead.close(r));
  const f = await fixture({ direct: 'origin', active: true, proxyPortOverride: deadPort });
  try {
    const got = await post(f.port);
    assert.equal(got.status, 200, got.logs.join('\n'));
    assert.equal(f.targets.length, 0);
    assert.deepEqual(f.hits, ['k-a']);
  } finally { f.close(); }
});

test('the direct escape is one retry: proxy refusing AND direct dead ends the request', async () => {
  const f = await fixture({ refuse: true, active: true });   // direct = closed port
  try {
    const got = await post(f.port);
    assert.notEqual(got.status, 200);
    assert.equal(f.targets.length, 1, 'one CONNECT, not a loop');
  } finally { f.close(); }
});

test('a failure AFTER the tunnel is up is not a proxy failure and is not retried direct', async () => {
  // The tunnel works; the origin resets the connection. Nothing says the
  // fallback proxy is at fault, and bytes were sent.
  const f = await fixture({ originHandler: (req) => req.socket.destroy(), direct: 'origin', active: true });
  try {
    const got = await post(f.port);
    assert.equal(got.status, 'closed');
    assert.equal(f.targets.length, 1);
    assert.equal(f.fb.proxyDownUntil, null);
  } finally { f.close(); }
});
