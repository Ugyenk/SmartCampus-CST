// FAULT REPORTING — Tier 1. The front door of the facilities domain: a bad
// report here becomes a wrong work order and a wrong SLA downstream.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../src/services/fault-reporting/index.js';

let svc, BASE;
before(async () => { svc = build(); ({ url: BASE } = await svc.start({ port: 19583, register: false })); });
after(async () => { await svc.stop(); });

// The fault list carries room numbers, so only maintenance and staff see
// all of it; everyone else sees their own.
const MAINT = 'u-maint';
async function call(method, path, { body, user, roles } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (user) headers['x-user-id'] = user;
  if (user === MAINT) headers['x-user-roles'] = 'maintenance';
  if (roles) headers['x-user-roles'] = roles;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const report = (over = {}, user = 'u-reporter') =>
  call('POST', '/faults', { body: { category: 'plumbing', block: 'HB', description: 'Shower drain blocked', ...over }, user });

test('the category sets the priority that drives the SLA', async () => {
  const electrical = await report({ category: 'electrical' });
  const furniture = await report({ category: 'furniture' });
  assert.equal(electrical.status, 201);
  assert.ok(['HIGH', 'MEDIUM', 'LOW'].includes(electrical.body.priority));
  assert.notEqual(electrical.body.priority, furniture.body.priority, 'a live socket outranks a broken chair');
});

test('categories are lowercase — "Electrical" is refused, not silently mis-filed', async () => {
  const res = await report({ category: 'Electrical' });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'INVALID_CATEGORY');
});

test('a report needs a block and a description', async () => {
  assert.equal((await report({ block: '' })).status, 400);
  assert.equal((await report({ description: '' })).status, 400);
});

test('filters by block, category and status narrow the list', async () => {
  await report({ block: 'RKA', category: 'network', description: 'Wi-Fi down on floor 2' });
  const rows = (await call('GET', '/faults?block=RKA&category=network', { user: MAINT })).body;
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((f) => f.block === 'RKA' && f.category === 'network'));
});

test('an unknown fault is 404 and an invalid status is 400', async () => {
  assert.equal((await call('GET', '/faults/FLT-NOPE', { user: MAINT })).status, 404);
  const made = await report();
  assert.equal((await call('PATCH', `/faults/${made.body.id}`, { body: { status: 'FIXED-ISH' }, user: MAINT })).status, 400);
});

test('the summary counts agree with the faults themselves', async () => {
  const all = (await call('GET', '/faults', { user: MAINT })).body;
  const s = (await call('GET', '/faults/stats/summary')).body;
  assert.equal(s.total, all.length);
  assert.equal(Object.values(s.byBlock).reduce((a, b) => a + b, 0), all.length);
});

test('a resolved work order closes its fault, and a redelivered event is harmless', async () => {
  const made = await report({ category: 'electrical', block: 'HD', description: 'Corridor light out' });
  const event = { id: 'evt-res-1', type: 'workorder.resolved',
    payload: { workOrderId: 'WO-T1', faultId: made.body.id, resolutionHours: 3, withinSla: true } };
  for (let i = 0; i < 3; i++) await call('POST', '/events/inbox', { body: event });
  await new Promise((r) => setTimeout(r, 80));
  const after_ = (await call('GET', `/faults/${made.body.id}`, { user: 'u-reporter' })).body;
  assert.equal(after_.status, 'RESOLVED');
  const resolvedOnce = (await call('GET', '/faults?status=RESOLVED', { user: MAINT })).body.filter((f) => f.id === made.body.id);
  assert.equal(resolvedOnce.length, 1);
});

// ---- status the student can follow -----------------------------------------

const wo = (faultId, status, extra = {}) => ({
  id: `evt-${faultId}-${status}`, type: 'workorder.status.changed',
  payload: { workOrderId: `WO-${faultId}`, faultId, status, assignee: 'dorji.m', note: null, ...extra },
});
const deliver = async (...events) => {
  for (const e of events) await call('POST', '/events/inbox', { body: e });
  await new Promise((r) => setTimeout(r, 60));
};

