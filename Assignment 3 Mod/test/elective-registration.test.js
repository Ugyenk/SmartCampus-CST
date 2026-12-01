// Elective registration — the student details and documents behind a seat.
//
// What is being proven:
//   - an incomplete registration is refused with every problem listed, and
//     costs no seat;
//   - a student's phone, email and documents are visible to that student and
//     to staff, and to nobody else (403, not 404);
//   - a waitlisted student's details survive promotion into a freed seat.
//
// Real HTTP against real services, like every integration test here.
// All registration data is synthetic (src/synthetic.js).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build as buildEnrolment } from '../src/services/enrolment/index.js';
import { build as buildMedia } from '../src/services/media/index.js';
import { validateRegistration } from '../src/shared/registration.js';
import { syntheticRegistration } from '../src/synthetic.js';

const services = [];
let ENROL, MEDIA;

before(async () => {
  for (const [build, port] of [[buildEnrolment, 19290], [buildMedia, 19287]]) {
    const svc = build();
    const { url } = await svc.start({ port, register: false });
    services.push(svc);
    if (port === 19290) ENROL = url; else MEDIA = url;
  }
});

after(async () => { for (const s of services) await s.stop(); });

async function call(base, method, path, { body, user, roles } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (user) headers['x-user-id'] = user;
  if (roles) headers['x-user-roles'] = roles;
  const res = await fetch(`${base}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

// ---- the rules on their own -------------------------------------------

test('a complete synthetic registration is valid', () => {
  const { value, errors } = validateRegistration(syntheticRegistration(3));
  assert.equal(errors, undefined);
  assert.equal(value.year, 4);
});

test('every wrong field is reported at once, not one at a time', () => {
  const { errors } = validateRegistration({
    fullName: 'X', email: 'not-an-email', phone: '12345', studentType: 'senior', year: 9,
  });
  const fields = errors.map((e) => e.split(':')[0]);
  assert.deepEqual(fields, [
    'fullName', 'email', 'phone', 'studentType', 'year',
    'payment.reference', 'payment.receiptId', 'drugTestReportId',
  ]);
});

test('Bhutanese mobile numbers are accepted with or without +975 and spaces', () => {
  for (const phone of ['17123456', '77123456', '+97516123456', '17 12 34 56']) {
    const { errors } = validateRegistration({ ...syntheticRegistration(0), phone });
    assert.equal(errors, undefined, `${phone} should be accepted`);
  }
});

// ---- through the service ----------------------------------------------

test('an incomplete registration is refused and costs no seat', async () => {
  const before_ = await call(ENROL, 'GET', '/offerings/ELEC-EE-A/seats');
  const res = await call(ENROL, 'POST', '/enrolments', {
    body: { offeringId: 'ELEC-EE-A', registration: { fullName: 'Only a name' } }, user: 'stu-incomplete',
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'INVALID_REGISTRATION');
  assert.match(res.body.message, /drugTestReportId/);
  const after_ = await call(ENROL, 'GET', '/offerings/ELEC-EE-A/seats');
  assert.equal(after_.body.taken, before_.body.taken, 'a refused registration must not take a seat');
});

test('personal details are visible to the student and staff only', async () => {
  const created = await call(ENROL, 'POST', '/enrolments', {
    body: { offeringId: 'ELEC-ME-A', registration: syntheticRegistration(5) }, user: 'stu-owner',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.registration.email, 'student5@example.edu');

  const q = '/enrolments?studentId=stu-owner';
  const own = await call(ENROL, 'GET', q, { user: 'stu-owner', roles: 'student' });
  const other = await call(ENROL, 'GET', q, { user: 'stu-nosy', roles: 'student' });
  const staff = await call(ENROL, 'GET', q, { user: 'u-admin', roles: 'admin-staff' });

  assert.ok(own.body[0].registration, 'the student sees their own details');
  assert.equal(other.body[0].registration, undefined, 'another student must not see them');
  assert.ok(staff.body[0].registration, 'staff see them');
});

test('a waitlisted student keeps their details when promoted', async () => {
  const offering = 'ELEC-WRE-A';
  for (let i = 0; i < 40; i++) {
    await call(ENROL, 'POST', '/enrolments', {
      body: { offeringId: offering, registration: syntheticRegistration(i) }, user: `wre-${i}`,
    });
  }
  const late = await call(ENROL, 'POST', '/enrolments', {
    body: { offeringId: offering, registration: syntheticRegistration(99) }, user: 'wre-late',
  });
  assert.equal(late.status, 409);

  const first = await call(ENROL, 'GET', '/enrolments?studentId=wre-0', { user: 'wre-0' });
  await call(ENROL, 'DELETE', `/enrolments/${first.body[0].id}`, { user: 'wre-0' });

  const promoted = await call(ENROL, 'GET', '/enrolments?studentId=wre-late', { user: 'wre-late' });
  const seat = promoted.body.find((e) => e.status === 'CONFIRMED');
  assert.ok(seat, 'the waitlisted student must hold the freed seat');
  assert.equal(seat.registration?.email, 'student99@example.edu', 'with the details they registered');
});

test('a private document is readable by its owner and staff, 403 for anyone else', async () => {
  const up = await call(MEDIA, 'POST', '/media', {
    body: {
      filename: 'drug-test.pdf', contentType: 'application/pdf', sensitive: true,
      data: Buffer.from('%PDF-1.4 synthetic').toString('base64'),
    },
    user: 'stu-doc',
  });
  assert.equal(up.status, 201);
  const path = `/media/${up.body.id}/content`;

  assert.equal((await call(MEDIA, 'GET', path, { user: 'stu-doc', roles: 'student' })).status, 200);
  assert.equal((await call(MEDIA, 'GET', path, { user: 'u-admin', roles: 'sysadmin' })).status, 200);
  const other = await call(MEDIA, 'GET', path, { user: 'stu-nosy', roles: 'student' });
  assert.equal(other.status, 403, 'known but not allowed is 403, not 401 or 404');

  const listed = await call(MEDIA, 'GET', '/media', { user: 'stu-nosy', roles: 'student' });
  assert.ok(!listed.body.some((f) => f.id === up.body.id), 'nor may it appear in their listing');
});

// ---- registering without an account ------------------------------------

test('anyone can register from the homepage without an account', async () => {
  const res = await call(ENROL, 'POST', '/offerings/ELEC-ARC-A/registrations', {
    body: { registration: syntheticRegistration(41) },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.studentId, 'guest:student41@example.edu', 'identified by the email on the form');
  assert.equal(res.body.registration.fullName, 'Student B 41');
});

test('the same email cannot take two seats in one elective, with or without an account', async () => {
  const reg = syntheticRegistration(42);
  const first = await call(ENROL, 'POST', '/offerings/ELEC-ICE-A/registrations', { body: { registration: reg } });
  assert.equal(first.status, 201);
  const again = await call(ENROL, 'POST', '/offerings/ELEC-ICE-A/registrations', { body: { registration: reg } });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, 'ALREADY_ENROLLED');
  const signedIn = await call(ENROL, 'POST', '/offerings/ELEC-ICE-A/registrations', {
    body: { registration: reg }, user: 'someone-with-an-account',
  });
  assert.equal(signedIn.body.error, 'ALREADY_ENROLLED', 'signing in does not get round it');
});

test('a registration without an account still has to be complete', async () => {
  const res = await call(ENROL, 'POST', '/offerings/ELEC-EG-A/registrations', {
    body: { registration: { fullName: 'Half Done', email: 'half@example.edu' } },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'INVALID_REGISTRATION');
});
