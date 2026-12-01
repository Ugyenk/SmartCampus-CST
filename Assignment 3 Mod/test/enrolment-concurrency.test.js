// ACCEPTANCE TEST — the seat limit under concurrent load.
//
// Fire 200 simultaneous claims at one 40-seat offering and assert that exactly
// 40 succeed, every other request gets a clean 409, and nothing fails with an
// unhandled error.
//
// This is the test the enrolment design exists to pass. Remove the atomic()
// wrapper in enrolment/index.js and it fails intermittently — which is the
// point: the bug is invisible to code review and only concurrency finds it.
//
//   npm test        (or)   node --test test/enrolment-concurrency.test.js

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../src/services/enrolment/index.js';
import { syntheticRegistration } from '../src/synthetic.js';

const REG = syntheticRegistration(1);

const OFFERING = 'ELEC-IT-A';
const CAPACITY = 40;
const REQUESTS = 200;
const PORT = 19090; // not the real port, so the test can run beside the stack

let svc;
let BASE;

before(async () => {
  svc = build();
  const { url } = await svc.start({ port: PORT, register: false });
  BASE = url;
});

after(async () => {
  await svc.stop();
});

async function call(method, path, { body, user } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (user) headers['x-user-id'] = user;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

test(`${REQUESTS} concurrent claims against ${CAPACITY} seats`, async () => {
  const before_ = await call('GET', `/offerings/${OFFERING}/seats`);
  assert.equal(before_.body.capacity, CAPACITY, 'offering should start at its configured capacity');
  assert.equal(before_.body.taken, 0, 'offering should start empty');

  // Every request is in flight before any of them completes.
  const results = await Promise.all(
    Array.from({ length: REQUESTS }, (_, i) =>
      call('POST', '/enrolments', {
        body: { offeringId: OFFERING, registration: syntheticRegistration(i) },
        user: `student-${String(i).padStart(3, '0')}`,
      })
    )
  );

  const created = results.filter((r) => r.status === 201);
  const full = results.filter((r) => r.status === 409 && r.body?.error === 'OFFERING_FULL');
  const other = results.filter(
    (r) => r.status !== 201 && !(r.status === 409 && r.body?.error === 'OFFERING_FULL')
  );

  assert.equal(created.length, CAPACITY, `exactly ${CAPACITY} requests must succeed, got ${created.length}`);
  assert.equal(full.length, REQUESTS - CAPACITY, 'every other request must get a clean OFFERING_FULL');
  assert.equal(other.length, 0, 'no request may fail with an unhandled error');

  // The stored count must agree with the number of seats actually issued.
  const after_ = await call('GET', `/offerings/${OFFERING}/seats`);
  assert.equal(after_.body.taken, CAPACITY, 'seatsTaken must equal the seats issued');
  assert.equal(after_.body.remaining, 0);

  // No student may hold two seats in the same offering.
  const ids = created.map((r) => r.body.studentId);
  assert.equal(new Set(ids).size, CAPACITY, 'each successful claim must belong to a distinct student');

  // Everyone who missed out is waitlisted rather than merely refused.
  assert.equal(after_.body.waitlisted, REQUESTS - CAPACITY, 'rejected students should be waitlisted');

  console.log(`    ${created.length} confirmed · ${full.length} rejected (409) · ${other.length} errors`);
});

test('withdrawing a seat promotes the first waitlisted student', async () => {
  const offering = 'ELEC-SE-A';
  for (let i = 0; i < CAPACITY; i++) {
    await call('POST', '/enrolments', { body: { offeringId: offering, registration: syntheticRegistration(i) }, user: `s-${i}` });
  }
  const late = await call('POST', '/enrolments', { body: { offeringId: offering, registration: syntheticRegistration(500) }, user: 'late-arrival' });
  assert.equal(late.status, 409, 'the 41st student must be refused');

  const mine = await call('GET', `/enrolments?studentId=s-0`);
  const intruder = await call('DELETE', `/enrolments/${mine.body[0].id}`, { user: 'someone-else' });
  assert.equal(intruder.status, 403, "nobody may withdraw another student's seat");
  const withdraw = await call('DELETE', `/enrolments/${mine.body[0].id}`, { user: 's-0' });
  assert.equal(withdraw.body.promoted, 'late-arrival', 'the waitlisted student takes the freed seat');

  const seats = await call('GET', `/offerings/${offering}/seats`);
  assert.equal(seats.body.taken, CAPACITY, 'the offering must still be exactly full');
});

test('a student cannot claim two seats in the same offering', async () => {
  const first = await call('POST', '/enrolments', { body: { offeringId: 'ELEC-CIV-A', registration: REG }, user: 'double-dipper' });
  const second = await call('POST', '/enrolments', { body: { offeringId: 'ELEC-CIV-A', registration: REG }, user: 'double-dipper' });
  assert.equal(first.status, 201);
  assert.equal(second.status, 409);
  assert.equal(second.body.error, 'ALREADY_ENROLLED');
});

test('an unknown offering returns 404, not a crash', async () => {
  const res = await call('POST', '/enrolments', { body: { offeringId: 'NOPE-999', registration: REG }, user: 'someone' });
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'NOT_FOUND');
});
