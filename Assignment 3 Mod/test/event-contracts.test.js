// CONSUMER-DRIVEN CONTRACT TESTS
//
// The failure these exist to prevent: Fault Reporting renames a field in
// fault.reported, every one of its own tests still passes, and Work Orders
// silently stops creating orders in production. Nothing throws. The faults
// are being recorded and nobody is being sent to fix them.
//
// The idea of a consumer-driven contract is that the CONSUMER states what it
// needs from a message, and the PRODUCER is tested against that statement.
// The contracts below are written from the consumer's side, which is why one
// file holds both halves: the expectation, and the real published event
// checked against it.
//
// In the Docker profile these same contracts are published to a Pact broker.
// Expressed here in plain node:test so they run with no broker installed.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { syntheticRegistration } from '../src/synthetic.js';

// The registry address is read from the environment when shared/config.js is
// first imported, so it has to be set before any service module loads. That
// is why the builders below are imported dynamically rather than at the top.
const REGISTRY_PORT = 19761;
process.env.REGISTRY_URL = `http://127.0.0.1:${REGISTRY_PORT}`;

const { build: buildRegistry } = await import('../src/services/service-registry/index.js');
const { build: buildFaults } = await import('../src/services/fault-reporting/index.js');
const { build: buildEnrolment } = await import('../src/services/enrolment/index.js');
const { build: buildAttendance } = await import('../src/services/attendance/index.js');
const { build: buildWorkOrders } = await import('../src/services/work-orders/index.js');
const { build: buildAuth } = await import('../src/services/auth/index.js');
const { build: buildEvents } = await import('../src/services/events/index.js');

