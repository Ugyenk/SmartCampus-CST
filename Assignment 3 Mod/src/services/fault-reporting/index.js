// FAULT REPORTING  (Facilities)  — Tier 1
//
// The process that today produces no record at all: a student tells someone a
// tap is broken and nothing is written down.
//
// Document-shaped: an electrical fault and a plumbing fault carry different
// details, which is why this service's store is MongoDB in the Docker profile
// rather than a table of mostly-empty columns.
//
// It publishes fault.reported and is then finished. It does not call Work
// Orders directly, so a fault is still recorded when Work Orders is down.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound } from '../../shared/errors.js';
import { publish, EVENTS } from '../../shared/events.js';
import { requireRole, requireUser, hasRole, callerId, callerUsername, MAINTENANCE } from '../../shared/roles.js';

export const CATEGORIES = ['electrical', 'plumbing', 'furniture', 'network', 'structural', 'other'];
export const STATUSES = ['REPORTED', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED', 'CANCELLED'];

// How far along each status is. A fault only ever moves forward: events can
// arrive twice or out of order (an "in progress" after the "resolved"), and
// neither may drag the student's view backwards.
const RANK = { REPORTED: 0, ACKNOWLEDGED: 1, IN_PROGRESS: 2, RESOLVED: 3, CLOSED: 4, CANCELLED: 4 };

// What each work-order state means to the person who reported the fault.
const FROM_WORK_ORDER = {
  ASSIGNED: ['ACKNOWLEDGED', (p) => `A technician${p.assignee ? ` (${p.assignee})` : ''} has been assigned`],
  IN_PROGRESS: ['IN_PROGRESS', () => 'Repair work has started'],
  RESOLVED: ['RESOLVED', () => 'The repair is finished'],
  CLOSED: ['CLOSED', () => 'Closed after the repair was checked'],
  CANCELLED: ['CANCELLED', (p) => `The work order was cancelled${p.note ? `: ${p.note}` : ''}`],
};

/** Students see their own faults; maintenance and staff see everyone's. */
const canSee = (req, fault) => hasRole(req, MAINTENANCE) || (callerId(req) && fault.reportedBy === callerId(req));

/**
 * Moves a fault to a new status and adds a line to its timeline — once.
 * `key` identifies the cause (a work order and its state), so a redelivered
 * event finds its line already there and changes nothing. Returns the
 * updated fault, or null if nothing changed.
 */
function advance(faults, fault, { status, note, key, workOrderId, at }) {
  const history = fault.history ?? [{ at: fault.createdAt, status: 'REPORTED', note: 'Report received' }];
  if (key && history.some((h) => h.key === key)) return null;
  const forward = status && RANK[status] > RANK[fault.status];
  // Stamped with when it happened, not when it arrived, so a late event
  // takes its proper place in the timeline.
  const entry = { at: at ?? new Date().toISOString(), status: status ?? fault.status, note, key: key ?? null };
  const patch = { history: [...history, entry].sort((a, b) => String(a.at).localeCompare(String(b.at))) };
  if (forward) patch.status = status;
  if (status === 'RESOLVED' && forward) patch.resolvedAt = entry.at;
  if (workOrderId) patch.workOrderId = workOrderId;
  return { updated: faults.update(fault.id, patch), moved: forward };
}

// Category decides urgency, which decides the work order's SLA.
const PRIORITY = {
  electrical: 'HIGH', plumbing: 'HIGH', network: 'MEDIUM',
  structural: 'HIGH', furniture: 'LOW', other: 'LOW',
};

/** Tells the person who reported it (the notification service sends the message). */
function announce(fault, note, log) {
  return publish(EVENTS.FAULT_STATUS_CHANGED, {
    faultId: fault.id, status: fault.status, note, reportedBy: fault.reportedBy,
    category: fault.category, block: fault.block, room: fault.room ?? null,
  }, log);
}

export function build() {
  return createService({
    name: 'fault-reporting',
    domain: 'Facilities',
    subscribes: [EVENTS.WORKORDER_CREATED, EVENTS.WORKORDER_STATUS_CHANGED, EVENTS.WORKORDER_RESOLVED],

    routes({ app, store, log }) {
      const faults = store.collection('faults');

      app.post('/faults', wrap(async (req, res) => {
        const { category, block, room, description, photoId, details } = req.body ?? {};
        if (!CATEGORIES.includes(category)) {
          throw badRequest(`category must be one of: ${CATEGORIES.join(', ')}`, 'INVALID_CATEGORY');
        }
        if (!block || !description) throw badRequest('block and description are required');

        const fault = faults.insert({
          id: faults.nextId('FLT'),
          category, block, room: room ?? null,
          description,
          photoId: photoId ?? null,
          // Varies by category — the reason this is a document store.
          details: details ?? {},
          priority: PRIORITY[category],
          status: 'REPORTED',
          reportedBy: req.get('x-user-id') ?? 'anonymous',
          history: [{ at: new Date().toISOString(), status: 'REPORTED', note: 'Report received', key: 'reported' }],
        });

        res.status(201).json(fault);

        // Published after it is persisted, never before.
        await publish(EVENTS.FAULT_REPORTED, {
          faultId: fault.id, category: fault.category, block: fault.block,
          room: fault.room, description: fault.description, priority: fault.priority,
          reportedBy: fault.reportedBy, reportedAt: fault.createdAt,
        }, log);

        if (fault.photoId) {
          await publish(EVENTS.FAULT_PHOTO_UPLOADED, { faultId: fault.id, photoId: fault.photoId }, log);
        }
      }));

      app.get('/faults', wrap(async (req, res) => {
        const who = requireUser(req);
        const { status, block, category, mine } = req.query;
        // ?mine=true is what "My reports" asks for. Anyone who is not
        // maintenance or staff only ever gets their own, asked or not: the
        // list carries room numbers and descriptions.
        const reporter = mine === 'true' || !hasRole(req, MAINTENANCE) ? who : null;
        const rows = faults.find((f) =>
          (!status || f.status === status) &&
          (!block || f.block === block) &&
          (!category || f.category === category) &&
          (!reporter || f.reportedBy === reporter)
        , { limit: 10_000 });
        rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        res.json(rows);
      }));

      // Someone else's fault is "not found" rather than "forbidden", so ids
      // cannot be probed to learn which rooms have reported problems.
      app.get('/faults/:id', wrap(async (req, res) => {
        requireUser(req);
        const fault = faults.findById(req.params.id);
        if (!fault || !canSee(req, fault)) throw notFound('Fault');
        res.json(fault);
      }));

      // A manual correction by maintenance or staff. Normally the status
      // follows the work order on its own; this is for the exceptions, and it
      // is written into the timeline like everything else.
      app.patch('/faults/:id', wrap(async (req, res) => {
        requireRole(req, MAINTENANCE, 'change a fault\'s status');
        const fault = faults.findById(req.params.id);
        if (!fault) throw notFound('Fault');
        const { status, note } = req.body ?? {};
        if (!STATUSES.includes(status)) {
          throw badRequest(`status must be one of: ${STATUSES.join(', ')}`);
        }
        const history = fault.history ?? [];
        const entry = { at: new Date().toISOString(), status, note: note ? String(note).slice(0, 300) : 'Updated by maintenance', by: callerUsername(req) ?? callerId(req), key: null };
        const updated = faults.update(fault.id, { status, history: [...history, entry], ...(status === 'RESOLVED' ? { resolvedAt: entry.at } : {}) });
        res.json(updated);
        if (status !== fault.status) await announce(updated, entry.note, log);
      }));

      // How long faults take to resolve, per block — the metric the College
      // cannot answer today.
      app.get('/faults/stats/summary', wrap(async (_req, res) => {
        const all = faults.find({}, { limit: 10_000 });
        const byStatus = {};
        const byBlock = {};
        for (const f of all) {
          byStatus[f.status] = (byStatus[f.status] ?? 0) + 1;
          byBlock[f.block] = (byBlock[f.block] ?? 0) + 1;
        }
        res.json({ total: all.length, byStatus, byBlock });
      }));
    },

    // Work Orders reports every step of the repair; the student's fault
    // follows it, so "My reports" always says where things stand.
    async onEvent(event, { store, log }) {
      const p = event.payload ?? {};
      const faults = store.collection('faults');
      const fault = p.faultId ? faults.findById(p.faultId) : null;
      if (!fault) return;

      let change = null;
      if (event.type === EVENTS.WORKORDER_CREATED) {
        change = { key: `${p.workOrderId}:NEW`, workOrderId: p.workOrderId, note: `Work order ${p.workOrderId} raised for the maintenance team` };
      } else if (event.type === EVENTS.WORKORDER_STATUS_CHANGED && FROM_WORK_ORDER[p.status]) {
        const [status, describe] = FROM_WORK_ORDER[p.status];
        change = { status, key: `${p.workOrderId}:${p.status}`, workOrderId: p.workOrderId, note: describe(p) };
      } else if (event.type === EVENTS.WORKORDER_RESOLVED) {
        // Older publishers send only this; same key as the status change, so both together count once.
        change = { status: 'RESOLVED', key: `${p.workOrderId}:RESOLVED`, workOrderId: p.workOrderId, note: FROM_WORK_ORDER.RESOLVED[1](p) };
      }
      if (!change) return;
      const out = advance(faults, fault, { ...change, at: event.publishedAt });
      if (!out) return; // already applied: a redelivery
      log.info('fault updated from work order', { faultId: fault.id, workOrderId: p.workOrderId, status: out.updated.status });
      if (out.moved) await announce(out.updated, change.note, log);
    },

    seed({ store, demo }) {
      if (!demo) return; // sample reports are demo data only
      const faults = store.collection('faults');
      faults.insert({
        id: faults.nextId('FLT'), category: 'plumbing', block: 'HA', room: 'HA-112',
        description: 'Tap in the washroom runs continuously', details: { severity: 'leaking' },
        priority: 'HIGH', status: 'REPORTED', reportedBy: 'seed',
      });
      faults.insert({
        id: faults.nextId('FLT'), category: 'electrical', block: 'Academic Block B', room: 'B-204',
        description: 'Two ceiling lights not working', details: { fittings: 2 },
        priority: 'HIGH', status: 'ACKNOWLEDGED', reportedBy: 'seed',
      });
    },
  });
}
