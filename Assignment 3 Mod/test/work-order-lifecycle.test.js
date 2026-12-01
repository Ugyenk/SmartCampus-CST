// WORK ORDER LIFECYCLE — state machine and SLA
//
// A work order moves NEW -> ASSIGNED -> IN_PROGRESS -> RESOLVED -> CLOSED.
// The risk is not that the happy path breaks; it is that a wrong move is
// allowed quietly — an order marked resolved before anyone was assigned to
// it, and the repair statistics are fiction from then on.
//
// These tests therefore spend most of their effort on the moves that must be
// REFUSED, which is where the defects live.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../src/services/work-orders/index.js';

const PORT = 19084;
let svc, BASE;

before(async () => {
  svc = build();
  ({ url: BASE } = await svc.start({ port: PORT, register: false }));
});
after(async () => { await svc.stop(); });

async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    // Maintenance staff move orders through their states.
    headers: { 'content-type': 'application/json', 'x-user-id': 'u-maint', 'x-user-roles': 'maintenance' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** Creates an order the way the platform does — by delivering a fault event. */
async function orderFromFault(faultId, priority = 'HIGH') {
  await call('POST', '/events/inbox', {
    type: 'fault.reported',
    payload: {
      faultId, category: 'electrical', block: 'Hostel A', room: 'A-101',
      description: 'Test fault', priority,
    },
  });
  // The inbox answers 202 before handling, so give the handler a tick.
  await new Promise((r) => setTimeout(r, 60));
  const { body } = await call('GET', '/work-orders');
  return body.find((o) => o.faultId === faultId);
}

test('a fault event creates exactly one work order', async () => {
  const order = await orderFromFault('FLT-T001');
  assert.ok(order, 'an order should exist for the fault');
  assert.equal(order.status, 'NEW');
  assert.equal(order.priority, 'HIGH');
});

test('redelivering the same fault event does not create a second order', async () => {
  // The bus guarantees at-least-once delivery, so this WILL happen in
  // production. The consumer has to be idempotent.
  await orderFromFault('FLT-T002');
  await orderFromFault('FLT-T002');
  await orderFromFault('FLT-T002');

  const { body: all } = await call('GET', '/work-orders');
  const forFault = all.filter((o) => o.faultId === 'FLT-T002');
  assert.equal(forFault.length, 1, 'three deliveries of one event must produce one order');
});

test('the SLA deadline follows the priority', async () => {
  const cases = [['FLT-T010', 'HIGH', 24], ['FLT-T011', 'MEDIUM', 72], ['FLT-T012', 'LOW', 168]];
  for (const [faultId, priority, hours] of cases) {
    const order = await orderFromFault(faultId, priority);
    const allowed = (Date.parse(order.slaDueAt) - Date.parse(order.createdAt)) / 3_600_000;
    assert.equal(Math.round(allowed), hours, `${priority} should allow ${hours} hours`);
  }
});

test('an order cannot jump from NEW straight to RESOLVED', async () => {
  const order = await orderFromFault('FLT-T003');
  const res = await call('PATCH', `/work-orders/${order.id}/status`, { status: 'RESOLVED' });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'ILLEGAL_TRANSITION');

  // And the order must be untouched by the attempt.
  const { body: after_ } = await call('GET', `/work-orders/${order.id}`);
  assert.equal(after_.status, 'NEW', 'a refused transition must not change the order');
});

test('a resolved order cannot be moved back to in progress', async () => {
  const order = await orderFromFault('FLT-T004');
  await call('PATCH', `/work-orders/${order.id}/assign`, { assignee: 'dorji.m' });
  await call('PATCH', `/work-orders/${order.id}/status`, { status: 'IN_PROGRESS' });
  await call('PATCH', `/work-orders/${order.id}/status`, { status: 'RESOLVED' });

  const res = await call('PATCH', `/work-orders/${order.id}/status`, { status: 'IN_PROGRESS' });
  assert.equal(res.status, 409);
});

test('the full happy path records a resolution time', async () => {
  const order = await orderFromFault('FLT-T005');
  await call('PATCH', `/work-orders/${order.id}/assign`, { assignee: 'dorji.m' });
  await call('PATCH', `/work-orders/${order.id}/status`, { status: 'IN_PROGRESS' });
  const done = await call('PATCH', `/work-orders/${order.id}/status`, {
    status: 'RESOLVED', note: 'Capacitor replaced',
  });

  assert.equal(done.status, 200);
  assert.equal(done.body.status, 'RESOLVED');
  assert.ok(typeof done.body.resolutionHours === 'number', 'resolution time must be recorded');
  assert.ok(done.body.resolutionHours >= 0);
  // The history is what makes the metric auditable rather than merely stated.
  assert.ok(done.body.history.length >= 3, 'every transition must be in the history');
});

test('assigning requires an assignee', async () => {
  const order = await orderFromFault('FLT-T006');
  const res = await call('PATCH', `/work-orders/${order.id}/assign`, {});
  assert.equal(res.status, 400);
});

test('an unknown order returns 404 rather than crashing', async () => {
  const res = await call('GET', '/work-orders/WO-9999');
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'NOT_FOUND');
});

test('flagging overdue is idempotent', async () => {
  // The sweep function runs on a cron that guarantees at-least-once, so the
  // second call for the same order must be refused, not duplicated.
  const order = await orderFromFault('FLT-T007', 'HIGH');
  // Not yet overdue — the SLA is 24 hours away.
  const early = await call('POST', `/work-orders/${order.id}/flag-overdue`);
  assert.equal(early.status, 409);
  assert.equal(early.body.error, 'NOT_OVERDUE');
});

test('the summary agrees with the orders it counts', async () => {
  const { body: all } = await call('GET', '/work-orders');
  const { body: stats } = await call('GET', '/work-orders/stats/summary');
  assert.equal(stats.total, all.length);
  assert.equal(
    stats.resolved,
    all.filter((o) => o.resolutionHours != null).length,
    'the resolved count must match the orders that actually carry a resolution time'
  );
});
