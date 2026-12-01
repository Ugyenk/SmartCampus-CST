// WEEKLY DIGEST — cron, Monday 06:00
//
// The report the Estates Officer and the Dean currently cannot get: how long
// repairs took last week, which block is consuming the most, how many students
// are at risk on attendance.
//
// Why a function: once a week, for a few seconds. It is also read-only — it
// asks the analytics service for figures analytics has already computed and
// formats them. Nothing here owns data.

const ANALYTICS = process.env.ANALYTICS_URL || `http://127.0.0.1:${8096 + (Number(process.env.PORT_OFFSET) || 0)}`;
const NOTIFICATION = process.env.NOTIFICATION_URL || `http://127.0.0.1:${8082 + (Number(process.env.PORT_OFFSET) || 0)}`;
// Internal caller: the "system" role, which no sign-in token can carry.
const SYSTEM = { 'x-user-id': 'system:weekly-digest', 'x-user-roles': 'system' };

const RECIPIENTS = (process.env.DIGEST_RECIPIENTS || 'estates-officer,dean-academic,warden-hostel-a')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

export async function handle(event = {}) {
  const dryRun = event.dryRun === true;

  let dashboard;
  try {
    const res = await fetch(`${ANALYTICS}/analytics/dashboard`, { headers: SYSTEM });
    if (!res.ok) throw new Error(`analytics -> ${res.status}`);
    dashboard = await res.json();
  } catch (err) {
    return { function: 'weekly-digest', failed: true, reason: err.message };
  }

  const body = format(dashboard);
  const weekOf = new Date().toISOString().slice(0, 10);

  if (dryRun) {
    return { function: 'weekly-digest', dryRun: true, weekOf, recipients: RECIPIENTS, body };
  }

  const sent = [];
  for (const to of RECIPIENTS) {
    try {
      const res = await fetch(`${NOTIFICATION}/notifications`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...SYSTEM },
        body: JSON.stringify({
          to, channel: 'email',
          subject: `SmartCampus weekly digest — week of ${weekOf}`,
          body,
          idempotencyKey: `weekly-digest:${to}:${weekOf}`,
        }),
      });
      if (res.ok) sent.push(to);
    } catch {
      // A failed send is reported, not retried here: the cron platform will
      // run the function again and the idempotency key makes that safe.
    }
  }

  return { function: 'weekly-digest', weekOf, sent, attempted: RECIPIENTS.length, body };
}

function format(d) {
  const f = d.faults ?? {};
  const u = d.utilities ?? {};
  const a = d.attendance ?? {};
  const lines = [];

  lines.push('FACILITIES');
  lines.push(`  Faults reported        ${f.faultsReported ?? 0}`);
  lines.push(`  Repairs completed      ${f.faultsResolved ?? 0}`);
  lines.push(`  Mean time to repair    ${f.meanResolutionHours ?? '—'} hours`);
  lines.push(`  Within SLA             ${f.slaCompliancePercent ?? '—'}%`);
  for (const [block, count] of Object.entries(f.byBlock ?? {})) {
    lines.push(`    ${block.padEnd(20)} ${count} reported`);
  }

  lines.push('');
  lines.push('UTILITIES');
  for (const [block, kinds] of Object.entries(u.byBlock ?? {})) {
    const parts = Object.entries(kinds).map(([kind, total]) => `${total} ${kind}`);
    lines.push(`  ${block.padEnd(22)} ${parts.join(', ')}`);
  }
  if (u.anomalyCount) {
    lines.push(`  ${u.anomalyCount} abnormal reading(s) flagged for inspection:`);
    for (const an of (u.anomalies ?? []).slice(-5)) {
      lines.push(`    ${an.block} ${an.kind}: ${an.value} vs baseline ${an.baseline} (+${an.deviationPercent}%)`);
    }
  }

  lines.push('');
  lines.push('ACADEMIC');
  lines.push(`  Mean attendance        ${a.meanAttendance ?? '—'}%`);
  lines.push(`  Below ${a.threshold ?? 75}% threshold    ${(a.atRisk ?? []).length} student(s)`);
  for (const r of (a.atRisk ?? []).slice(0, 10)) {
    lines.push(`    ${r.studentId} — ${r.moduleCode} at ${r.percentage}%`);
  }

  lines.push('');
  lines.push(`Generated ${d.generatedAt} from ${d.eventsProcessed} events.`);
  return lines.join('\n');
}

export default handle;
