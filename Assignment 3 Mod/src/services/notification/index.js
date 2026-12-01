// NOTIFICATION  (Platform)
//
// The only service that talks to the outside world. It subscribes to the
// events other services publish, records a notification and dispatches it.
//
// Delivery is logged rather than emailed: with no SMTP server in the demo
// environment, a recorded and inspectable outbox proves the flow without
// pretending mail was sent. Swapping the dispatch function for nodemailer is
// the only change needed for real email.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, forbidden } from '../../shared/errors.js';
import { requireRole, requireUser, hasRole, callerId, callerUsername, callerStudentId, STAFF } from '../../shared/roles.js';

/** Everything a message may be addressed to for this caller. */
const addressesOf = (req) => [callerId(req), callerUsername(req), callerStudentId(req)].filter(Boolean);
import { EVENTS } from '../../shared/events.js';

const TEMPLATES = {
  [EVENTS.WORKORDER_ASSIGNED]: (p) => ({
    to: p.assignee,
    subject: `Work order ${p.workOrderId} assigned to you`,
    body: `Priority ${p.priority}. Due by ${new Date(p.slaDueAt).toLocaleString()}.`,
  }),
  [EVENTS.WORKORDER_OVERDUE]: (p) => ({
    to: p.assignee ?? 'estate',
    subject: `OVERDUE: work order ${p.workOrderId}`,
    body: `This work order passed its SLA deadline of ${new Date(p.slaDueAt).toLocaleString()}.`,
  }),
  [EVENTS.ENROLMENT_CONFIRMED]: (p) => ({
    to: p.studentId,
    subject: `Enrolment confirmed: ${p.offeringId}`,
    body: `You have a place in ${p.offeringId} for semester ${p.semester ?? 'current'}.`,
  }),
  [EVENTS.ENROLMENT_REVIEWED]: (p) => ({
    to: p.email ?? p.studentId,
    subject: p.decision === 'APPROVED'
      ? `Registration approved: ${p.offeringId}`
      : `Registration not accepted: ${p.offeringId}`,
    body: p.decision === 'APPROVED'
      ? 'Your documents have been checked and your seat is confirmed.'
      : `Your registration was not accepted: ${p.reason}. Your seat has been released.`,
    // One message per registration per decision, however often the event arrives.
    idempotencyKey: `enrolment-review:${p.enrolmentId}:${p.decision}`,
  }),
  [EVENTS.ATTENDANCE_BELOW_THRESHOLD]: (p) => ({
    to: p.studentId,
    subject: `Attendance below threshold in ${p.moduleCode}`,
    body: `Your attendance is ${p.percentage}%, under the ${p.threshold}% requirement.`,
    // Attendance republishes this on every subsequent mark while the student
    // stays below the line, so without a key one student gets a dozen
    // identical emails. Deduplicating belongs here, in the subscriber: the
    // publisher's job is to state the fact, not to guess how often anyone
    // wants to hear it.
    idempotencyKey: `attendance-threshold:${p.studentId}:${p.moduleCode}`,
  }),
  [EVENTS.FAULT_STATUS_CHANGED]: (p) => ({
    // Anonymous and seeded reports have nobody to tell.
    to: p.reportedBy && !['anonymous', 'seed'].includes(p.reportedBy) ? p.reportedBy : null,
    subject: `Your fault report ${p.faultId}: ${String(p.status).toLowerCase().replace(/_/g, ' ')}`,
    body: `${p.note ?? 'Status updated'}. ${p.category ?? ''} fault, ${p.block ?? ''}${p.room ? ' ' + p.room : ''}.`.replace(/\s+\./g, '.'),
    idempotencyKey: `fault-status:${p.faultId}:${p.status}`,
  }),
  [EVENTS.CAMPUS_EVENT_REVIEWED]: (p) => ({
    to: p.organiserUsername ?? p.organiserId,
    subject: p.decision === 'APPROVED' ? `Your event is published: ${p.title}`
      : p.decision === 'REMOVED' ? `Your event was taken down: ${p.title}`
      : `Your event was not approved: ${p.title}`,
    body: p.decision === 'APPROVED' ? 'It is now listed under Campus life → Events and students can register.'
      : `Reason: ${p.reason ?? 'not given'}.${p.decision === 'REJECTED' ? ' You can edit it and it will be checked again.' : ''}`,
    // One message per review, however often the event is delivered.
    idempotencyKey: `campus-event-review:${p.reviewId}`,
  }),
  [EVENTS.MEDICAL_REVIEWED]: (p) => ({
    to: p.studentId,
    subject: p.decision === 'APPROVED' ? 'Medical report accepted' : 'Medical report not accepted',
    body: p.decision === 'APPROVED'
      ? `Your attendance requirement for ${p.moduleCode ?? 'all your modules'} is now ${p.threshold}%.`
      : `Reason: ${p.reason ?? 'not given'}. The ${p.threshold}% requirement still applies.`,
    idempotencyKey: `medical-review:${p.reportId}`,
  }),
  [EVENTS.UTILITY_ANOMALY]: (p) => ({
    to: 'estate',
    subject: `Unusual consumption at meter ${p.meterId}`,
    body: `Reading ${p.value} is ${p.deviationPercent}% above the recent baseline of ${p.baseline}.`,
  }),
  [EVENTS.LOAN_OVERDUE]: (p) => ({
    to: p.borrower,
    subject: `Library loan ${p.loanId} is overdue`,
    body: `This item was due on ${new Date(p.dueAt).toLocaleDateString()}, ${p.daysLate} day(s) ago.`,
  }),
};

