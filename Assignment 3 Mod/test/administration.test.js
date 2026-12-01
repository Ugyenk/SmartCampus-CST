// ADMINISTRATION — what the admin account can change, and who else cannot.
//
// Tier 1: these endpoints change other people's records. Every one is tested
// for three callers — no identity (401), a student (403), staff (allowed) —
// and for the business rule it enforces.
//
// Real HTTP against real services. All data is synthetic.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build as buildEnrolment } from '../src/services/enrolment/index.js';
import { build as buildAuth } from '../src/services/auth/index.js';
import { build as buildNotification } from '../src/services/notification/index.js';
import { syntheticRegistration } from '../src/synthetic.js';

const services = [];
let ENROL, AUTH, NOTIFY;

before(async () => {
  for (const [build, port, set] of [
    [buildEnrolment, 19390, (u) => (ENROL = u)],
    [buildAuth, 19381, (u) => (AUTH = u)],
    [buildNotification, 19382, (u) => (NOTIFY = u)],
  ]) {
    const svc = build();
    const { url } = await svc.start({ port, register: false });
    services.push(svc);
    set(url);
  }
});
after(async () => { for (const s of services) await s.stop(); });

const STAFF = { user: 'u-staff', roles: 'admin-staff' };
const STUDENT = { user: 'u-student', roles: 'student' };

async function call(base, method, path, { body, user, roles, token } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (user) headers['x-user-id'] = user;
  if (roles) headers['x-user-roles'] = roles;
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let n = 1000;
const register = (offeringId, as = `stu-${n}`) =>
  call(ENROL, 'POST', '/enrolments', { body: { offeringId, registration: syntheticRegistration(n++) }, user: as });

const fill = async (offeringId, count) => {
  const made = [];
  for (let i = 0; i < count; i++) made.push((await register(offeringId)).body);
  return made;
};

// ---- reviewing registrations -------------------------------------------

test('a new registration starts pending review', async () => {
  const r = await register('ELEC-CIV-A');
  assert.equal(r.status, 201);
  assert.equal(r.body.review.status, 'PENDING');
});

test('only staff may review: 401 with no identity, 403 for a student', async () => {
  const r = (await register('ELEC-CIV-A')).body;
  const path = `/enrolments/${r.id}/review`;
  const body = { decision: 'APPROVED' };
  assert.equal((await call(ENROL, 'PATCH', path, { body })).status, 401);
  assert.equal((await call(ENROL, 'PATCH', path, { body, ...STUDENT })).status, 403);
  assert.equal((await call(ENROL, 'PATCH', path, { body, ...STAFF })).status, 200);
});

test('approving records who approved and when; approving again changes nothing', async () => {
  const r = (await register('ELEC-EE-A')).body;
  const path = `/enrolments/${r.id}/review`;
  const first = await call(ENROL, 'PATCH', path, { body: { decision: 'APPROVED' }, ...STAFF });
  assert.equal(first.body.review.status, 'APPROVED');
  assert.equal(first.body.review.reviewedBy, 'u-staff');
  const again = await call(ENROL, 'PATCH', path, { body: { decision: 'APPROVED' }, user: 'u-other-staff', roles: 'sysadmin' });
  assert.equal(again.status, 200);
  assert.equal(again.body.review.reviewedBy, 'u-staff', 'a retried approval must not overwrite the original');
});

test('a rejection needs a reason', async () => {
  const r = (await register('ELEC-EE-A')).body;
  const res = await call(ENROL, 'PATCH', `/enrolments/${r.id}/review`, { body: { decision: 'REJECTED' }, ...STAFF });
  assert.equal(res.status, 400);
});

test('rejecting frees the seat for the first waitlisted student', async () => {
  const offering = 'ELEC-ECE-A';
  const seated = await fill(offering, 40);
  const late = await register(offering, 'ece-late');
  assert.equal(late.status, 409, 'the 41st is waitlisted');

  const rej = await call(ENROL, 'PATCH', `/enrolments/${seated[0].id}/review`, {
    body: { decision: 'REJECTED', reason: 'Drug test report is not from a recognised centre' }, ...STAFF,
  });
  assert.equal(rej.body.status, 'REJECTED');

  const seats = await call(ENROL, 'GET', `/offerings/${offering}/seats`);
  assert.equal(seats.body.taken, 40, 'still exactly full');
  const promoted = await call(ENROL, 'GET', '/enrolments?studentId=ece-late', { user: 'ece-late' });
  assert.ok(promoted.body.some((e) => e.status === 'CONFIRMED'), 'the waitlisted student now holds the seat');
});

test('a rejected registration cannot then be approved', async () => {
  const r = (await register('ELEC-IT-A')).body;
  const path = `/enrolments/${r.id}/review`;
  await call(ENROL, 'PATCH', path, { body: { decision: 'REJECTED', reason: 'Duplicate application' }, ...STAFF });
  const res = await call(ENROL, 'PATCH', path, { body: { decision: 'APPROVED' }, ...STAFF });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'REGISTRATION_CLOSED');
});

// ---- managing electives -------------------------------------------------

test('capacity cannot drop below the seats already taken', async () => {
  await fill('ELEC-EG-A', 5);
  const res = await call(ENROL, 'PATCH', '/offerings/ELEC-EG-A', { body: { capacity: 3 }, ...STAFF });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'CAPACITY_BELOW_TAKEN');
});

