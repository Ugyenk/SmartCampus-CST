// THE DEMONSTRATION SCRIPT
//
//   npm run demo
//
// Runs the whole platform end to end and narrates what is happening, so the
// demonstration does not depend on anyone typing correctly under pressure.
// Every number printed is read back from a running service — nothing here is
// hard-coded for the sake of a nice output.
//
// Seven acts, about four minutes:
//   1  the platform is up                     — discovery, 20 services
//   2  a request without a token is refused   — security at the edge
//   3  a fault becomes a work order by itself — asynchronous messaging
//   4  200 students, 40 seats                 — the concurrency guarantee
//   5  a leaking tap is noticed               — polyglot services, events
//   6  a student is warned in time            — events across domains
//   7  the report nobody can produce today    — analytics from events

import { localUrl } from './shared/config.js';
import { syntheticRegistration } from './synthetic.js';

const GATEWAY = process.env.GATEWAY_URL || localUrl('api-gateway');
const REGISTRY = process.env.REGISTRY_URL || localUrl('service-registry');
const DIRECT = {
  faults: localUrl('fault-reporting'),
  workOrders: localUrl('work-orders'),
  enrolment: localUrl('enrolment'),
  attendance: localUrl('attendance'),
  meters: localUrl('utilities-metering'),
  analytics: localUrl('analytics'),
  notification: localUrl('notification'),
};

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  ok: (s) => `\x1b[32m${s}\x1b[0m`,
  bad: (s) => `\x1b[31m${s}\x1b[0m`,
  blue: (s) => `\x1b[36m${s}\x1b[0m`,
};

let act = 0;
function heading(title, why) {
  console.log(`\n${C.bold(`──  ${++act}. ${title}`)}`);
  console.log(`${C.dim(`    ${why}`)}\n`);
}
const line = (s = '') => console.log(`    ${s}`);
const pause = (ms = 900) => new Promise((r) => setTimeout(r, ms));

