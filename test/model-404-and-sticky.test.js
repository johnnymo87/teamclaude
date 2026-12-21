import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager, distributionMode } from '../src/account-manager.js';
import { createProxyServer, isModelNotFound, parseModelNotFound, clientSessionId } from '../src/server.js';

function makeAccount(name, overrides = {}) {
  return {
    id: `id-${name}`,
    name,
    type: 'oauth',
    provider: 'anthropic',
    accessToken: `tok-${name}`,
    refreshToken: `ref-${name}`,
    expiresAt: Date.now() + 3600_000,
    ...overrides,
  };
}

test('isModelNotFound: matches Anthropic model 404 and rejects generic 404s', () => {
  assert.equal(
    isModelNotFound(Buffer.from(JSON.stringify({
      type: 'error',
      error: { type: 'not_found_error', message: 'model: claude-opus-5-6' },
    }))),
    true,
  );
  assert.equal(
    isModelNotFound(Buffer.from(JSON.stringify({
      type: 'error',
      error: { type: 'not_found_error', message: 'Not Found' },
    }))),
    false,
  );
  assert.equal(
    isModelNotFound(Buffer.from(JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'model: claude-opus-5-6' },
    }))),
    false,
  );
  assert.equal(isModelNotFound(Buffer.from('not json')), false);
});

test('clientSessionId: falls back to x-session-affinity and x-session-id', () => {
  assert.equal(clientSessionId({ 'x-session-affinity': 'ses_abc123' }), 'ses_abc123');
  assert.equal(clientSessionId({ 'x-session-id': '20261221_25' }), '20261221_25');
  assert.equal(
    clientSessionId({ 'x-session-affinity': 'ses_a', 'x-session-id': '20261221_25' }),
    'ses_a',
  );
  assert.equal(
    clientSessionId({ 'x-claude-code-session-id': 'cc-1', 'x-session-affinity': 'ses_a' }),
    'cc-1',
  );
  assert.equal(clientSessionId({ 'x-session-id': 'bad/slash' }), null);
});

test('AccountManager: markModelUnavailable scopes cooldown to (account, model) and expires lazily', () => {
  const am = new AccountManager([makeAccount('work'), makeAccount('max1')], 0.98);
  const until = am.markModelUnavailable(0, 'claude-opus-5-6', 60);
  assert.ok(until && until > Date.now());

  assert.equal(am.unavailableReason(am.accounts[0], 'claude-opus-5-6'), 'model-unavailable');
  assert.equal(am.unavailableReason(am.accounts[0], 'claude-opus-5-5'), null);
  assert.equal(am.unavailableReason(am.accounts[0]), null);
  assert.equal(am.getActiveAccount(null, 'claude-opus-5-6')?.name, 'max1');
  assert.equal(am.getActiveAccount(null, 'claude-opus-5-5')?.name, 'work');

  const status = am.getStatus();
  assert.deepEqual(status.accounts[0].unavailableModels, ['claude-opus-5-6']);
  assert.deepEqual(status.accounts[1].unavailableModels, []);

  // Lazy expiry re-admits the account for the model.
  assert.equal(am.isModelUnavailable(0, 'claude-opus-5-6', until + 1), false);
  assert.equal(am.unavailableReason(am.accounts[0], 'claude-opus-5-6'), null);
});

test('distributeSessions sticky: pins existing sessions while new sessions follow normal _select', () => {
  assert.equal(distributionMode('sticky'), 'sticky');
  const am = new AccountManager(
    [makeAccount('a'), makeAccount('b')],
    0.98,
    { distributeSessions: 'sticky', routingStrategy: 'balanced', weeklyBalanceMargin: 0.10 },
  );
  am.accounts[0].quota.unified7d = 0.20;
  am.accounts[1].quota.unified7d = 0.20;

  // Turn 1 of sess-1 lands on account 0 (currentIndex) and pins there.
  const first = am.getActiveAccount(null, 'claude-opus-5-6', null, 'sess-1');
  assert.equal(first?.index, 0);
  am.recordSession('sess-1', 0, 'claude-opus-5-6');

  // Account 0's weekly usage rises above account 1 by > weeklyBalanceMargin (0.10).
  // A NEW session moves to account 1 via balanced routing, while sess-1 stays on account 0.
  am.accounts[0].quota.unified7d = 0.60;
  am.accounts[1].quota.unified7d = 0.20;

  const newSess = am.getActiveAccount(null, 'claude-opus-5-6', null, 'sess-2');
  assert.equal(newSess?.index, 1, 'new session follows balanced routing');

  const turn2 = am.getActiveAccount(null, 'claude-opus-5-6', null, 'sess-1');
  assert.equal(turn2?.index, 0, 'existing session stays pinned to its producing account');

  // If account 0 becomes unavailable for the model, sess-1 fails over to account 1.
  am.markModelUnavailable(0, 'claude-opus-5-6', 60);
  const turn3 = am.getActiveAccount(null, 'claude-opus-5-6', null, 'sess-1');
  assert.equal(turn3?.index, 1);
});