export function build() {
  return createService({
    name: 'notification',
    domain: 'Platform',
    subscribes: Object.keys(TEMPLATES),

    routes({ app, store, log }) {
      const outbox = store.collection('outbox');

      // Direct send. The serverless functions use this rather than publishing
      // an event, because they have already decided who should be told what.
      //
      // idempotencyKey is what makes at-least-once delivery safe: a function
      // the platform runs twice produces the same key, and the second call
      // returns the notification the first one created instead of a duplicate.
      // Direct send is for the platform itself (functions, staff tools).
      app.post('/notifications', wrap(async (req, res) => {
        requireRole(req, STAFF, 'send notifications');
        const { to, subject, body, channel = 'email', idempotencyKey = null } = req.body ?? {};
        if (!to) throw badRequest('to is required');
        if (!subject) throw badRequest('subject is required');

        if (idempotencyKey) {
          const existing = outbox.findOne({ idempotencyKey });
          if (existing) return res.status(200).json({ ...existing, deduplicated: true });
        }

        const row = outbox.insert({
          id: outbox.nextId('NTF'),
          eventType: 'direct',
          to, subject, body: body ?? '', channel, idempotencyKey,
          status: 'PENDING', attempts: 0,
        });
        const sent = outbox.update(row.id, {
          status: 'SENT', attempts: 1, sentAt: new Date().toISOString(),
        });
        log.info('notification sent', { to, subject, channel, source: 'direct' });
        res.status(201).json(sent);
      }));

      /** The caller's own inbox: messages addressed to their account, username or student number. */
      app.get('/notifications/mine', wrap(async (req, res) => {
        requireUser(req);
        const mine = new Set(addressesOf(req));
        const rows = outbox.find((n) => mine.has(n.to), { limit: 10_000 });
        rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        res.json(rows);
      }));

      /** Marks one of the caller's messages as read. Repeating it changes nothing. */
      app.patch('/notifications/:id/read', wrap(async (req, res) => {
        requireUser(req);
        const row = outbox.findById(req.params.id);
        if (!row) throw notFound('Notification');
        if (!addressesOf(req).includes(row.to)) throw forbidden('That message is not yours');
        res.json(row.readAt ? row : outbox.update(row.id, { readAt: new Date().toISOString() }));
      }));

      // The whole outbox is an administration view.
      app.get('/notifications', wrap(async (req, res) => {
        requireRole(req, STAFF, 'read all notifications');
        const rows = outbox.find(req.query.to ? { to: req.query.to } : {}, { limit: 200 });
        rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        res.json(rows);
      }));

      app.get('/notifications/:id', wrap(async (req, res) => {
        requireUser(req);
        const row = outbox.findById(req.params.id);
        if (!row) throw notFound('Notification');
        if (!hasRole(req, STAFF) && !addressesOf(req).includes(row.to)) throw forbidden('That message is not yours');
        res.json(row);
      }));

      app.get('/notifications/stats/summary', wrap(async (req, res) => {
        requireRole(req, STAFF, 'see notification statistics');
        const all = outbox.find({}, { limit: 10_000 });
        const byEvent = {};
        for (const n of all) byEvent[n.eventType] = (byEvent[n.eventType] ?? 0) + 1;
        res.json({ total: all.length, sent: all.filter((n) => n.status === 'SENT').length, byEvent });
      }));
    },

    onEvent(event, { store, log }) {
      const template = TEMPLATES[event.type];
      if (!template) return;
      const outbox = store.collection('outbox');
      const message = template(event.payload ?? {});
      if (!message.to) return; // nobody to tell (an anonymous report, for one)

      // Events are delivered at least once, and some are republished on every
      // state change. A template that supplies an idempotency key is saying
      // "one message per key, however many events arrive".
      if (message.idempotencyKey && outbox.findOne({ idempotencyKey: message.idempotencyKey })) {
        log.debug('notification suppressed as duplicate', { key: message.idempotencyKey });
        return;
      }

      const row = outbox.insert({
        id: outbox.nextId('NTF'),
        eventType: event.type,
        to: message.to,
        subject: message.subject,
        body: message.body,
        idempotencyKey: message.idempotencyKey ?? null,
        status: 'PENDING',
        attempts: 0,
      });

      // Dispatch. Retries with backoff would go here; for the demo a single
      // attempt is recorded so the outbox shows the delivery.
      outbox.update(row.id, { status: 'SENT', attempts: 1, sentAt: new Date().toISOString() });
      log.info('notification sent', { to: message.to, subject: message.subject, eventType: event.type });
    },
  });
}
