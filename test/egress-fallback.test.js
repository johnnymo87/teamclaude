import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EgressFallback, DEFAULT_FALLBACK_HOSTS, isConnectPhaseError, connectErrorCode,
  configureEgressFallback, getEgressFallback, resetEgressFallback,
} from '../src/egress-fallback.js';

const MIN = 60_000;
const PROXY = { host: '100.64.0.9', port: 8888, username: 'u', password: 'secret-pw' };

// A clock and a probe the test drives by hand; no real timers, no sockets.
function harness(opts = {}) {
  const h = { t: 1_000_000, probes: [], logs: [], timers: [], probeResult: true };
  h.fb = new EgressFallback({
    proxy: PROXY,
    now: () => h.t,
    probe: async () => { h.probes.push(h.t); return h.probeResult; },
    log: (line) => h.logs.push(line),
    setInterval: (fn, ms) => { const timer = { fn, ms, unref: () => { timer.unrefd = true; }, cleared: false }; h.timers.push(timer); return timer; },
    clearInterval: (timer) => { timer.cleared = true; },
    ...opts,
  });
  h.advance = (ms) => { h.t += ms; };
  return h;
}

const connectErr = (code = 'ETIMEDOUT') => Object.assign(new Error(`connect ${code} 160.79.104.10:443`), { code, syscall: 'connect' });

test.afterEach(() => resetEgressFallback());

// ── Classification ───────────────────────────────────────────

test('a connect-phase failure is recognised by code AND syscall', () => {
  for (const code of ['ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED']) {
    assert.equal(isConnectPhaseError(connectErr(code)), true, code);
  }
  assert.equal(connectErrorCode(connectErr('ENETUNREACH')), 'ENETUNREACH');
});

test('a read-phase ETIMEDOUT is NOT connect-phase (a byte may have reached upstream)', () => {
  const readTimeout = Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'read' });
  assert.equal(isConnectPhaseError(readTimeout), false);
  assert.equal(isConnectPhaseError(Object.assign(new Error('x'), { code: 'ECONNRESET', syscall: 'read' })), false);
  // A bare code with no syscall is not enough to prove nothing was sent.
  assert.equal(isConnectPhaseError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })), false);
  assert.equal(isConnectPhaseError(Object.assign(new Error('x'), { code: 'TEAMCLAUDE_HEADERS_TIMEOUT' })), false);
  assert.equal(isConnectPhaseError(new Error('boom')), false);
  assert.equal(isConnectPhaseError(null), false);
});