async function withServer(handler) {
  const srv = http.createServer(handler);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => srv.close(resolve)),
  };
}

test('server: model 404 fails over, remembers per account, replays 404 when all lack model, and respects pins', async () => {
  const calls = [];
  const upstream = await withServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const auth = req.headers.authorization;
    calls.push({ auth, model: body.model });

    if (body.model === 'claude-nonexistent') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'not_found_error', message: 'model: claude-nonexistent' },
      }));
      return;
    }
    if (body.model === 'trigger-generic-404') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'not_found_error', message: 'Not Found' },
      }));
      return;
    }
    // Work account lacks claude-opus-5-6; max1 has it.
    if (auth === 'Bearer tok-work' && body.model === 'claude-opus-5-6') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'not_found_error', message: 'model: claude-opus-5-6' },
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_ok', model: body.model, servedBy: auth }));
  });

  const am = new AccountManager(
    [makeAccount('work'), makeAccount('max1'), makeAccount('codex1', { provider: 'codex' })],
    0.98,
    { distributeSessions: 'sticky' },
  );
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'test-key' },
    upstream: upstream.url,
    holdSeconds: 5,
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const addr = proxy.address();
  const proxyUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  try {
    // 1. First opus-5-6 request hits work -> 404 -> fails over to max1 -> 200.
    const r1 = await fetch(`${proxyUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': 'test-key',
        'content-type': 'application/json',
        'x-session-id': 'goose_sess_1',
      },
      body: JSON.stringify({ model: 'claude-opus-5-6', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-teamclaude-account-id'), 'id-max1');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].auth, 'Bearer tok-work');
    assert.equal(calls[1].auth, 'Bearer tok-max1');
    // Cursor must NOT have moved off `work` for other models (#286).
    assert.equal(am.currentIndex, 0);

    // 1b. Another model (claude-opus-5-5) still lands on `work` without moving.
    calls.length = 0;
    const rOther = await fetch(`${proxyUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': 'test-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'other' }] }),
    });
    assert.equal(rOther.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].auth, 'Bearer tok-work');

    // 2. Second opus-5-6 request skips work completely (remembered!).
    calls.length = 0;
    const r2 = await fetch(`${proxyUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': 'test-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5-6', messages: [{ role: 'user', content: 'hi2' }] }),
    });
    assert.equal(r2.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].auth, 'Bearer tok-max1');

    // 3. Explicit /tc-acct/id-work pin does NOT fail over; returns 404 directly.
    calls.length = 0;
    const rPin = await fetch(`${proxyUrl}/tc-acct/id-work/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': 'test-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5-6', messages: [{ role: 'user', content: 'pin' }] }),
    });
    assert.equal(rPin.status, 404);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].auth, 'Bearer tok-work');

    // 4. Generic non-model 404 does NOT fail over and does NOT bench the account.
    calls.length = 0;
    const rGen = await fetch(`${proxyUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': 'test-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'trigger-generic-404', messages: [{ role: 'user', content: 'g' }] }),
    });
    assert.equal(rGen.status, 404);
    assert.equal(calls.length, 1);
    assert.equal(am.isModelUnavailable(0, 'trigger-generic-404'), false);
    assert.equal(am.isModelUnavailable(1, 'trigger-generic-404'), false);

    // 5. Model missing on ALL Anthropic accounts (with a Codex account in the
    //    fleet and holdSeconds > 0) replays upstream 404 immediately on BOTH
    //    the first request AND a repeat request during cooldown (never 429).
    calls.length = 0;
    const rAll = await fetch(`${proxyUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': 'test-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-nonexistent', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(rAll.status, 404);
    const bodyAll = await rAll.json();
    assert.equal(bodyAll.error?.type, 'not_found_error');
    assert.equal(calls.length, 2);

    calls.length = 0;
    const rAllRepeat = await fetch(`${proxyUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': 'test-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-nonexistent', messages: [{ role: 'user', content: 'x2' }] }),
    });
    assert.equal(rAllRepeat.status, 404);
    const bodyAllRepeat = await rAllRepeat.json();
    assert.equal(bodyAllRepeat.error?.type, 'not_found_error');
    assert.equal(calls.length, 0, 'repeat during cooldown fails fast with 404 without hitting upstream or holding');

    // 5b. parseModelNotFound extracts the named model (so advisor 404s bench the advisor, not executor).
    assert.equal(
      parseModelNotFound(Buffer.from(JSON.stringify({
        type: 'error',
        error: { type: 'not_found_error', message: 'model: claude-advisor-9' },
      }))),
      'claude-advisor-9',
    );

    // 6. /teamclaude/route-target still returns predictable id in sticky mode.
    const rRt = await fetch(`${proxyUrl}/teamclaude/route-target?model=claude-opus-5-6`);
    assert.equal(rRt.status, 200);
    const rtJson = await rRt.json();
    assert.equal(rtJson.id, 'id-max1');
  } finally {
    await new Promise(resolve => proxy.close(resolve));
    await upstream.close();
  }
});