async function call(url, { method = 'GET', body, token, user } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  // Calls straight to a service (not through the gateway) act as the platform.
  if (!url.startsWith(GATEWAY)) { headers['x-user-id'] = user ?? 'system:demo'; headers['x-user-roles'] = 'system'; }
  else if (user) headers['x-user-id'] = user;
  const res = await fetch(url, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// ---------------------------------------------------------------------

console.log(C.bold('\nSmartCampus CST — end-to-end demonstration'));
console.log(C.dim('Every figure below is read back from a running service.'));

// --- 1 ---------------------------------------------------------------
heading('The platform is running', 'Twenty services, discovered rather than configured.');
{
  const { body: services } = await call(`${REGISTRY}/services`);
  line(`${C.ok(services.length)} services have announced themselves to the registry.`);

  const { SERVICES } = await import('./manifest.js');
  const langs = {};
  for (const s of SERVICES) langs[s.lang] = (langs[s.lang] ?? 0) + 1;
  line(`${langs.node} in Node.js, ${langs.python} in Python — each chosen for its service's workload.`);
  line(C.dim('    The gateway holds no service addresses. It asks the registry for every call.'));
}
await pause();

// --- 2 ---------------------------------------------------------------
heading('A request without a token is refused', 'Authentication happens at the gateway, before any service is reached.');
{
  const anon = await call(`${GATEWAY}/api/work-orders`);
  line(`GET /api/work-orders with no token  ->  ${C.bad(anon.status)} ${anon.body?.error ?? ''}`);

  const login = await call(`${GATEWAY}/api/auth/login`, {
    method: 'POST', body: { username: 'dorji.m', password: 'maint123' },
  });
  var token = login.body.token;
  line(`Signed in as ${C.blue(login.body.user.name)} (${login.body.user.roles.join(', ')}).`);

  const authed = await call(`${GATEWAY}/api/work-orders`, { token });
  line(`The same request with a token       ->  ${C.ok(authed.status)} OK`);
}
await pause();

// --- 3 ---------------------------------------------------------------
heading('A fault becomes a work order by itself', 'Fault Reporting publishes an event. It never calls Work Orders.');
{
  const fault = await call(`${DIRECT.faults}/faults`, {
    method: 'POST', user: '02240101',
    body: {
      category: 'electrical', block: 'HA', room: 'HA-204',
      description: 'The ceiling fan has stopped and the switch is warm to the touch.',
    },
  });
  line(`Student reports a fault             ->  ${C.ok(fault.body.id)}  priority ${fault.body.priority}`);
  line(C.dim('    fault-reporting publishes fault.reported and is finished.'));
  await pause(1400);

  const { body: orders } = await call(`${DIRECT.workOrders}/work-orders`);
  const wo = orders.find((o) => o.faultId === fault.body.id);
  if (!wo) { line(C.bad('No work order appeared — is the bus running?')); }
  else {
    line(`Work Orders received it             ->  ${C.ok(wo.id)}  SLA ${new Date(wo.slaDueAt).toLocaleString()}`);
    line(C.dim('    Nobody called Work Orders. It subscribed, and the bus delivered.'));

    await call(`${DIRECT.workOrders}/work-orders/${wo.id}/assign`, {
      method: 'PATCH', body: { assignee: 'dorji.m' },
    });
    line(`Assigned to maintenance             ->  ASSIGNED`);
    await pause(900);
    const { body: outbox } = await call(`${DIRECT.notification}/notifications?to=dorji.m`);
    line(`Notification raised                 ->  ${C.ok(outbox.length ? outbox[0].subject : 'none')}`);

    // An illegal move is refused by the state machine, not by the caller.
    const illegal = await call(`${DIRECT.workOrders}/work-orders/${wo.id}/status`, {
      method: 'PATCH', body: { status: 'CLOSED' },
    });
    line(`ASSIGNED -> CLOSED (not allowed)    ->  ${C.bad(illegal.status)} ${illegal.body?.error}`);

    await call(`${DIRECT.workOrders}/work-orders/${wo.id}/status`, { method: 'PATCH', body: { status: 'IN_PROGRESS' } });
    const done = await call(`${DIRECT.workOrders}/work-orders/${wo.id}/status`, {
      method: 'PATCH', body: { status: 'RESOLVED', note: 'Capacitor replaced' },
    });
    line(`Repaired and closed                 ->  ${C.ok('RESOLVED')} in ${done.body.resolutionHours.toFixed(3)} hours`);
  }
}
await pause();

// --- 4 ---------------------------------------------------------------
heading('200 students, 40 seats', 'The acceptance criterion of the whole project.');
{
  const OFFERING = 'ELEC-IT-A';
  const before = await call(`${DIRECT.enrolment}/offerings/${OFFERING}/seats`);
  const capacity = before.body.capacity;
  const taken = before.body.taken;
  // Seeding may already have filled some seats, so the number that can still
  // succeed is what is left — not the capacity. The invariant being tested is
  // that the offering ends up exactly full and nothing errors.
  const available = capacity - taken;
  line(`${OFFERING}: ${capacity} seats, ${taken} already taken, ${C.bold(available)} still available.`);
  line(C.dim('    Firing 200 claims simultaneously — every one in flight before any completes.'));

  const started = Date.now();
  const results = await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      call(`${DIRECT.enrolment}/enrolments`, {
        method: 'POST', user: `demo-student-${String(i).padStart(3, '0')}`,
        body: { offeringId: OFFERING, registration: syntheticRegistration(i) },
      })
    )
  );
  const confirmed = results.filter((r) => r.status === 201).length;
  const refused = results.filter((r) => r.status === 409).length;
  const errors = results.filter((r) => r.status !== 201 && r.status !== 409).length;
  const after = await call(`${DIRECT.enrolment}/offerings/${OFFERING}/seats`);

  const mark = (actual, expected) => (actual === expected ? C.ok(actual) : C.bad(actual));
  line('');
  line(`  confirmed  ${mark(confirmed, available)}   (must be exactly ${available} — the seats that were left)`);
  line(`  refused    ${C.blue(refused)}   clean 409, and every one waitlisted`);
  line(`  errors     ${mark(errors, 0)}   (must be zero — no timeouts, no 500s)`);
  line(`  seats now  ${mark(after.body.taken, capacity)}   exactly full, never over`);
  line(`  waitlist   ${C.blue(after.body.waitlisted)}`);
  line(C.dim(`    ${Date.now() - started} ms for 200 requests.`));
  line(C.dim('    Remove the lock and the first two numbers stop adding up — intermittently.'));
}
await pause();

