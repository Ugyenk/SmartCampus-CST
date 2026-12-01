// WORK ORDERS  (Facilities)  — Tier 1
//
// Consumes fault.reported and turns it into trackable maintenance work: a
// state machine with an SLA deadline derived from the priority class.
//
// This is the service that makes "how long does a repair take" answerable,
// because every transition is timestamped.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, conflict } from '../../shared/errors.js';
import { requireRole, MAINTENANCE } from '../../shared/roles.js';
import { publish, EVENTS } from '../../shared/events.js';

export const STATES = ['NEW', 'ASSIGNED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED', 'CANCELLED'];

// Only these moves are legal. Anything else is a 409, not a silent write.
const TRANSITIONS = {
  NEW: ['ASSIGNED', 'CANCELLED'],
  ASSIGNED: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['RESOLVED', 'CANCELLED'],
  RESOLVED: ['CLOSED'],
  CLOSED: [],
  CANCELLED: [],
};

/** Hours allowed before the order is overdue. */
export const SLA_HOURS = { HIGH: 24, MEDIUM: 72, LOW: 168 };

export function build() {
  return createService({
    name: 'work-orders',
    domain: 'Facilities',
    subscribes: [EVENTS.FAULT_REPORTED],

    routes({ app, store, log }) {
      const orders = store.collection('orders');

      app.get('/work-orders', wrap(async (req, res) => {
        const { status, assignee, overdue } = req.query;
        const now = Date.now();
        const rows = orders.find((o) =>
          (!status || o.status === status) &&
          (!assignee || o.assignee === assignee) &&
          (overdue !== 'true' || (new Date(o.slaDueAt).getTime() < now && !['RESOLVED', 'CLOSED'].includes(o.status)))
        );
        rows.sort((a, b) => a.slaDueAt.localeCompare(b.slaDueAt));
        res.json(rows);
      }));

      app.get('/work-orders/overdue', wrap(async (_req, res) => {
        const now = Date.now();
        res.json(orders.find((o) =>
          new Date(o.slaDueAt).getTime() < now && !['RESOLVED', 'CLOSED', 'CANCELLED'].includes(o.status)
        ));
      }));

      app.get('/work-orders/:id', wrap(async (req, res) => {
        const order = orders.findById(req.params.id);
        if (!order) throw notFound('Work order');
        res.json(order);
      }));

      app.patch('/work-orders/:id/assign', wrap(async (req, res) => {
        requireRole(req, MAINTENANCE, 'assign work orders');
        const order = orders.findById(req.params.id);
        if (!order) throw notFound('Work order');
        const { assignee } = req.body ?? {};
        if (!assignee) throw badRequest('assignee is required');
        if (!TRANSITIONS[order.status].includes('ASSIGNED')) {
          throw conflict(`Cannot assign an order in state ${order.status}`, 'ILLEGAL_TRANSITION');
        }
        const updated = orders.update(order.id, {
          assignee, status: 'ASSIGNED', assignedAt: new Date().toISOString(),
          history: [...order.history, { at: new Date().toISOString(), to: 'ASSIGNED', assignee }],
        });
        res.json(updated);

        await publish(EVENTS.WORKORDER_ASSIGNED, {
          workOrderId: updated.id, faultId: updated.faultId, assignee,
          priority: updated.priority, slaDueAt: updated.slaDueAt,
        }, log);
        await publish(EVENTS.WORKORDER_STATUS_CHANGED, {
          workOrderId: updated.id, faultId: updated.faultId, status: 'ASSIGNED', assignee, note: null,
        }, log);
      }));

      app.patch('/work-orders/:id/status', wrap(async (req, res) => {
        requireRole(req, MAINTENANCE, 'change work orders');
        const order = orders.findById(req.params.id);
        if (!order) throw notFound('Work order');
        const { status, note } = req.body ?? {};
        if (!STATES.includes(status)) throw badRequest(`status must be one of: ${STATES.join(', ')}`);
        if (!TRANSITIONS[order.status].includes(status)) {
          throw conflict(
            `Cannot move from ${order.status} to ${status}. Allowed: ${TRANSITIONS[order.status].join(', ') || 'none'}`,
            'ILLEGAL_TRANSITION'
          );
        }
        const at = new Date().toISOString();
        const patch = { status, history: [...order.history, { at, to: status, note: note ?? null }] };
        if (status === 'RESOLVED') {
          patch.resolvedAt = at;
          patch.resolutionHours = (Date.parse(at) - Date.parse(order.createdAt)) / 3_600_000;
        }
        const updated = orders.update(order.id, patch);
        res.json(updated);

        // Every step, so the student who reported the fault can follow it.
        await publish(EVENTS.WORKORDER_STATUS_CHANGED, {
          workOrderId: updated.id, faultId: updated.faultId, status,
          assignee: updated.assignee ?? null, note: note ?? null,
        }, log);

        if (status === 'RESOLVED') {
          await publish(EVENTS.WORKORDER_RESOLVED, {
            workOrderId: updated.id, faultId: updated.faultId,
            resolutionHours: updated.resolutionHours,
            withinSla: Date.parse(at) <= Date.parse(updated.slaDueAt),
          }, log);
        }
      }));

      // Called by the overdue-sweep function. Deliberately idempotent: a cron
      // platform guarantees at-least-once delivery, so the second call for the
      // same order must not raise a second escalation.
      app.post('/work-orders/:id/flag-overdue', wrap(async (req, res) => {
        requireRole(req, MAINTENANCE, 'flag work orders');
        const order = orders.findById(req.params.id);
        if (!order) throw notFound('Work order');
        if (order.overdueFlaggedAt) {
          throw conflict('This order has already been flagged overdue', 'ALREADY_FLAGGED');
        }
        if (Date.parse(order.slaDueAt) > Date.now() || ['RESOLVED', 'CLOSED', 'CANCELLED'].includes(order.status)) {
          throw conflict('This order is not overdue', 'NOT_OVERDUE');
        }
        const hoursLate = (Date.now() - Date.parse(order.slaDueAt)) / 3_600_000;
        const updated = orders.update(order.id, {
          overdueFlaggedAt: new Date().toISOString(),
          hoursLate: Number(hoursLate.toFixed(2)),
        });
        res.json(updated);
        await publish(EVENTS.WORKORDER_OVERDUE, {
          workOrderId: order.id, faultId: order.faultId, priority: order.priority,
          assignee: order.assignee ?? null, slaDueAt: order.slaDueAt,
          hoursLate: Number(hoursLate.toFixed(2)),
        }, log);
      }));

      app.get('/work-orders/stats/summary', wrap(async (_req, res) => {
        const all = orders.find({}, { limit: 10_000 });
        const resolved = all.filter((o) => o.resolutionHours != null);
        const mean = resolved.length
          ? resolved.reduce((s, o) => s + o.resolutionHours, 0) / resolved.length
          : null;
        res.json({
          total: all.length,
          open: all.filter((o) => !['RESOLVED', 'CLOSED', 'CANCELLED'].includes(o.status)).length,
          resolved: resolved.length,
          meanResolutionHours: mean == null ? null : Number(mean.toFixed(2)),
          withinSla: resolved.filter((o) => Date.parse(o.resolvedAt) <= Date.parse(o.slaDueAt)).length,
        });
      }));
    },

    /** A fault was reported somewhere in the system. Create the work order. */
    onEvent(event, { store, log }) {
      if (event.type !== EVENTS.FAULT_REPORTED) return;
      const orders = store.collection('orders');
      const p = event.payload ?? {};
      if (orders.findOne({ faultId: p.faultId })) return; // idempotent: events can arrive twice

      const hours = SLA_HOURS[p.priority] ?? SLA_HOURS.LOW;
      const createdAt = new Date().toISOString();
      const order = orders.insert({
        id: orders.nextId('WO'),
        faultId: p.faultId,
        title: `${p.category} — ${p.block}${p.room ? ' ' + p.room : ''}`,
        description: p.description,
        block: p.block,
        priority: p.priority ?? 'LOW',
        status: 'NEW',
        assignee: null,
        createdAt,
        slaHours: hours,
        slaDueAt: new Date(Date.parse(createdAt) + hours * 3_600_000).toISOString(),
        history: [{ at: createdAt, to: 'NEW' }],
      });
      log.info('work order created from fault', { workOrderId: order.id, faultId: p.faultId, slaDueAt: order.slaDueAt });
      publish(EVENTS.WORKORDER_CREATED, { workOrderId: order.id, faultId: order.faultId, priority: order.priority }, log);
    },
  });
}