// ---------------------------------------------------------------------
// THE CONTRACTS — what each consumer requires of each event.
// ---------------------------------------------------------------------
const CONTRACTS = {
  'fault.reported': {
    consumers: ['work-orders', 'analytics'],
    required: {
      faultId: 'string',
      category: 'string',
      block: 'string',
      description: 'string',
      // Work Orders turns this into an SLA deadline. If it is ever absent or
      // a value outside this set, every order silently gets the LOW SLA.
      priority: ['HIGH', 'MEDIUM', 'LOW'],
    },
  },
  'enrolment.confirmed': {
    consumers: ['notification', 'analytics'],
    required: { enrolmentId: 'string', offeringId: 'string', studentId: 'string', moduleCode: 'string' },
  },
  'user.registered': {
    consumers: ['student-profile'],
    // student-profile keys the new record on studentId and shows the name;
    // without studentId a student who signs up can never be marked present.
    required: { userId: 'string', username: 'string', name: 'string', studentId: 'string' },
  },
  'enrolment.reviewed': {
    consumers: ['notification'],
    // Notification writes to "email" (or the account) and words the message
    // from "decision"; a rejection with no reason tells the student nothing.
    required: { enrolmentId: 'string', offeringId: 'string', studentId: 'string', email: 'string', decision: ['APPROVED', 'REJECTED'] },
  },
  'attendance.below_threshold': {
    consumers: ['notification', 'analytics', 'attendance-alert (function)'],
    required: {
      studentId: 'string', moduleCode: 'string',
      percentage: 'number', threshold: 'number',
    },
  },
  'workorder.resolved': {
    consumers: ['fault-reporting', 'analytics'],
    // Analytics computes mean time to repair from this. A string here instead
    // of a number turns the whole statistic into concatenated text.
    required: { workOrderId: 'string', faultId: 'string', resolutionHours: 'number', withinSla: 'boolean' },
  },
  'workorder.created': {
    consumers: ['fault-reporting', 'analytics'],
    // Fault Reporting links the student's report to its work order by these two.
    required: { workOrderId: 'string', faultId: 'string', priority: ['HIGH', 'MEDIUM', 'LOW'] },
  },
  'workorder.status.changed': {
    consumers: ['fault-reporting'],
    // The student's "My reports" view is driven entirely by this. A status
    // outside the set is silently ignored and the student sees no progress.
    required: { workOrderId: 'string', faultId: 'string', status: ['ASSIGNED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED', 'CANCELLED'] },
  },
  'fault.status.changed': {
    consumers: ['notification'],
    // reportedBy is who gets told; without it the message goes nowhere.
    required: { faultId: 'string', reportedBy: 'string',
      status: ['REPORTED', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED', 'CANCELLED'] },
  },
  'campus-event.reviewed': {
    consumers: ['notification'],
    // reviewId makes the organiser's message one-per-review under redelivery.
    required: { eventId: 'string', reviewId: 'string', title: 'string', decision: ['APPROVED', 'REJECTED', 'REMOVED'] },
  },
  'attendance.medical.reviewed': {
    consumers: ['notification', 'analytics'],
    // Analytics lowers the student's line to 80% only on APPROVED; threshold
    // is what the student is told.
    required: { reportId: 'string', studentId: 'string', decision: ['APPROVED', 'REJECTED'], threshold: 'number' },
  },
};

/** Checks one published event against the contract its consumers rely on. */
function assertSatisfies(eventType, payload) {
  const contract = CONTRACTS[eventType];
  assert.ok(contract, `no contract is recorded for ${eventType}`);

  for (const [field, expected] of Object.entries(contract.required)) {
    const value = payload[field];
    assert.ok(
      value !== undefined && value !== null,
      `${eventType} must carry "${field}" — required by ${contract.consumers.join(', ')}`
    );
    if (Array.isArray(expected)) {
      assert.ok(expected.includes(value),
        `${eventType}.${field} must be one of ${expected.join('|')}, got "${value}"`);
    } else {
      assert.equal(typeof value, expected,
        `${eventType}.${field} must be a ${expected}, got ${typeof value}`);
    }
  }
}

// ---------------------------------------------------------------------
// A real bus, so the contracts are checked against what is genuinely
// published rather than against a mock of it.
// ---------------------------------------------------------------------
let registry, services = [];
let published = [];
const REGISTRY = `http://127.0.0.1:${REGISTRY_PORT}`;

before(async () => {
  registry = buildRegistry();
  await registry.start({ port: REGISTRY_PORT, register: false });
});

/** Everything the bus has seen, read from the registry's own journal. */
async function refresh() {
  published = await (await fetch(`${REGISTRY}/events`)).json();
  return published;
}

after(async () => {
  for (const s of services) await s.stop();
  await registry.stop();
});

async function startService(build, port) {
  const svc = build();
  const { url } = await svc.start({ port, register: false });
  services.push(svc);
  return url;
}

async function post(base, path, body, user) {
  // Contract tests exercise the publishers as the platform itself would.
  const headers = { 'content-type': 'application/json', 'x-user-id': user ?? 'system:contract-test', 'x-user-roles': 'system' };
  const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const lastOfType = (type) => [...published].reverse().find((e) => e.type === type);

/** Waits for the publish to land, then reloads the journal. */
async function settle(ms = 150) {
  await new Promise((r) => setTimeout(r, ms));
  await refresh();
}

// ---------------------------------------------------------------------

test('fault.reported satisfies the contract Work Orders depends on', async () => {
  const base = await startService(buildFaults, 19183);
  await post(base, '/faults', {
    category: 'electrical', block: 'Hostel A', room: 'A-204',
    description: 'Ceiling fan has stopped working.',
  }, '02240101');
  await settle();

  const event = lastOfType('fault.reported');
  assert.ok(event, 'reporting a fault must publish fault.reported');
  assertSatisfies('fault.reported', event.payload);
});

test('a fault.reported payload is actually consumable by Work Orders', async () => {
  // The contract above is a statement about shape. This is the stronger
  // check: feed the real published event to the real consumer and require
  // that an order comes out.
  const base = await startService(buildWorkOrders, 19184);
  const event = lastOfType('fault.reported');

  await fetch(`${base}/events/inbox`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event),
  });
  await settle();

  const orders = await (await fetch(`${base}/work-orders`)).json();
  const made = orders.find((o) => o.faultId === event.payload.faultId);
  assert.ok(made, 'the real consumer must produce an order from the real event');
  assert.equal(made.priority, event.payload.priority, 'priority must survive the hop');
  assert.ok(made.slaDueAt, 'the SLA deadline must be derived');
});

test('enrolment.confirmed satisfies its contract', async () => {
  const base = await startService(buildEnrolment, 19190);
  await post(base, '/enrolments', { offeringId: 'ELEC-CIV-A', registration: syntheticRegistration(2) }, 'contract-student-1');
  await settle();

  const event = lastOfType('enrolment.confirmed');
  assert.ok(event, 'a confirmed seat must publish enrolment.confirmed');
  assertSatisfies('enrolment.confirmed', event.payload);
});

test('enrolment.reviewed satisfies its contract', async () => {
  const base = await startService(buildEnrolment, 19192);
  const made = await post(base, '/enrolments', { offeringId: 'ELEC-ME-A', registration: syntheticRegistration(3) }, 'contract-student-3');
  const res = await fetch(`${base}/enrolments/${made.body.id}/review`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-user-id': 'contract-admin', 'x-user-roles': 'admin-staff' },
    body: JSON.stringify({ decision: 'REJECTED', reason: 'Payment receipt is unreadable' }),
  });
  assert.equal(res.status, 200);
  await settle();

  const event = lastOfType('enrolment.reviewed');
  assert.ok(event, 'a review must publish enrolment.reviewed');
  assertSatisfies('enrolment.reviewed', event.payload);
  assert.ok(event.payload.reason, 'a rejection must carry its reason to the student');
});