test('the student sees each step of the repair, with a timeline', async () => {
  const made = (await report({ category: 'plumbing', block: 'HC', description: 'Tap leaking' }, 'u-follow')).body;
  const id = made.id;
  await deliver({ id: `evt-${id}-new`, type: 'workorder.created', payload: { workOrderId: `WO-${id}`, faultId: id, priority: 'HIGH' } });
  let f = (await call('GET', `/faults/${id}`, { user: 'u-follow' })).body;
  assert.equal(f.status, 'REPORTED');
  assert.equal(f.workOrderId, `WO-${id}`, 'the report is linked to its work order');

  await deliver(wo(id, 'ASSIGNED'));
  assert.equal((await call('GET', `/faults/${id}`, { user: 'u-follow' })).body.status, 'ACKNOWLEDGED');
  await deliver(wo(id, 'IN_PROGRESS'));
  f = (await call('GET', `/faults/${id}`, { user: 'u-follow' })).body;
  assert.equal(f.status, 'IN_PROGRESS');
  assert.deepEqual(f.history.map((h) => h.status), ['REPORTED', 'REPORTED', 'ACKNOWLEDGED', 'IN_PROGRESS']);
  assert.match(f.history[2].note, /dorji\.m/, 'the student is told who is coming');
});

test('a late or repeated work-order event never moves a fault backwards or adds a duplicate line', async () => {
  const id = (await report({}, 'u-order')).body.id;
  await deliver(wo(id, 'RESOLVED'), wo(id, 'IN_PROGRESS'), wo(id, 'ASSIGNED'), wo(id, 'RESOLVED'), wo(id, 'RESOLVED'));
  const f = (await call('GET', `/faults/${id}`, { user: 'u-order' })).body;
  assert.equal(f.status, 'RESOLVED');
  assert.equal(f.history.filter((h) => h.key === `WO-${id}:RESOLVED`).length, 1);
  assert.equal(f.history.length, 4, 'reported + three distinct steps, however many deliveries');
});

test('the old workorder.resolved and the new status event for the same repair count once', async () => {
  const id = (await report({}, 'u-both')).body.id;
  await deliver(wo(id, 'RESOLVED'),
    { id: `evt-${id}-legacy`, type: 'workorder.resolved', payload: { workOrderId: `WO-${id}`, faultId: id, resolutionHours: 2, withinSla: true } });
  const f = (await call('GET', `/faults/${id}`, { user: 'u-both' })).body;
  assert.equal(f.history.filter((h) => h.status === 'RESOLVED').length, 1);
});

test('a cancelled work order shows as cancelled, with the reason', async () => {
  const id = (await report({}, 'u-cancel')).body.id;
  await deliver(wo(id, 'CANCELLED', { note: 'Duplicate of an earlier report' }));
  const f = (await call('GET', `/faults/${id}`, { user: 'u-cancel' })).body;
  assert.equal(f.status, 'CANCELLED');
  assert.match(f.history.at(-1).note, /Duplicate/);
});

test('students see only their own faults; another student\'s is "not found"', async () => {
  const mine = (await report({ room: 'HA-101' }, 'u-alice')).body;
  await report({ room: 'HA-102' }, 'u-bob');
  const list = (await call('GET', '/faults', { user: 'u-alice' })).body;
  assert.ok(list.length >= 1 && list.every((f) => f.reportedBy === 'u-alice'), 'without ?mine=true a student still gets only their own');
  assert.equal((await call('GET', `/faults/${mine.id}`, { user: 'u-bob' })).status, 404);
  assert.equal((await call('GET', '/faults')).status, 401, 'nobody signed in sees nothing');
});

test('only maintenance or staff can change a fault\'s status by hand', async () => {
  const id = (await report({}, 'u-hand')).body.id;
  assert.equal((await call('PATCH', `/faults/${id}`, { body: { status: 'RESOLVED' }, user: 'u-hand', roles: 'student' })).status, 403);
  const res = await call('PATCH', `/faults/${id}`, { body: { status: 'IN_PROGRESS', note: 'Checked on site' }, user: MAINT });
  assert.equal(res.status, 200);
  assert.equal(res.body.history.at(-1).note, 'Checked on site');
});
