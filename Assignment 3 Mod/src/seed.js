// Loads a realistic body of data into a running platform.
//
//   npm run seed
//
// Each service seeds its own reference data at startup (the modules, the
// hostel blocks, the library titles). This script adds the *activity* on top
// — the faults, the readings, the attendance, the enrolments — so that the
// analytics screens and the weekly digest have something to report before
// anyone has clicked anything.
//
// IMPORTANT: every record below is synthetic. No real student, staff member
// or campus record is used anywhere in this project. The student numbers
// follow the College's format but belong to nobody.

import { localUrl } from './shared/config.js';
import { syntheticRegistration } from './synthetic.js';

const S = {
  faults: localUrl('fault-reporting'),
  workOrders: localUrl('work-orders'),
  assets: localUrl('asset-registry'),
  meters: localUrl('utilities-metering'),
  enrolment: localUrl('enrolment'),
  attendance: localUrl('attendance'),
  library: localUrl('library-loans'),
  feedback: localUrl('feedback'),
};

const post = async (url, body, user) => {
  // The seed talks to services directly, as the platform itself: system role.
  const headers = { 'content-type': 'application/json', 'x-user-id': user ?? 'system:seed', 'x-user-roles': 'system' };
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const patch = async (url, body) => {
  const res = await fetch(url, {
    method: 'PATCH', headers: { 'content-type': 'application/json', 'x-user-id': 'system:seed', 'x-user-roles': 'system' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const pick = (a) => a[Math.floor(Math.random() * a.length)];
const BLOCKS = ['HA', 'HC', 'RKA', 'LH', 'Academic Block A', 'Academic Block B', 'Library', 'Mess Hall'];
const STUDENTS = ['02240101', '02240102', '02240337', '02240201'];

const FAULTS = [
  ['electrical', 'Ceiling fan has stopped working in the room.'],
  ['electrical', 'Two tube lights in the corridor are not switching on.'],
  ['plumbing', 'Tap in the washroom is running continuously and cannot be closed.'],
  ['plumbing', 'Drain outside the block is blocked and overflowing.'],
  ['furniture', 'Study table drawer is broken and the handle has come off.'],
  ['network', 'Wi-Fi does not reach the far end of the corridor.'],
  ['structural', 'Crack has appeared above the window frame.'],
  ['other', 'Door closer is faulty and the door slams.'],
];

console.log('Seeding activity into the running platform…\n');
let created = 0;

// ---- faults, and the work orders they raise -------------------------
const faultIds = [];
for (let i = 0; i < 14; i++) {
  const [category, description] = pick(FAULTS);
  const r = await post(`${S.faults}/faults`, {
    category, block: pick(BLOCKS),
    room: Math.random() > 0.3 ? `${pick('ABC')}-${100 + Math.floor(Math.random() * 120)}` : null,
    description,
  }, pick(STUDENTS));
  if (r.status === 201) { faultIds.push(r.body.id); created++; }
}
console.log(`  ${faultIds.length} faults reported`);

// Give the bus a moment to turn them into work orders.
await new Promise((r) => setTimeout(r, 1500));

const orders = await (await fetch(`${S.workOrders}/work-orders`, { headers: { 'x-user-id': 'system:seed', 'x-user-roles': 'system' } })).json();
console.log(`  ${orders.length} work orders raised automatically`);

// Work most of them through the lifecycle, so the analytics have real
// resolution times rather than an empty table.
let resolved = 0;
for (const [i, o] of orders.entries()) {
  if (i % 4 === 3) continue; // leave a quarter open, which is realistic
  await patch(`${S.workOrders}/work-orders/${o.id}/assign`, { assignee: pick(['dorji.m', 'estate']) });
  if (i % 3 === 2) continue; // some assigned but not yet started
  await patch(`${S.workOrders}/work-orders/${o.id}/status`, { status: 'IN_PROGRESS' });
  if (i % 5 === 4) continue; // some in progress
  await patch(`${S.workOrders}/work-orders/${o.id}/status`, { status: 'RESOLVED', note: 'Attended and repaired' });
  resolved++;
}
console.log(`  ${resolved} repairs completed`);

// ---- meter readings -------------------------------------------------
let readings = 0;
for (const meter of ['ELEC-HA', 'ELEC-ABB', 'WATR-HA']) {
  const current = await (await fetch(`${S.meters}/meters/${meter}/readings`, { headers: { 'x-user-id': 'system:seed', 'x-user-roles': 'system' } })).json();
  let value = current.length ? current[current.length - 1].value : 1000;
  const step = meter.startsWith('WATR') ? 1800 : meter === 'ELEC-ABB' ? 240 : 85;
  for (let d = 0; d < 7; d++) {
    // One day in seven is a spike, so the anomaly detector has something to find.
    value += d === 5 ? step * 2.6 : step * (0.9 + Math.random() * 0.2);
    const r = await post(`${S.meters}/meters/${meter}/readings`, {
      value: Math.round(value), readBy: 'caretaker-1',
    });
    if (r.status === 201) readings++;
  }
}
console.log(`  ${readings} meter readings submitted`);

// ---- enrolments -----------------------------------------------------
let seats = 0;
for (let i = 0; i < 55; i++) {
  const r = await post(`${S.enrolment}/enrolments`,
    { offeringId: pick(['ELEC-IT-A', 'ELEC-SE-A', 'ELEC-CIV-A', 'ELEC-EE-A', 'ELEC-ME-A']), registration: syntheticRegistration(i) },
    `seed-student-${String(i).padStart(3, '0')}`);
  if (r.status === 201) seats++;
}
console.log(`  ${seats} seats claimed`);

// ---- attendance -----------------------------------------------------
let marks = 0;
for (const moduleCode of ['SWE302', 'WEB303', 'SWE303']) {
  for (let d = 1; d <= 10; d++) {
    const ses = await post(`${S.attendance}/attendance/sessions`, {
      moduleCode, date: `2026-11-${String(d).padStart(2, '0')}`, lecturer: 'karma.l',
    });
    if (ses.status !== 201) continue;
    const entries = STUDENTS.map((studentId) => ({
      studentId,
      // One student is deliberately kept below the threshold so the alert
      // path has something to fire on.
      present: studentId === '02240337' && moduleCode === 'SWE302' ? d > 7 : Math.random() > 0.05,
    }));
    const r = await post(`${S.attendance}/attendance/sessions/${ses.body.id}/marks`, { marks: entries });
    if (r.status === 201) marks += entries.length;
  }
}
console.log(`  ${marks} attendance marks recorded`);

// One medical report waiting for the administration (synthetic: no real file).
const med = await post(`${S.attendance}/attendance/medical`,
  { studentId: '02240201', documentId: 'SYNTHETIC-MEDICAL-1', from: '2026-11-03', to: '2026-11-05', note: 'Synthetic example' });
console.log(`  ${med.status === 201 ? 1 : 0} medical report waiting for review`);

// ---- library --------------------------------------------------------
let loans = 0;
const titles = await (await fetch(`${S.library}/library/titles`, { headers: { 'x-user-id': 'system:seed', 'x-user-roles': 'system' } })).json();
for (const [i, t] of titles.entries()) {
  const r = await post(`${S.library}/library/loans`, { titleId: t.id }, STUDENTS[i % STUDENTS.length]);
  if (r.status === 201) loans++;
}
console.log(`  ${loans} library loans issued`);

console.log(`\nDone. ${created + readings + seats + marks + loans} records created.`);
console.log(`Open ${localUrl('api-gateway')} or run 'npm run demo'.`);