test('user.registered satisfies its contract', async () => {
  const base = await startService(buildAuth, 19181);
  const made = await post(base, '/auth/register', { name: 'Contract Student', studentId: '02249777', username: 'contract.student', password: 'secret123' });
  assert.equal(made.status, 201);
  await settle();
  const event = lastOfType('user.registered');
  assert.ok(event, 'a sign-up must publish user.registered');
  assertSatisfies('user.registered', event.payload);
});

test('attendance.below_threshold satisfies its contract', async () => {
  const base = await startService(buildAttendance, 19191);
  for (let i = 1; i <= 4; i++) {
    const ses = await post(base, '/attendance/sessions', { moduleCode: 'SWE302', date: `2026-11-0${i}` });
    await post(base, `/attendance/sessions/${ses.body.id}/marks`, {
      marks: [{ studentId: 'contract-student-2', present: false }],
    });
  }
  await settle();

  const event = lastOfType('attendance.below_threshold');
  assert.ok(event, 'crossing the threshold must publish the event');
  assertSatisfies('attendance.below_threshold', event.payload);
  assert.ok(event.payload.percentage < event.payload.threshold,
    'the event should only fire when the student is genuinely below the line');
});

test('workorder.resolved carries a numeric resolution time', async () => {
  // Analytics computes mean time to repair from this field. A string here
  // would make the mean meaningless without anything failing.
  const base = services.find((s) => s.ctx.name === 'work-orders')
    ? `http://127.0.0.1:19184` : await startService(buildWorkOrders, 19185);
  const orders = await (await fetch(`${base}/work-orders`)).json();
  const order = orders[0];

  const patch = (body) => fetch(`${base}/work-orders/${order.id}/status`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', 'x-user-id': 'u-maint', 'x-user-roles': 'maintenance' }, body: JSON.stringify(body),
  });
  await fetch(`${base}/work-orders/${order.id}/assign`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', 'x-user-id': 'u-maint', 'x-user-roles': 'maintenance' },
    body: JSON.stringify({ assignee: 'dorji.m' }),
  });
  await patch({ status: 'IN_PROGRESS' });
  await patch({ status: 'RESOLVED' });
  await settle();

  const event = lastOfType('workorder.resolved');
  assert.ok(event, 'resolving must publish workorder.resolved');
  assertSatisfies('workorder.resolved', event.payload);
});

