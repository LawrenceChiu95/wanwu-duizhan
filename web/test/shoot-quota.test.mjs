// 评委版's /quota, as the 拍一件 panel reads it (Elara 797eae6f, 03225f3c): only the backend (or whatever stands in
// front of it) saying no is 暂时不能拍; a slow answer, a 5xx or the network is not knowing, and a slow answer still
// counts when it comes.
import test from 'node:test';
import assert from 'node:assert/strict';

const kept = new Map();
globalThis.localStorage = {getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: k => kept.delete(k)};
const {shootApi} = await import('../src/shoot-api.js');
const {readQuota, shootOpen} = await import('../src/shoot.js');

const QUOTA = {remaining: 10, recognition: {remaining: 10}, global: {remaining: 41, recognition: {remaining: 91}}, budget: {available: true}};
const reply = (status, body, type = 'application/json') => new Response(typeof body === 'string' ? body : JSON.stringify(body), {status, headers: {'content-type': type}});
// One fresh judge page whose /quota is answered by quota(); /session always gives a token.
async function judgeWith(quota) {
  kept.clear();
  globalThis.fetch = async url => String(url).endsWith('/session') ? reply(200, {token: 'tok-A'}) : quota();
  return shootApi(new URLSearchParams(), true);
}
const wait = ms => new Promise(ok => setTimeout(ok, ms));

test('an answer in time is the count', async () => {
  const q = await readQuota(await judgeWith(() => reply(200, QUOTA)), true, 200);
  assert.equal(q.remaining, 10);
  assert.equal(shootOpen(q), true);
});

test('the backend saying no is 暂时不能拍 (down) or used up (out)', async () => {
  const cases = [
    [() => reply(503, {error: {code: 'budget'}}), {down: true}],
    [() => reply(403, 'Forbidden', 'text/plain'), {down: true}],
    [() => reply(404, 'Not Found', 'text/plain'), {down: true}],
    [() => reply(429, {error: {code: 'quota', kind: 'generation', scope: 'global'}}), {out: 'generation-global'}],
    [() => reply(401, {error: {code: 'session'}}), {lost: true}]
  ];
  for (const [answer, want] of cases) {
    const q = await readQuota(await judgeWith(answer), true, 200);
    assert.deepEqual(q, want);
    assert.equal(shootOpen(q), false);
  }
});

test('a 5xx or the network is not knowing, not 暂时不能拍', async () => {
  for (const answer of [() => reply(503, '<html>Service Unavailable</html>', 'text/html'), () => reply(502, 'Bad Gateway', 'text/plain'),
    () => reply(504, 'Gateway Timeout', 'text/plain'), () => { throw new TypeError('Failed to fetch'); }]) {
    const q = await readQuota(await judgeWith(answer), true, 200);
    assert.deepEqual(q, {unknown: true, failed: true});
    assert.equal(shootOpen(q), false);
  }
});

test('a slow answer is not knowing yet, and still comes', async () => {
  const q = await readQuota(await judgeWith(async () => { await wait(150); return reply(200, QUOTA); }), true, 30);
  assert.equal(q.unknown, true);
  assert.equal(q.late, true);
  assert.equal(q.down, undefined);
  assert.equal((await q.pending).remaining, 10);
});

test('the normal build reads as it did', async () => {
  kept.clear();
  globalThis.fetch = async () => reply(503, '<html>Service Unavailable</html>', 'text/html');
  const api = await shootApi(new URLSearchParams('shoot=real'), false);
  assert.equal(await readQuota(api), null);
  globalThis.fetch = async () => reply(429, {error: {code: 'quota', kind: 'generation', scope: 'browser'}});
  assert.deepEqual(await readQuota(api), {out: 'generation-browser'});
});

// A /quota that never answers, as a hung tunnel: only the page cancelling it ends it (Sol 18a2b2be, Elara b6027b04).
const hung = (seen) => async (url, init = {}) => {
  if (String(url).endsWith('/session')) return reply(200, {token: 'tok-A'});
  seen.push(init.signal);
  return new Promise((_, no) => init.signal?.addEventListener('abort', () => no(new DOMException('aborted', 'AbortError')), {once: true}));
};

test('a hung ask is cancelled after giveUp and reads as failed', async () => {
  kept.clear();
  const seen = [];
  globalThis.fetch = hung(seen);
  const api = await shootApi(new URLSearchParams(), true);
  const q = await readQuota(api, true, 20, {giveUp: 80});
  assert.equal(q.late, true);
  assert.deepEqual(await q.pending, {unknown: true, failed: true});
  assert.equal(seen.length, 1);
  assert.equal(seen[0].aborted, true);
});

test('the page cancelling an ask stops it at once, the late one too', async () => {
  kept.clear();
  const seen = [];
  globalThis.fetch = hung(seen);
  const api = await shootApi(new URLSearchParams(), true);
  const ctl = new AbortController();
  const asked = readQuota(api, true, 60000, {giveUp: 60000, signal: ctl.signal});
  await wait(10);
  ctl.abort();
  assert.deepEqual(await asked, {unknown: true, failed: true});
  assert.equal(seen[0].aborted, true);
  const late = await readQuota(api, true, 10, {giveUp: 60000});
  late.cancel();
  assert.deepEqual(await late.pending, {unknown: true, failed: true});
  assert.equal(seen[1].aborted, true);
});

test('cancelled while still getting the token, nothing is sent', async () => {
  kept.clear();
  let asks = 0;
  globalThis.fetch = async (url, init = {}) => String(url).endsWith('/session') ? new Promise(() => {}) : (asks++, reply(200, QUOTA));
  const api = await shootApi(new URLSearchParams(), true);
  const ctl = new AbortController();
  const asked = readQuota(api, true, 60000, {giveUp: 60000, signal: ctl.signal});
  await wait(10);
  ctl.abort();
  assert.deepEqual(await asked, {unknown: true, failed: true});
  assert.equal(asks, 0);
});

test('a hung first session is cancelled, and the next ask gets one and goes on', async () => {
  kept.clear();
  const sessions = [];
  let net = 'hung';
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/session')) {
      sessions.push(init.signal);
      if (net === 'hung') return new Promise((_, no) => init.signal?.addEventListener('abort', () => no(new DOMException('aborted', 'AbortError')), {once: true}));
      return reply(200, {token: 'tok-B'});
    }
    assert.equal(init.headers['X-Shoot-Session'], 'tok-B');
    return reply(200, String(url).endsWith('/jobs') ? {job: {id: 'j1'}} : QUOTA);
  };
  const api = await shootApi(new URLSearchParams(), true, {sessionWait: 50});
  // Two at once share the one hung session; its own timeout ends both, not just the ask that gave up.
  const [first, send] = await Promise.allSettled([readQuota(api, true, 60000, {giveUp: 60000}), api.create(new Blob(['x']), 'k1')]);
  assert.deepEqual(first.value, {unknown: true, failed: true});
  assert.equal(send.reason.code, 'offline');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].aborted, true);
  net = 'up';
  assert.equal((await readQuota(api, true, 60000, {giveUp: 60000})).remaining, 10);
  assert.equal((await api.create(new Blob(['x']), 'k1')).id, 'j1');
  assert.equal(sessions.length, 2);
  assert.equal(kept.get('wanwu-shoot-session'), 'tok-B');
});