// --- 5 ---------------------------------------------------------------
heading('A leaking tap is noticed in days, not a quarter', 'A Python service publishes; a Node service and another Python service both react.');
{
  await call(`${DIRECT.meters}/meters/WATR-HA/readings`, { method: 'POST', body: { value: 29000, readBy: 'caretaker-1' } });
  line('Normal daily reading submitted.');
  const spike = await call(`${DIRECT.meters}/meters/WATR-HA/readings`, {
    method: 'POST', body: { value: 36000, readBy: 'caretaker-1' },
  });
  line(`Next reading                        ->  consumption ${C.bad(spike.body.consumption)} litres`);
  if (spike.body.anomaly) {
    line(`Compared against the rolling baseline -> ${C.bad('anomaly')}, utility.anomaly published`);
  }
  await pause(1200);
  const { body: outbox } = await call(`${DIRECT.notification}/notifications?to=estate`);
  line(`Estate section notified             ->  ${C.ok(outbox.length ? outbox[0].subject : 'none')}`);
  line(C.dim('    utilities-metering is Python, notification is Node. Neither knows the other exists.'));
}
await pause();

// --- 6 ---------------------------------------------------------------
heading('A student is warned while it still matters', 'Attendance publishes a fact. Who acts on it is not attendance\'s problem.');
{
  const sid = '02240337';
  let thresholdEvents = 0;
  for (let i = 1; i <= 8; i++) {
    const ses = await call(`${DIRECT.attendance}/attendance/sessions`, {
      method: 'POST', body: { moduleCode: 'WEB303', date: `2026-11-${String(i).padStart(2, '0')}`, lecturer: 'karma.l' },
    });
    await call(`${DIRECT.attendance}/attendance/sessions/${ses.body.id}/marks`, {
      method: 'POST', body: { marks: [{ studentId: sid, present: i > 5 }] },
    });
  }
  const summary = await call(`${DIRECT.attendance}/attendance/students/${sid}/summary`);
  const web = summary.body.modules.find((m) => m.moduleCode === 'WEB303');
  line(`${sid} in WEB303: ${web.attended} of ${web.held} sessions = ${C.bad(web.percentage + '%')}`);
  line(`Below the ${summary.body.threshold}% needed to sit the examination.`);
  await pause(1000);
  const { body: outbox } = await call(`${DIRECT.notification}/notifications?to=${sid}`);
  const { body: journalNow } = await call(`${REGISTRY}/events`);
  thresholdEvents = journalNow.filter(
    (e) => e.type === 'attendance.below_threshold' && e.payload?.studentId === sid
  ).length;
  const forThis = outbox.filter((n) => n.subject?.includes('WEB303'));
  line(`Student warned                      ->  ${C.ok(forThis.length ? forThis[0].subject : 'none')}`);
  line(`Events published / messages sent    ->  ${C.blue(thresholdEvents)} / ${C.ok(forThis.length)}`);
  line(C.dim('    The event repeats on every mark below the line. One message, because the'));
  line(C.dim('    subscriber deduplicates on a key — at-least-once delivery made safe.'));
}
await pause();

// --- 7 ---------------------------------------------------------------
heading('The report the College cannot produce today', 'Analytics owns no source data. Every figure is built from events.');
{
  const { body: d } = await call(`${DIRECT.analytics}/analytics/dashboard`);
  line(`Built from ${C.blue(d.eventsProcessed)} events, with no cross-service database join.`);
  line('');
  line(`  faults reported        ${d.faults.faultsReported}`);
  line(`  repairs completed      ${d.faults.faultsResolved}`);
  // Everything in this demonstration happened within seconds, so hours round
  // to zero. Showing minutes is more honest than printing "0 hours".
  const mtr = d.faults.meanResolutionHours;
  line(`  mean time to repair    ${
    mtr == null ? '—'
      : mtr >= 1 ? `${mtr} hours`
      : mtr * 60 >= 1 ? `${(mtr * 60).toFixed(1)} minutes`
      : `${(mtr * 3600).toFixed(1)} seconds  (everything in this demo was repaired at once)`
  }`);
  line(`  within SLA             ${d.faults.slaCompliancePercent ?? '—'}%`);
  line(`  below attendance line  ${d.attendance.atRisk.length}   (90%, or 80% with a medical report)`);
  line(`  abnormal meter readings ${d.utilities.anomalyCount}`);
  line('');
  line(C.dim('    Four domains in one report. None of them share a database.'));
}

// ---------------------------------------------------------------------
const { body: journal } = await call(`${REGISTRY}/events`);
console.log(`\n${C.bold('──  Summary')}\n`);
line(`${C.ok(journal.length)} events moved through the bus during this demonstration.`);
line(`Open ${C.blue(GATEWAY)} to see the same data in the web client.`);
console.log('');
