// CAMPUS SERVICES — the screens added for hostel, library, mess, events,
// feedback, attendance marking, the inbox and student records.
//
// Before these screens existed, none of these services checked who was
// calling: any signed-in student could publish menus, delete events, read
// every complaint, allocate rooms, return other people's books or mark
// attendance. Each rule below is tested for who is refused as well as who is
// allowed. Two outright bugs are pinned too (mess POST crash, wastage route).
//
// Real HTTP against real services. All data is synthetic.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build as buildMess } from '../src/services/mess/index.js';
import { build as buildEvents } from '../src/services/events/index.js';
import { build as buildFeedback } from '../src/services/feedback/index.js';
import { build as buildHostel } from '../src/services/hostel-allocation/index.js';
import { build as buildLibrary } from '../src/services/library-loans/index.js';
import { build as buildAttendance } from '../src/services/attendance/index.js';
import { build as buildProfile } from '../src/services/student-profile/index.js';
import { build as buildNotification } from '../src/services/notification/index.js';

const running = [];
const URL = {};
before(async () => {
  for (const [key, build, port] of [
    ['mess', buildMess, 19793], ['events', buildEvents, 19795], ['feedback', buildFeedback, 19797],
    ['hostel', buildHostel, 19792], ['library', buildLibrary, 19794], ['attendance', buildAttendance, 19791],
    ['profile', buildProfile, 19788], ['notify', buildNotification, 19782],
  ]) {
    const svc = build();
    URL[key] = (await svc.start({ port, register: false })).url;
    running.push(svc);
  }
});
after(async () => { for (const s of running) await s.stop(); });

// Callers, as the gateway would describe them.
const STUDENT = { 'x-user-id': 'USR-s1', 'x-username': 'stu.one', 'x-student-id': '02249101', 'x-user-roles': 'student' };
const OTHER = { 'x-user-id': 'USR-s2', 'x-username': 'stu.two', 'x-student-id': '02249102', 'x-user-roles': 'student' };
const LECTURER = { 'x-user-id': 'USR-l1', 'x-username': 'lect.one', 'x-user-roles': 'lecturer' };
const STAFF = { 'x-user-id': 'USR-a1', 'x-username': 'office', 'x-user-roles': 'admin-staff' };