test('work-order progress reaches the student\'s fault, in any order, once', async () => {
  // The real events the work-order run above published, fed to the real
  // Fault Reporting service — newest first, and each one twice, because the
  // bus promises neither order nor single delivery.
  const faultBase = 'http://127.0.0.1:19183';
  const reported = lastOfType('fault.reported');
  const progress = published.filter((e) => ['workorder.created', 'workorder.status.changed'].includes(e.type)
    && e.payload.faultId === reported.payload.faultId);
  assert.ok(progress.some((e) => e.type === 'workorder.created'), 'raising a work order must publish workorder.created');
  for (const e of progress) assertSatisfies(e.type, e.payload);

  for (const e of [...progress].reverse().flatMap((e) => [e, e])) {
    await fetch(`${faultBase}/events/inbox`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(e) });
  }
  await settle();

  const fault = await (await fetch(`${faultBase}/faults/${reported.payload.faultId}`, { headers: { 'x-user-id': '02240101' } })).json();
  assert.equal(fault.status, 'RESOLVED', 'a late "in progress" must not drag a fixed fault backwards');
  const notes = fault.history.map((h) => h.note);
  assert.equal(new Set(notes).size, notes.length, 'a redelivered event must not add a second line');
  assert.ok(notes.some((n) => /technician/i.test(n)) && notes.some((n) => /started/i.test(n)), 'every step is in the timeline');

  const told = published.filter((e) => e.type === 'fault.status.changed' && e.payload.faultId === fault.id);
  assert.ok(told.length >= 1, 'the reporter must be told');
  for (const e of told) assertSatisfies('fault.status.changed', e.payload);
});

test('campus-event.reviewed satisfies its contract', async () => {
  const base = await startService(buildEvents, 19193);
  const student = { 'content-type': 'application/json', 'x-user-id': 'USR-org', 'x-username': 'organiser', 'x-user-roles': 'student' };
  const proposed = await (await fetch(`${base}/events`, { method: 'POST', headers: student, body: JSON.stringify({
    title: 'Friendly cricket', startsAt: new Date(Date.now() + 7 * 864e5).toISOString(), capacity: 22 }) })).json();
  assert.equal(proposed.status, 'PENDING');
  const res = await post(base, `/events/${proposed.id}/review`, { decision: 'REJECTED', reason: 'Ground closed for repairs' });
  assert.equal(res.status, 200);
  await settle();
  const event = lastOfType('campus-event.reviewed');
  assert.ok(event, 'a review must publish campus-event.reviewed');
  assertSatisfies('campus-event.reviewed', event.payload);
  assert.equal(event.payload.organiserUsername, 'organiser', 'the organiser must be addressable');
});

test('attendance.medical.reviewed satisfies its contract', async () => {
  const base = await startService(buildAttendance, 19194);
  const made = await post(base, '/attendance/medical', { studentId: 'contract-student-9', documentId: 'MED-DOC-1', moduleCode: 'SWE302' });
  assert.equal(made.status, 201);
  assert.equal((await post(base, `/attendance/medical/${made.body.id}/review`, { decision: 'APPROVED' })).status, 200);
  await settle();
  const event = lastOfType('attendance.medical.reviewed');
  assert.ok(event, 'a review must publish attendance.medical.reviewed');
  assertSatisfies('attendance.medical.reviewed', event.payload);
  assert.equal(event.payload.threshold, 80);
});

test('every event carries the envelope fields the bus relies on', async () => {
  assert.ok(published.length > 0, 'the test run should have published events');
  for (const e of published) {
    assert.equal(typeof e.type, 'string', 'every event needs a type to route on');
    assert.ok(e.payload && typeof e.payload === 'object', 'every event needs a payload');
    assert.ok(e.publishedAt, 'every event needs a timestamp');
    assert.ok(e.id, 'every event needs an id, so a consumer can detect a redelivery');
  }
});

test('no contract is left undocumented', async () => {
  // Guards against the easy mistake: adding a new event and forgetting that
  // somebody downstream now depends on its shape.
  const seen = new Set(published.map((e) => e.type));
  const untested = [...seen].filter((t) => !CONTRACTS[t]);
  // These are published but have no consumer yet, which is allowed — they
  // are listed so the omission is a decision rather than an oversight.
  const knownUnconsumed = ['workorder.assigned', 'attendance.recorded',
                           'fault.photo.uploaded', 'media.uploaded', 'library.loan.issued'];
  const unexplained = untested.filter((t) => !knownUnconsumed.includes(t));
  assert.deepEqual(unexplained, [],
    `these events have no contract and no note: ${unexplained.join(', ')}`);
});