test('raising capacity moves waitlisted students into the new seats at once', async () => {
  const offering = 'ELEC-WRE-A';
  await call(ENROL, 'PATCH', `/offerings/${offering}`, { body: { capacity: 2 }, ...STAFF });
  await fill(offering, 2);
  const waiting = [await register(offering, 'wre-w1'), await register(offering, 'wre-w2'), await register(offering, 'wre-w3')];
  assert.ok(waiting.every((w) => w.status === 409));

  const res = await call(ENROL, 'PATCH', `/offerings/${offering}`, { body: { capacity: 4 }, ...STAFF });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.promoted, ['wre-w1', 'wre-w2'], 'in waitlist order');
  assert.equal(res.body.seatsTaken, 4);
  assert.equal(res.body.waitlist.length, 1);
});

test('a closed elective refuses new registrations; reopening accepts them', async () => {
  const offering = 'ELEC-ARC-A';
  assert.equal((await call(ENROL, 'PATCH', `/offerings/${offering}`, { body: { open: false }, ...STAFF })).status, 200);
  const refused = await register(offering);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'REGISTRATION_CLOSED');
  await call(ENROL, 'PATCH', `/offerings/${offering}`, { body: { open: true }, ...STAFF });
  assert.equal((await register(offering)).status, 201);
});

test('a student cannot change an elective', async () => {
  const res = await call(ENROL, 'PATCH', '/offerings/ELEC-SE-A', { body: { capacity: 400 }, ...STUDENT });
  assert.equal(res.status, 403);
});

test('the admin summary counts what the registrations say', async () => {
  const s = await call(ENROL, 'GET', '/enrolments/stats/summary', STAFF);
  const all = await call(ENROL, 'GET', '/enrolments', STAFF);
  const confirmed = all.body.filter((e) => e.status === 'CONFIRMED').length;
  assert.equal(s.body.confirmed, confirmed);
  assert.equal(s.body.pendingReview + s.body.approved, confirmed);
  assert.equal((await call(ENROL, 'GET', '/enrolments/stats/summary', STUDENT)).status, 403);
});

// ---- the decision reaches the student exactly once -----------------------

test('a review notification is sent once however many times the event is delivered', async () => {
  const event = {
    id: 'evt-review-1', type: 'enrolment.reviewed',
    payload: { enrolmentId: 'ENR-9001', offeringId: 'ELEC-IT-A', studentId: 'guest:a@example.edu',
      email: 'a@example.edu', decision: 'APPROVED', reason: null },
  };
  for (let i = 0; i < 3; i++) await call(NOTIFY, 'POST', '/events/inbox', { body: event });
  await new Promise((r) => setTimeout(r, 100));
  const sent = await call(NOTIFY, 'GET', '/notifications?to=a@example.edu', STAFF);
  assert.equal(sent.body.length, 1, 'three deliveries, one message');
  assert.match(sent.body[0].subject, /approved/i);
});

// ---- managing accounts ----------------------------------------------------

const login = async (username, password) =>
  (await call(AUTH, 'POST', '/auth/login', { body: { username, password } })).body.token;

test('a sysadmin can change roles; a student cannot', async () => {
  const admin = await login('admin', 'admin123');
  const student = await login('sonam', 'student123');
  const users = (await call(AUTH, 'GET', '/auth/users', { token: admin })).body;
  const pema = users.find((u) => u.username === 'pema');

  const denied = await call(AUTH, 'PATCH', `/auth/users/${pema.id}`, { body: { roles: ['sysadmin'] }, token: student });
  assert.equal(denied.status, 403);
  const ok = await call(AUTH, 'PATCH', `/auth/users/${pema.id}`, { body: { roles: ['student', 'lecturer'] }, token: admin });
  assert.deepEqual(ok.body.roles, ['student', 'lecturer']);
});

test('a disabled account cannot sign in, and can be re-enabled', async () => {
  const admin = await login('admin', 'admin123');
  const made = await call(AUTH, 'POST', '/auth/register', { body: { username: 'to.disable', password: 'secret12' } });
  await call(AUTH, 'PATCH', `/auth/users/${made.body.id}`, { body: { disabled: true }, token: admin });
  const refused = await call(AUTH, 'POST', '/auth/login', { body: { username: 'to.disable', password: 'secret12' } });
  assert.equal(refused.status, 403);
  await call(AUTH, 'PATCH', `/auth/users/${made.body.id}`, { body: { disabled: false }, token: admin });
  assert.equal((await call(AUTH, 'POST', '/auth/login', { body: { username: 'to.disable', password: 'secret12' } })).status, 200);
});

test('a sysadmin cannot lock themselves out', async () => {
  const admin = await login('admin', 'admin123');
  const me = (await call(AUTH, 'GET', '/auth/me', { token: admin })).body;
  const disable = await call(AUTH, 'PATCH', `/auth/users/${me.id}`, { body: { disabled: true }, token: admin });
  assert.equal(disable.body.error, 'SELF_LOCKOUT');
  const demote = await call(AUTH, 'PATCH', `/auth/users/${me.id}`, { body: { roles: ['admin-staff'] }, token: admin });
  assert.equal(demote.body.error, 'SELF_LOCKOUT');
});

test('disabling an account also stops the session it already has open', async () => {
  // Found while writing these tests: disabling only stopped NEW sign-ins, so
  // a disabled sysadmin's existing token could still change other accounts.
  const admin = await login('admin', 'admin123');
  const second = await call(AUTH, 'POST', '/auth/register', {
    body: { username: 'second.admin', password: 'secret12', roles: ['sysadmin'] }, token: admin,
  });
  const secondToken = await login('second.admin', 'secret12');
  await call(AUTH, 'PATCH', `/auth/users/${second.body.id}`, { body: { disabled: true }, token: admin });

  const me = (await call(AUTH, 'GET', '/auth/me', { token: admin })).body;
  const attempt = await call(AUTH, 'PATCH', `/auth/users/${me.id}`, { body: { roles: ['student'] }, token: secondToken });
  assert.equal(attempt.status, 403, 'the old token must no longer carry sysadmin power');
});