async function call(base, method, path, who, body) {
  const res = await fetch(`${base}${path}`, {
    method, headers: { 'content-type': 'application/json', ...(who ?? {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// ---- mess -----------------------------------------------------------------

test('mess: publishing a menu works (it used to crash every time) — staff only', async () => {
  const menu = { date: '2026-12-02', meal: 'lunch', items: ['Red rice', 'Ema datshi'], cateredFor: 400, served: 360 };
  assert.equal((await call(URL.mess, 'POST', '/mess', STUDENT, menu)).status, 403);
  const made = await call(URL.mess, 'POST', '/mess', STAFF, menu);
  assert.equal(made.status, 201, 'was 500: the dishes list shadowed the collection');
  assert.deepEqual(made.body.items, ['Red rice', 'Ema datshi']);
});

test('mess: the wastage report is reachable (it was swallowed by /mess/:id)', async () => {
  const res = await call(URL.mess, 'GET', '/mess/wastage', STAFF);
  assert.equal(res.status, 200);
  assert.ok(typeof res.body.uneatenPortions === 'number');
});

// ---- events -----------------------------------------------------------------

// Event dates are relative to now: a fixed date would make these tests fail
// on the day it passes, because an event must start in the future.
const inDays = (n) => new Date(Date.now() + n * 864e5).toISOString();
const listed = async (who = STUDENT) => (await call(URL.events, 'GET', '/events', who)).body.map((e) => e.id);

test('events: staff publish straight away; a student\'s proposal waits for approval', async () => {
  const official = await call(URL.events, 'POST', '/events', STAFF, { title: 'Coding Night', club: 'Coding Club', startsAt: inDays(9), capacity: 2 });
  assert.equal(official.status, 201);
  assert.equal(official.body.status, 'APPROVED');
  assert.equal(official.body.kind, 'official');

  const proposal = await call(URL.events, 'POST', '/events', STUDENT, { title: 'Friendly futsal', startsAt: inDays(5), capacity: 10 });
  assert.equal(proposal.status, 201);
  assert.equal(proposal.body.status, 'PENDING');
  assert.equal(proposal.body.organiser.id, 'USR-s1', 'the organiser is recorded from the token, not the request');
  assert.ok((await listed()).includes(official.body.id));
  assert.equal((await listed(OTHER)).includes(proposal.body.id), false, 'nobody sees a proposal before approval');
  assert.equal((await call(URL.events, 'GET', `/events/${proposal.body.id}`, OTHER)).status, 404);
  assert.equal((await call(URL.events, 'GET', `/events/${proposal.body.id}`, STUDENT)).status, 200, 'the organiser can see their own');
  assert.equal((await call(URL.events, 'POST', `/events/${proposal.body.id}/register`, OTHER)).status, 404, 'no sign-ups before approval');
});

test('events: only staff approve — not the organiser, not a lecturer — and the decision is final', async () => {
  const p = (await call(URL.events, 'POST', '/events', STUDENT, { title: 'Chess meet', startsAt: inDays(6), capacity: 8 })).body;
  for (const who of [STUDENT, OTHER, LECTURER]) {
    assert.equal((await call(URL.events, 'POST', `/events/${p.id}/review`, who, { decision: 'APPROVED' })).status, 403);
  }
  assert.equal((await call(URL.events, 'POST', `/events/${p.id}/review`, STAFF, { decision: 'REJECTED' })).status, 400, 'a rejection needs a reason');
  const ok = await call(URL.events, 'POST', `/events/${p.id}/review`, STAFF, { decision: 'APPROVED' });
  assert.equal(ok.status, 200);
  assert.ok((await listed(OTHER)).includes(p.id), 'approved events are visible to everyone');
  assert.equal((await call(URL.events, 'POST', `/events/${p.id}/review`, STAFF, { decision: 'REJECTED', reason: 'x' })).status, 409);
});

test('events: an organiser who edits an approved event sends it back for approval', async () => {
  const p = (await call(URL.events, 'POST', '/events', STUDENT, { title: 'Study group', startsAt: inDays(4), capacity: 6 })).body;
  await call(URL.events, 'POST', `/events/${p.id}/review`, STAFF, { decision: 'APPROVED' });
  assert.equal((await call(URL.events, 'PATCH', `/events/${p.id}`, OTHER, { title: 'Hijacked' })).status, 403, 'not someone else\'s');
  const edited = await call(URL.events, 'PATCH', `/events/${p.id}`, STUDENT, { title: 'Something else entirely' });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.status, 'PENDING');
  assert.equal((await listed(OTHER)).includes(p.id), false, 'the edited version is not shown until it is checked again');
});

test('events: a student\'s proposal is limited — future date, 1–50 places, sane lengths, 3 waiting at once', async () => {
  const bad = (body) => call(URL.events, 'POST', '/events', OTHER, { title: 'Match', startsAt: inDays(3), capacity: 10, ...body });
  assert.equal((await bad({ startsAt: inDays(-1) })).body.error, 'EVENT_IN_PAST');
  assert.equal((await bad({ capacity: 0 })).body.error, 'INVALID_CAPACITY', 'no open invitation to the whole campus');
  assert.equal((await bad({ capacity: 51 })).body.error, 'INVALID_CAPACITY');
  assert.equal((await bad({ title: 'x'.repeat(81) })).status, 400);
  assert.equal((await bad({ title: 'ab' })).status, 400);
  for (let i = 0; i < 3; i++) assert.equal((await bad({ title: `Match ${i}` })).status, 201);
  const fourth = await bad({ title: 'Match 4' });
  assert.equal(fourth.status, 409);
  assert.equal(fourth.body.error, 'TOO_MANY_PENDING');
  assert.equal((await call(URL.events, 'POST', '/events', STAFF, { title: 'Convocation', club: 'Office', startsAt: inDays(30), capacity: 0 })).status, 201,
    'staff are not limited the same way');
});

test('events: cancelling or taking down keeps the record; only the organiser or staff may', async () => {
  const p = (await call(URL.events, 'POST', '/events', STUDENT, { title: 'Hike to the ridge', startsAt: inDays(8), capacity: 12 })).body;
  await call(URL.events, 'POST', `/events/${p.id}/review`, STAFF, { decision: 'APPROVED' });
  assert.equal((await call(URL.events, 'DELETE', `/events/${p.id}`, OTHER)).status, 403);
  assert.equal((await call(URL.events, 'DELETE', `/events/${p.id}`, STAFF, { reason: 'Weather warning' })).status, 204);
  const kept = await call(URL.events, 'GET', `/events/${p.id}`, STAFF);
  assert.equal(kept.status, 200, 'nothing is erased');
  assert.equal(kept.body.status, 'REMOVED');
  assert.equal(kept.body.closedReason, 'Weather warning');
  assert.equal((await listed(OTHER)).includes(p.id), false);
});

test('events: anyone can report an event once; staff see the reports', async () => {
  const ev = (await call(URL.events, 'POST', '/events', STAFF, { title: 'Open mic', club: 'Music Club', startsAt: inDays(10), capacity: 40 })).body;
  assert.equal((await call(URL.events, 'POST', `/events/${ev.id}/report`, OTHER, { reason: 'Offensive title' })).status, 201);
  assert.equal((await call(URL.events, 'POST', `/events/${ev.id}/report`, OTHER, { reason: 'Again' })).status, 200, 'a repeat changes nothing');
  assert.equal((await call(URL.events, 'GET', `/events/${ev.id}`, OTHER)).body.reportCount, 1);
  assert.equal((await call(URL.events, 'GET', '/events/reported', OTHER)).status, 403);
  const reported = (await call(URL.events, 'GET', '/events/reported', STAFF)).body;
  assert.ok(reported.some((e) => e.id === ev.id));
  assert.equal((await call(URL.events, 'GET', `/events/${ev.id}/reports`, STAFF)).body[0].reason, 'Offensive title');
});

test('events: a student registers themselves — and cannot register someone else', async () => {
  const ev = (await call(URL.events, 'POST', '/events', STAFF, { title: 'Quiz', club: 'Quiz Club', startsAt: inDays(11), capacity: 5 })).body;
  const r = await call(URL.events, 'POST', `/events/${ev.id}/register`, STUDENT, { studentId: 'USR-s2' });
  assert.equal(r.status, 201);
  assert.equal(r.body.studentId, 'USR-s1', 'a student-supplied studentId is ignored');
  const mine = await call(URL.events, 'GET', '/events/mine', STUDENT);
  assert.ok(mine.body.includes(ev.id));
  assert.equal((await call(URL.events, 'GET', '/events/mine', OTHER)).body.includes(ev.id), false);
});

// ---- feedback ---------------------------------------------------------------

test('feedback: a student sees only their own; staff see all and respond', async () => {
  const mine = await call(URL.feedback, 'POST', '/feedback', STUDENT, { category: 'mess', subject: 'Tea', body: 'Tea runs out at 7.' });
  await call(URL.feedback, 'POST', '/feedback', OTHER, { category: 'hostel', subject: 'Wi-Fi', body: 'Slow in HB.' });
  assert.equal((await call(URL.feedback, 'GET', '/feedback', STUDENT)).status, 403, 'cannot read everyone\'s');
  const own = (await call(URL.feedback, 'GET', '/feedback?mine=true', STUDENT)).body;
  assert.ok(own.length >= 1 && own.every((f) => f.submittedBy === 'USR-s1'));
  assert.equal((await call(URL.feedback, 'GET', `/feedback/${mine.body.id}`, OTHER)).status, 403);
  const answered = await call(URL.feedback, 'PATCH', `/feedback/${mine.body.id}/status`, STAFF, { status: 'RESOLVED', response: 'Extra urn added.' });
  assert.equal(answered.body.status, 'RESOLVED');
  assert.equal((await call(URL.feedback, 'PATCH', `/feedback/${mine.body.id}/status`, STUDENT, { status: 'CLOSED' })).status, 403);
});

test('feedback: an anonymous submission is never linked back to the student', async () => {
  const anon = await call(URL.feedback, 'POST', '/feedback', STUDENT, { category: 'other', subject: 'Private', body: 'A concern.', anonymous: true });
  assert.equal(anon.body.submittedBy, null);
  const own = (await call(URL.feedback, 'GET', '/feedback?mine=true', STUDENT)).body;
  assert.ok(!own.some((f) => f.id === anon.body.id));
});

// ---- hostel ----------------------------------------------------------------

test('hostel: only staff allocate; a student sees only their own room', async () => {
  const req = { studentId: '02249101', gender: 'female', year: 2, preferredBlock: 'HD' };
  assert.equal((await call(URL.hostel, 'POST', '/hostel/allocations', STUDENT, req)).status, 403);
  const a = await call(URL.hostel, 'POST', '/hostel/allocations', STAFF, req);
  assert.equal(a.status, 201);
  assert.equal(a.body.block, 'HD', 'preferred girls\' hostel honoured');
  await call(URL.hostel, 'POST', '/hostel/allocations', STAFF, { studentId: '02249102', gender: 'male', year: 1 });

  const own = (await call(URL.hostel, 'GET', '/hostel/allocations', STUDENT)).body;
  assert.equal(own.length, 1);
  assert.equal(own[0].studentId, '02249101');
  assert.ok(own[0].room, 'the room number is included');
  assert.ok((await call(URL.hostel, 'GET', '/hostel/allocations', STAFF)).body.length >= 2);
});

// ---- library ---------------------------------------------------------------

test('library: borrow for yourself; nobody else can return it; staff add titles', async () => {
  assert.equal((await call(URL.library, 'POST', '/library/titles', STUDENT, { title: 'X', author: 'Y' })).status, 403);
  const t = (await call(URL.library, 'POST', '/library/titles', STAFF, { title: 'Distributed Systems', author: 'van Steen', copies: 1 })).body;
  const loan = await call(URL.library, 'POST', '/library/loans', STUDENT, { titleId: t.id, borrower: 'someone.else' });
  assert.equal(loan.status, 201);
  assert.equal(loan.body.borrower, 'stu.one', 'borrowed under the caller, not the body');
  assert.equal((await call(URL.library, 'POST', `/library/loans/${loan.body.id}/return`, OTHER)).status, 403);
  assert.ok((await call(URL.library, 'GET', '/library/loans', OTHER)).body.every((l) => l.borrower === 'stu.two'));
  assert.equal((await call(URL.library, 'POST', `/library/loans/${loan.body.id}/return`, STUDENT)).status, 200);
  assert.equal((await call(URL.library, 'GET', '/library/loans/overdue', STUDENT)).status, 403);
});

// ---- attendance ------------------------------------------------------------

test('attendance: a lecturer marks; a student cannot, and sees only their own summary', async () => {
  const s = { moduleCode: 'SWE302', date: '2026-12-01' };
  assert.equal((await call(URL.attendance, 'POST', '/attendance/sessions', STUDENT, s)).status, 403);
  const ses = (await call(URL.attendance, 'POST', '/attendance/sessions', LECTURER, s)).body;
  assert.equal(ses.lecturer, 'lect.one');
  const marked = await call(URL.attendance, 'POST', `/attendance/sessions/${ses.id}/marks`, LECTURER,
    { marks: [{ studentId: '02249101', present: true }, { studentId: '02249102', present: false }] });
  assert.equal(marked.body.recorded, 2);

  assert.equal((await call(URL.attendance, 'GET', '/attendance/students/02249101/summary', STUDENT)).status, 200);
  assert.equal((await call(URL.attendance, 'GET', '/attendance/students/02249102/summary', STUDENT)).status, 403,
    'one student must not read another\'s attendance');
  assert.equal((await call(URL.attendance, 'GET', '/attendance/students/02249102/summary', LECTURER)).status, 200);
});

// 17 of 20 classes = 85%: below the normal 90%, above the medical 80%. The
// one figure that shows the two rules apart.
async function attendSeventeenOfTwenty(studentId, moduleCode) {
  for (let d = 1; d <= 20; d++) {
    const ses = (await call(URL.attendance, 'POST', '/attendance/sessions', LECTURER, { moduleCode, date: `2026-10-${String(d).padStart(2, '0')}` })).body;
    await call(URL.attendance, 'POST', `/attendance/sessions/${ses.id}/marks`, LECTURER, { marks: [{ studentId, present: d > 3 }] });
  }
}
const MED_STUDENT = { 'x-user-id': 'USR-s9', 'x-username': 'stu.nine', 'x-student-id': '02249109', 'x-user-roles': 'student' };
const moduleRow = async (who, sid, code) =>
  (await call(URL.attendance, 'GET', `/attendance/students/${sid}/summary`, who)).body.modules.find((m) => m.moduleCode === code);

test('attendance: 90% is required; 85% is below the line', async () => {
  await attendSeventeenOfTwenty('02249109', 'ITM301');
  const m = await moduleRow(MED_STUDENT, '02249109', 'ITM301');
  assert.equal(m.percentage, 85);
  assert.equal(m.threshold, 90);
  assert.equal(m.atRisk, true);
  assert.ok((await call(URL.attendance, 'GET', '/attendance/at-risk', LECTURER)).body
    .some((r) => r.studentId === '02249109' && r.moduleCode === 'ITM301' && r.threshold === 90));
});

test('attendance: an accepted medical report lowers the line to 80% — only staff can accept it', async () => {
  const sent = await call(URL.attendance, 'POST', '/attendance/medical', MED_STUDENT, { documentId: 'MEDIA-1', moduleCode: 'ITM301', from: '2026-10-01', to: '2026-10-03' });
  assert.equal(sent.status, 201);
  assert.equal(sent.body.studentId, '02249109', 'filed under the caller\'s own student number');
  assert.equal((await call(URL.attendance, 'POST', '/attendance/medical', MED_STUDENT, { documentId: 'MEDIA-2', moduleCode: 'ITM301' })).status, 409,
    'one report waiting per module at a time');
  assert.equal((await moduleRow(MED_STUDENT, '02249109', 'ITM301')).threshold, 90, 'submitting alone changes nothing');

  for (const who of [MED_STUDENT, LECTURER]) {
    assert.equal((await call(URL.attendance, 'POST', `/attendance/medical/${sent.body.id}/review`, who, { decision: 'APPROVED' })).status, 403);
  }
  assert.equal((await call(URL.attendance, 'POST', `/attendance/medical/${sent.body.id}/review`, STAFF, { decision: 'APPROVED' })).status, 200);
  const m = await moduleRow(MED_STUDENT, '02249109', 'ITM301');
  assert.equal(m.threshold, 80);
  assert.equal(m.medical, true);
  assert.equal(m.atRisk, false, '85% clears the 80% line');
  assert.equal((await call(URL.attendance, 'GET', '/attendance/at-risk', LECTURER)).body
    .some((r) => r.studentId === '02249109' && r.moduleCode === 'ITM301'), false);
  assert.equal((await call(URL.attendance, 'POST', `/attendance/medical/${sent.body.id}/review`, STAFF, { decision: 'REJECTED', reason: 'x' })).status, 409,
    'a decision is final');
});

test('attendance: a report covers only the module it names, unless it names none', async () => {
  await attendSeventeenOfTwenty('02249109', 'ITM302');
  assert.equal((await moduleRow(MED_STUDENT, '02249109', 'ITM302')).threshold, 90, 'the ITM301 report does not cover ITM302');
  const all = (await call(URL.attendance, 'POST', '/attendance/medical', MED_STUDENT, { documentId: 'MEDIA-3' })).body;
  await call(URL.attendance, 'POST', `/attendance/medical/${all.id}/review`, STAFF, { decision: 'APPROVED' });
  assert.equal((await moduleRow(MED_STUDENT, '02249109', 'ITM302')).threshold, 80);
});

test('attendance: a rejected report changes nothing, needs a reason, and the document stays private', async () => {
  const sid = '02249101';
  await attendSeventeenOfTwenty(sid, 'ITM303');
  const r = (await call(URL.attendance, 'POST', '/attendance/medical', STUDENT, { documentId: 'MEDIA-4', moduleCode: 'ITM303', note: 'Fever' })).body;
  assert.equal((await call(URL.attendance, 'POST', `/attendance/medical/${r.id}/review`, STAFF, { decision: 'REJECTED' })).status, 400);
  assert.equal((await call(URL.attendance, 'POST', `/attendance/medical/${r.id}/review`, STAFF, { decision: 'REJECTED', reason: 'Not signed by a doctor' })).status, 200);
  assert.equal((await moduleRow(STUDENT, sid, 'ITM303')).threshold, 90);

  const asLecturer = (await call(URL.attendance, 'GET', '/attendance/medical', LECTURER)).body.find((m) => m.id === r.id);
  assert.equal(asLecturer.status, 'REJECTED', 'a lecturer sees the outcome');
  assert.equal(asLecturer.documentId, undefined, 'but not the medical document');
  assert.equal(asLecturer.note, undefined, 'nor the note');
  assert.equal((await call(URL.attendance, 'GET', '/attendance/medical', STAFF)).body.find((m) => m.id === r.id).documentId, 'MEDIA-4');
  const others = (await call(URL.attendance, 'GET', '/attendance/medical', OTHER)).body;
  assert.equal(others.some((m) => m.id === r.id), false, 'one student never sees another\'s');
  assert.equal((await call(URL.attendance, 'POST', '/attendance/medical', LECTURER, { documentId: 'MEDIA-5' })).status, 403,
    'a report is filed by a student (or by staff on their behalf)');
});

// ---- student records ----------------------------------------------------------

test('student-profile: a sign-up creates the record, once, however often the event arrives', async () => {
  const event = { id: 'evt-reg-1', type: 'user.registered',
    payload: { userId: 'USR-new', username: 'new.one', name: 'New Student', studentId: '02249555', roles: ['student'] } };
  for (let i = 0; i < 3; i++) await call(URL.profile, 'POST', '/events/inbox', null, event);
  await call(URL.profile, 'POST', '/events/inbox', null,
    { id: 'evt-reg-2', type: 'user.registered', payload: { userId: 'USR-staff', username: 'office2', name: 'Office', studentId: null, roles: ['admin-staff'] } });
  await new Promise((r) => setTimeout(r, 80));

  const all = (await call(URL.profile, 'GET', '/students', STAFF)).body;
  assert.equal(all.filter((s) => s.studentId === '02249555').length, 1, 'three deliveries, one record');
  assert.ok(!all.some((s) => s.username === 'office2'), 'staff accounts get no student record');
  assert.equal((await call(URL.profile, 'GET', '/students', STUDENT)).status, 403, 'students cannot list the class');
});

// ---- inbox ----------------------------------------------------------------

test('inbox: you see messages addressed to your account, username or student number — and nobody else\'s', async () => {
  for (const to of ['USR-s1', 'stu.one', '02249101', 'stu.two']) {
    await call(URL.notify, 'POST', '/notifications', STAFF, { to, subject: `for ${to}`, body: '.' });
  }
  const mine = (await call(URL.notify, 'GET', '/notifications/mine', STUDENT)).body;
  assert.equal(mine.length, 3);
  assert.ok(!mine.some((n) => n.to === 'stu.two'));
  const read = await call(URL.notify, 'PATCH', `/notifications/${mine[0].id}/read`, STUDENT);
  assert.ok(read.body.readAt);
  assert.equal((await call(URL.notify, 'PATCH', `/notifications/${mine[0].id}/read`, OTHER)).status, 403);
  assert.equal((await call(URL.notify, 'GET', '/notifications', STUDENT)).status, 403, 'only staff see the whole outbox');
  assert.equal((await call(URL.notify, 'POST', '/notifications', STUDENT, { to: 'x', subject: 'spam' })).status, 403);
});

test('inbox: the reporter hears about each repair step once; anonymous reports tell nobody', async () => {
  const ME = { 'x-user-id': 'USR-f7', 'x-username': 'stu.seven', 'x-student-id': '02249107', 'x-user-roles': 'student' };
  const step = (status, n) => ({ id: `evt-fsc-${status}-${n}`, type: 'fault.status.changed',
    payload: { faultId: 'FLT-0900', status, note: 'Repair work has started', reportedBy: 'USR-f7', category: 'plumbing', block: 'HE' } });
  for (let n = 0; n < 3; n++) await call(URL.notify, 'POST', '/events/inbox', null, step('IN_PROGRESS', n));
  await call(URL.notify, 'POST', '/events/inbox', null, step('RESOLVED', 0));
  await call(URL.notify, 'POST', '/events/inbox', null, { id: 'evt-fsc-anon', type: 'fault.status.changed',
    payload: { faultId: 'FLT-0901', status: 'RESOLVED', reportedBy: 'anonymous' } });
  await new Promise((r) => setTimeout(r, 60));
  const mine = (await call(URL.notify, 'GET', '/notifications/mine', ME)).body;
  assert.equal(mine.filter((n) => n.subject.includes('FLT-0900')).length, 2, 'one message per step, however often it is delivered');
  const outbox = (await call(URL.notify, 'GET', '/notifications', STAFF)).body;
  assert.equal(outbox.some((n) => n.subject.includes('FLT-0901')), false);
});