test('undici connect timeout, DNS EAI_AGAIN, and wrapped/aggregated errors are connect-phase', () => {
  assert.equal(isConnectPhaseError(Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' })), true);
  assert.equal(isConnectPhaseError(Object.assign(new Error('x'), { code: 'EAI_AGAIN', syscall: 'getaddrinfo' })), true);
  // global fetch: TypeError('fetch failed') with the real error on .cause
  assert.equal(isConnectPhaseError(Object.assign(new TypeError('fetch failed'), { cause: connectErr() })), true);
  // happy-eyeballs: an AggregateError with no code of its own and one child per address
  const agg = Object.assign(new AggregateError([connectErr('ENETUNREACH'), connectErr('ETIMEDOUT')], 'x'), { code: undefined });
  assert.equal(isConnectPhaseError(agg), true);
  assert.equal(isConnectPhaseError(Object.assign(new TypeError('fetch failed'), { cause: agg })), true);
  // Mixed: any read-phase child means bytes may have flowed on some path.
  const mixed = new AggregateError([connectErr(), Object.assign(new Error('x'), { code: 'ETIMEDOUT', syscall: 'read' })], 'x');
  assert.equal(isConnectPhaseError(mixed), false);
});

// ── State machine ────────────────────────────────────────────

test('starts DIRECT and routes nothing through the fallback', () => {
  const { fb } = harness();
  assert.equal(fb.state, 'DIRECT');
  assert.equal(fb.proxyFor('api.anthropic.com'), null);
  assert.deepEqual(DEFAULT_FALLBACK_HOSTS, ['api.anthropic.com', 'platform.claude.com']);
});

test('a connect failure flips to FALLBACK, records the episode and starts the probe timer', () => {
  const h = harness();
  assert.equal(h.fb.noteConnectFailure(connectErr('ETIMEDOUT')), true);
  assert.equal(h.fb.state, 'FALLBACK');
  assert.equal(h.fb.reason, 'ETIMEDOUT');
  assert.equal(h.fb.since, h.t);
  assert.equal(h.fb.stickyUntil, h.t + 15 * MIN);
  assert.equal(h.fb.cleanProbes, 0);
  assert.equal(h.fb.episodes, 1);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 30_000);
  assert.equal(h.timers[0].unrefd, true);
  assert.match(h.logs[0], /^\[TeamClaude\] Egress fallback ON via 100\.64\.0\.9:8888 \(ETIMEDOUT\)$/);
  assert.ok(!h.logs.join('\n').includes('secret-pw'), 'credentials never reach the log');
  assert.equal(h.fb.proxyFor('api.anthropic.com'), PROXY);
  assert.equal(h.fb.proxyFor('platform.claude.com'), PROXY);
  assert.equal(h.fb.proxyFor('example.com'), null, 'only listed hosts');
});

test('a second failure while in FALLBACK does not start a second episode or timer', () => {
  const h = harness();
  h.fb.noteConnectFailure(connectErr());
  assert.equal(h.fb.noteConnectFailure(connectErr()), false);
  assert.equal(h.fb.episodes, 1);
  assert.equal(h.timers.length, 1);
});

test('a non-connect error does not flip the state', () => {
  const h = harness();
  assert.equal(h.fb.noteConnectFailure(Object.assign(new Error('x'), { code: 'ETIMEDOUT', syscall: 'read' })), false);
  assert.equal(h.fb.state, 'DIRECT');
});

test('stays ON before 15 minutes even with many clean probes', async () => {
  const h = harness();
  h.fb.noteConnectFailure(connectErr());
  for (let i = 0; i < 20; i++) { h.advance(30_000); await h.fb.tick(); }   // 10 min, 20 clean probes
  assert.equal(h.fb.cleanProbes, 20);
  assert.equal(h.fb.state, 'FALLBACK');
});

test('stays ON after 15 minutes with fewer than 6 clean probes', async () => {
  const h = harness();
  h.fb.noteConnectFailure(connectErr());
  h.advance(16 * MIN);
  for (let i = 0; i < 5; i++) await h.fb.tick();
  assert.equal(h.fb.cleanProbes, 5);
  assert.equal(h.fb.state, 'FALLBACK');
});

test('a failed probe resets the clean count', async () => {
  const h = harness();
  h.fb.noteConnectFailure(connectErr());
  h.advance(16 * MIN);
  for (let i = 0; i < 5; i++) await h.fb.tick();
  h.probeResult = false;
  await h.fb.tick();
  assert.equal(h.fb.cleanProbes, 0);
  h.probeResult = true;
  for (let i = 0; i < 5; i++) await h.fb.tick();
  assert.equal(h.fb.state, 'FALLBACK', '5 clean after a failure is still not 6');
  await h.fb.tick();
  assert.equal(h.fb.state, 'DIRECT');
});

test('returns to DIRECT after the sticky window AND 6 clean probes; stops the timer', async () => {
  const h = harness();
  h.fb.noteConnectFailure(connectErr());
  h.advance(15 * MIN);
  for (let i = 0; i < 6; i++) await h.fb.tick();
  assert.equal(h.fb.state, 'DIRECT');
  assert.equal(h.timers[0].cleared, true);
  assert.match(h.logs.at(-1), /^\[TeamClaude\] Egress fallback OFF after 15m/);
  assert.equal(h.fb.proxyFor('api.anthropic.com'), null);
  assert.equal(h.fb.episodes, 1, 'the count is cumulative, not reset');
  // A later outage is a new episode with a fresh timer.
  h.fb.noteConnectFailure(connectErr('ENETUNREACH'));
  assert.equal(h.fb.episodes, 2);
  assert.equal(h.timers.length, 2);
});

test('probes are not re-entered while one is in flight', async () => {
  let release;
  const h = harness({ probe: () => new Promise((r) => { release = r; }) });
  h.fb.noteConnectFailure(connectErr());
  const first = h.fb.tick();
  const second = h.fb.tick();
  release(true);
  await Promise.all([first, second]);
  assert.equal(h.fb.cleanProbes, 1);
});

test('a probe that throws counts as a failed probe', async () => {
  const h = harness({ probe: async () => { throw new Error('boom'); } });
  h.fb.noteConnectFailure(connectErr());
  await h.fb.tick();
  assert.equal(h.fb.cleanProbes, 0);
});

// ── Proxy health ─────────────────────────────────────────────

test('a proxy connect failure marks it down for 60s, during which routing goes direct', () => {
  const h = harness();
  h.fb.noteConnectFailure(connectErr());
  h.fb.noteProxyConnectFailure();
  assert.equal(h.fb.proxyDownUntil, h.t + 60_000);
  assert.equal(h.fb.proxyFor('api.anthropic.com'), null);
  assert.equal(h.fb.state, 'FALLBACK', 'the episode is not ended by a proxy hiccup');
  h.advance(59_000);
  assert.equal(h.fb.proxyFor('api.anthropic.com'), null);
  h.advance(2_000);
  assert.equal(h.fb.proxyFor('api.anthropic.com'), PROXY);
});

// ── Status ───────────────────────────────────────────────────

test('status() exposes the state without credentials', () => {
  const h = harness();
  h.fb.noteConnectFailure(connectErr('ECONNREFUSED'));
  const s = h.fb.status();
  assert.deepEqual(Object.keys(s).sort(), ['cleanProbes', 'configured', 'episodes', 'hosts', 'proxy', 'proxyDownUntil', 'reason', 'since', 'state', 'stickyUntil'].sort());
  assert.equal(s.configured, true);
  assert.equal(s.state, 'FALLBACK');
  assert.equal(s.reason, 'ECONNREFUSED');
  assert.equal(s.proxy, 'http://u:***@100.64.0.9:8888');
  assert.ok(!JSON.stringify(s).includes('secret-pw'));
});

// ── Process-wide instance ────────────────────────────────────

test('unconfigured: the singleton is inert and reports configured:false', () => {
  const fb = getEgressFallback();
  assert.equal(fb.configured, false);
  assert.equal(fb.proxyFor('api.anthropic.com'), null);
  assert.equal(fb.noteConnectFailure(connectErr()), false);
  assert.equal(fb.status().configured, false);
  assert.equal(fb.status().state, 'DIRECT');
});

test('reconfiguring with the same value keeps an active episode; a different value replaces it', () => {
  const a = configureEgressFallback({ proxy: { ...PROXY } });
  a.noteConnectFailure(connectErr());
  a.stop?.();   // keep the test hermetic: no real interval left behind
  const since = a.since;
  const b = configureEgressFallback({ proxy: { ...PROXY }, hosts: [...DEFAULT_FALLBACK_HOSTS] });
  assert.equal(b, a, 'same config → same instance');
  assert.equal(b.state, 'FALLBACK');
  assert.equal(b.since, since);
  const c = configureEgressFallback({ proxy: { ...PROXY, port: 9999 } });
  assert.notEqual(c, a);
  assert.equal(c.state, 'DIRECT');
  const d = configureEgressFallback(null);
  assert.equal(d.configured, false);
  assert.equal(getEgressFallback(), d);
});
