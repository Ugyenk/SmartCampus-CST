// THE EVENT BUS — what "at least once" actually means.
//
// The registry fans each published event out to its subscribers. A subscriber
// that is restarting, or answering 5xx, must be tried again; otherwise an
// event published during a deployment is simply lost. The retry is also why a
// consumer can receive the same event twice, and why every consumer is
// idempotent.
//
// Real HTTP: a real registry, and a real subscriber that fails on purpose.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

// Short pauses, so the test does not wait the production minute.
process.env.BUS_RETRY_DELAYS_MS = '20,40,80';
const { build } = await import('../src/services/service-registry/index.js');

let registry, BUS;
const subscribers = [];
before(async () => {
  registry = build();
  BUS = (await registry.start({ port: 19771, register: false })).url;
});
after(async () => {
  for (const s of subscribers) s.close();
  await registry.stop();
});

/** A subscriber that answers with the given status codes in turn, then 202. */
async function subscriber(name, port, statuses, eventType) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(JSON.parse(body));
      res.statusCode = statuses[seen.length - 1] ?? 202;
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  subscribers.push(server);
  await fetch(`${BUS}/subscriptions`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ service: name, url: `http://127.0.0.1:${port}/events/inbox`, eventTypes: [eventType] }) });
  return seen;
}
const publish = (type, id) => fetch(`${BUS}/events`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ id, type, payload: { n: 1 }, publishedAt: new Date().toISOString() }) });
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

test('a subscriber that fails twice still gets the event — the bus retries', async () => {
  const seen = await subscriber('flaky', 19772, [503, 500], 'test.flaky');
  const res = await publish('test.flaky', 'evt-flaky-1');
  assert.equal(res.status, 202, 'the publisher is answered at once, not made to wait for the retries');
  await settle();
  assert.equal(seen.length, 3, 'two failures, then the delivery that succeeded');
  assert.ok(seen.every((e) => e.id === 'evt-flaky-1'), 'every attempt carries the same event id, so the consumer can spot the repeat');
});

test('a subscriber that is down when the event is published gets it once it is back', async () => {
  const port = 19773;
  await fetch(`${BUS}/subscriptions`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ service: 'late', url: `http://127.0.0.1:${port}/events/inbox`, eventTypes: ['test.late'] }) });
  await publish('test.late', 'evt-late-1');
  await settle(30); // the first attempt finds nobody listening
  const seen = [];
  const server = createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => { seen.push(JSON.parse(body)); res.statusCode = 202; res.end('{}'); });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  subscribers.push(server);
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, 'evt-late-1');
});

test('a 4xx is a refusal, not an outage — it is not retried', async () => {
  const seen = await subscriber('strict', 19774, [400], 'test.strict');
  await publish('test.strict', 'evt-strict-1');
  await settle();
  assert.equal(seen.length, 1);
});

test('the bus gives up after its last retry instead of trying forever', async () => {
  const seen = await subscriber('broken', 19775, [503, 503, 503, 503, 503, 503], 'test.broken');
  await publish('test.broken', 'evt-broken-1');
  await settle(500);
  assert.equal(seen.length, 4, 'one attempt plus three retries');
});
