// OVERDUE SWEEP — cron, hourly
//
// Finds every work order that has passed its SLA and every library loan past
// its due date, and raises the events that make somebody responsible for them.
//
// This is the clearest case for a function rather than a service: it runs for
// about a second, then has nothing to do for an hour. A container idling for
// the other 59 minutes buys nothing.
//
// The sweep is idempotent. If it runs twice in the same hour, the services it
// calls refuse to flag the same record twice, so no duplicate notification
// goes out. That matters because a cron platform guarantees *at least* once,
// never exactly once.

const WORK_ORDERS = process.env.WORK_ORDERS_URL || `http://127.0.0.1:${8084 + (Number(process.env.PORT_OFFSET) || 0)}`;
const LIBRARY = process.env.LIBRARY_URL || `http://127.0.0.1:${8094 + (Number(process.env.PORT_OFFSET) || 0)}`;
// Internal caller: the "system" role, which no sign-in token can carry.
const SYSTEM = { 'x-user-id': 'system:overdue-sweep', 'x-user-roles': 'system' };

async function getJson(url) {
  const res = await fetch(url, { headers: SYSTEM });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...SYSTEM },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

export async function handle(event = {}) {
  const startedAt = Date.now();
  const dryRun = event.dryRun === true;
  const result = { workOrdersFlagged: [], loansFlagged: [], errors: [] };

  // --- work orders past their SLA -------------------------------------
  try {
    const overdue = await getJson(`${WORK_ORDERS}/work-orders/overdue`);
    for (const wo of overdue) {
      if (dryRun) {
        result.workOrdersFlagged.push(wo.id);
        continue;
      }
      // The service decides whether this is new information. A second call
      // for the same order returns 409 and we simply skip it.
      const res = await postJson(`${WORK_ORDERS}/work-orders/${wo.id}/flag-overdue`);
      if (res.status === 200 || res.status === 201) result.workOrdersFlagged.push(wo.id);
    }
  } catch (err) {
    result.errors.push(`work-orders: ${err.message}`);
  }

  // --- library loans past their due date -------------------------------
  try {
    const overdue = await getJson(`${LIBRARY}/library/loans/overdue`);
    for (const loan of overdue) {
      if (dryRun) {
        result.loansFlagged.push(loan.id);
        continue;
      }
      const res = await postJson(`${LIBRARY}/library/loans/${loan.id}/flag-overdue`);
      if (res.status === 200 || res.status === 201) result.loansFlagged.push(loan.id);
    }
  } catch (err) {
    result.errors.push(`library: ${err.message}`);
  }

  return {
    function: 'overdue-sweep',
    ranAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    dryRun,
    workOrdersFlagged: result.workOrdersFlagged.length,
    loansFlagged: result.loansFlagged.length,
    ids: { workOrders: result.workOrdersFlagged, loans: result.loansFlagged },
    errors: result.errors,
  };
}

export default handle;
