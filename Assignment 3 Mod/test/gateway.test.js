// THE API GATEWAY — the edge every browser request passes through. Tier 1.
//
// Until this file the gateway had no test of its own: "auth-and-gateway"
// tested the auth service and the token functions, never the edge. These run
// a real registry, a real gateway and real services, and go through discovery
// exactly as the platform does.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const REGISTRY_PORT = 19461;
process.env.REGISTRY_URL = `http://127.0.0.1:${REGISTRY_PORT}`;

const { build: buildRegistry } = await import('../src/services/service-registry/index.js');
const { build: buildGateway } = await import('../src/services/api-gateway/index.js');
const { build: buildEnrolment } = await import('../src/services/enrolment/index.js');
const { build: buildFaults } = await import('../src/services/fault-reporting/index.js');
const { build: buildMedia } = await import('../src/services/media/index.js');
const { issueToken } = await import('../src/shared/token.js');
const { syntheticRegistration } = await import('../src/synthetic.js');

const running = [];
let GW;

before(async () => {
  const registry = buildRegistry();
  await registry.start({ port: REGISTRY_PORT, register: false });
  running.push(registry);
  for (const [build, port] of [[buildEnrolment, 19490], [buildFaults, 19483], [buildMedia, 19487]]) {
    const svc = build();
    await svc.start({ port }); // registers with the registry, like the real platform
    running.push(svc);
  }
  const gw = buildGateway();
  ({ url: GW } = await gw.start({ port: 19480, register: false }));
  running.push(gw);
});
after(async () => { for (const s of running.reverse()) await s.stop(); });

const student = issueToken({ sub: 'USR-gw-student', roles: ['student'], name: 'GW Student' });

async function call(method, path, { body, token, raw } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${GW}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (raw) return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') };
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

test('a protected route with no token is refused at the edge', async () => {
  const res = await call('GET', '/api/faults');
  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'UNAUTHORISED');
});

test('a forged token is refused at the edge', async () => {
  const forged = student.slice(0, -4) + 'AAAA';
  assert.equal((await call('GET', '/api/faults', { token: forged })).status, 401);
});

test('the caller identity is forwarded, so a service never parses a token', async () => {
  const made = await call('POST', '/api/faults', {
    token: student, body: { category: 'electrical', block: 'HA', description: 'Socket sparks when used' },
  });
  assert.equal(made.status, 201);
  assert.equal(made.body.reportedBy, 'USR-gw-student');
});

test('"My reports" returns only the caller\'s own faults', async () => {
  const other = issueToken({ sub: 'USR-gw-other', roles: ['student'] });
  await call('POST', '/api/faults', { token: other, body: { category: 'plumbing', block: 'HC', description: 'Tap will not close' } });
  const mine = await call('GET', '/api/faults?mine=true', { token: student });
  assert.ok(mine.body.length >= 1);
  assert.ok(mine.body.every((f) => f.reportedBy === 'USR-gw-student'), 'no one else\'s reports');
});

test('electives can be browsed and registered for without a token', async () => {
  assert.equal((await call('GET', '/api/offerings')).status, 200);
  assert.equal((await call('GET', '/api/offerings/ELEC-IT-A/seats')).status, 200);
  const reg = await call('POST', '/api/offerings/ELEC-IT-A/registrations', { body: { registration: syntheticRegistration(7) } });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.studentId, 'guest:student7@example.edu');
});

test('a public route still credits a signed-in caller', async () => {
  const reg = await call('POST', '/api/offerings/ELEC-SE-A/registrations', {
    token: student, body: { registration: syntheticRegistration(8) },
  });
  assert.equal(reg.body.studentId, 'USR-gw-student', 'it belongs to the account, so it shows under My registrations');
});

test('public route rules are exact: the same path with another method still needs a token', async () => {
  assert.equal((await call('POST', '/api/offerings', { body: {} })).status, 401);
  assert.equal((await call('PATCH', '/api/offerings/ELEC-IT-A', { body: { capacity: 1 } })).status, 401);
});

test('without a token only PRIVATE documents may be uploaded', async () => {
  const data = Buffer.from('%PDF-1.4 synthetic').toString('base64');
  assert.equal((await call('POST', '/api/media', { body: { filename: 'a.pdf', data } })).status, 401);
  assert.equal((await call('POST', '/api/media', { body: { filename: 'a.pdf', data, sensitive: true } })).status, 201);
});

test('binary content passes through the gateway byte for byte', async () => {
  // Every byte value, including ones that are invalid UTF-8 — the gateway used
  // to decode responses as text, which corrupted PDFs and photos.
  const original = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const up = await call('POST', '/api/media', {
    token: student, body: { filename: 'all-bytes.bin', contentType: 'application/octet-stream', data: original.toString('base64') },
  });
  const down = await call('GET', `/api/media/${up.body.id}/content`, { token: student, raw: true });
  assert.equal(down.status, 200);
  assert.ok(Buffer.compare(down.bytes, original) === 0, 'bytes must be identical');
});

test('an unknown route is 404 and an unregistered service is 503', async () => {
  assert.equal((await call('GET', '/api/nonsense', { token: student })).status, 404);
  const down = await call('GET', '/api/mess/menus', { token: student }); // mess is not running here
  assert.equal(down.status, 503);
  assert.equal(down.body.error, 'SERVICE_UNAVAILABLE');
});

test('a caller who exceeds the rate limit gets 429, not an outage', async () => {
  const noisy = issueToken({ sub: 'USR-gw-noisy', roles: ['student'] });
  const results = [];
  for (let i = 0; i < 305; i++) results.push((await call('GET', '/api/offerings', { token: noisy })).status);
  assert.equal(results.filter((s) => s === 200).length, 300, 'the first 300 in the window succeed');
  assert.ok(results.slice(300).every((s) => s === 429));
  assert.equal((await call('GET', '/api/offerings', { token: student })).status, 200, 'other callers are unaffected');
});
