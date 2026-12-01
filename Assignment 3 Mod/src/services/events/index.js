// EVENTS AND CLUBS  (Campus Life)
//
// Club events with capacity. Metadata varies wildly between a coding
// competition and a cultural evening, which is why this is a document store.
//
// Anyone signed in may propose an event (a friendly football match, a study
// group). Staff events are published straight away and marked official.
// Everyone else's wait for a staff member to approve them, so nothing reaches
// the whole campus unchecked:
//
//   PENDING ──approve──► APPROVED ──organiser edits──► PENDING (checked again)
//      │                    │
//      └──reject──► REJECTED    ├─ organiser cancels ──► CANCELLED
//                           └─ staff remove ─────► REMOVED
//
// Nothing is ever erased: a cancelled or removed event keeps its record, who
// did it and why. Any student can report an approved event; staff see the
// reports and decide.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, conflict, forbidden } from '../../shared/errors.js';
import { requireRole, requireUser, hasRole, callerId, callerUsername, STAFF } from '../../shared/roles.js';
import { publish, EVENTS } from '../../shared/events.js';

export const LIMITS = {
  title: 80, club: 80, venue: 80, description: 1000,
  studentCapacity: 50,   // a student-organised event is a small gathering
  staffCapacity: 5000,
  pendingPerOrganiser: 3, // proposals waiting for review, per person
  reportReason: 300,
};

// Records made before moderation existed have no status: they were all staff events.
const statusOf = (ev) => ev.status ?? 'APPROVED';
const isOrganiser = (req, ev) => Boolean(ev.organiser?.id) && ev.organiser.id === callerId(req);
const canSee = (req, ev) => statusOf(ev) === 'APPROVED' || hasRole(req, STAFF) || isOrganiser(req, ev);

/** Checks the editable fields. Returns the clean values; throws 400 on the first problem. */
function validate(input, { staff, existing }) {
  const v = { ...existing, ...input };
  const text = (field, required) => {
    const value = v[field] == null ? '' : String(v[field]).trim();
    if (required && !value) throw badRequest(`${field} is required`, 'INVALID_EVENT');
    if (value.length > LIMITS[field]) throw badRequest(`${field} is longer than ${LIMITS[field]} characters`, 'INVALID_EVENT');
    return value || null;
  };
  const title = text('title', true);
  if (title.length < 3) throw badRequest('title must be at least 3 characters', 'INVALID_EVENT');
  const club = text('club', staff) ?? 'Student-organised';
  const venue = text('venue', false);
  const description = text('description', false);

  const at = Date.parse(v.startsAt);
  if (!v.startsAt || Number.isNaN(at)) throw badRequest('startsAt must be a date and time', 'INVALID_EVENT');
  if (at <= Date.now()) throw badRequest('An event must start in the future', 'EVENT_IN_PAST');

  const capacity = Number(v.capacity ?? 0);
  const max = staff ? LIMITS.staffCapacity : LIMITS.studentCapacity;
  if (!Number.isInteger(capacity) || capacity < 0 || capacity > max) {
    throw badRequest(`capacity must be a whole number from ${staff ? 0 : 1} to ${max}`, 'INVALID_CAPACITY');
  }
  // An open-ended invitation to the whole campus is a staff decision.
  if (!staff && capacity === 0) throw badRequest(`Give a number of places (at most ${max})`, 'INVALID_CAPACITY');
  if (existing && capacity !== 0 && capacity < (existing.registered ?? 0)) {
    throw badRequest(`${existing.registered} people are already registered; capacity cannot go below that`, 'INVALID_CAPACITY');
  }
  return { title, club, venue, description, startsAt: new Date(at).toISOString(), capacity };
}

export function build() {
  return createService({
    name: 'events',
    domain: 'Campus Life',
    routes({ app, store, log }) {
      const items = store.collection('events');
      const regs = store.collection('registrations');
      const reports = store.collection('reports');

      /**
       * Approved events, for everyone. Two more views:
       *   ?organised=mine        the caller's own proposals, in every state
       *   ?status=PENDING etc.   any state — staff only (the review queue)
       */
      app.get('/events', wrap(async (req, res) => {
        const { club, status, organised } = req.query;
        let rows;
        if (organised === 'mine') {
          const who = requireUser(req);
          rows = items.find((ev) => ev.organiser?.id === who, { limit: 10_000 });
        } else if (status && status !== 'APPROVED') {
          requireRole(req, STAFF, 'see events that are not published');
          rows = items.find((ev) => status === 'ALL' || statusOf(ev) === status, { limit: 10_000 });
        } else {
          rows = items.find((ev) => statusOf(ev) === 'APPROVED', { limit: 10_000 });
        }
        if (club) rows = rows.filter((ev) => ev.club === club);
        rows.sort((a, b) => String(a.startsAt).localeCompare(String(b.startsAt)));
        res.json(rows);
      }));

      /** The events the caller has signed up for. Before /events/:id on purpose. */
      app.get('/events/mine', wrap(async (req, res) => {
        const who = requireUser(req);
        res.json(regs.find({ studentId: who }, { limit: 10_000 }).map((r) => r.eventId));
      }));

      /** Approved events that someone has reported — staff only. Before /events/:id. */
      app.get('/events/reported', wrap(async (req, res) => {
        requireRole(req, STAFF, 'see reported events');
        res.json(items.find((ev) => statusOf(ev) === 'APPROVED' && (ev.reportCount ?? 0) > 0, { limit: 10_000 })
          .sort((a, b) => b.reportCount - a.reportCount));
      }));

      /** Who is coming — staff, or the person organising it. */
      app.get('/events/:id/registrations', wrap(async (req, res) => {
        requireUser(req);
        const ev = items.findById(req.params.id);
        if (!ev) throw notFound('Event');
        if (!hasRole(req, STAFF) && !isOrganiser(req, ev)) throw forbidden('Only staff or the organiser may see who registered');
        res.json(regs.find({ eventId: ev.id }, { limit: 10_000 }));
      }));

      /** Why an event was reported — staff only. */
      app.get('/events/:id/reports', wrap(async (req, res) => {
        requireRole(req, STAFF, 'see reports');
        res.json(reports.find({ eventId: req.params.id }, { limit: 10_000 }));
      }));

      // Unpublished events are invisible (404, not 403) to everyone but staff
      // and the organiser: a refusal would confirm the event exists.
      app.get('/events/:id', wrap(async (req, res) => {
        const ev = items.findById(req.params.id);
        if (!ev || !canSee(req, ev)) throw notFound('Event');
        res.json(ev);
      }));

      app.post('/events', wrap(async (req, res) => {
        const who = requireUser(req);
        const staff = hasRole(req, STAFF);
        const clean = validate(req.body ?? {}, { staff });
        const details = req.body?.details && typeof req.body.details === 'object' ? req.body.details : {};

        // The count and the insert happen together, so four proposals sent at
        // once cannot all slip under a limit of three.
        const outcome = await items.atomic(() => {
          if (!staff) {
            const waiting = items.find((ev) => ev.organiser?.id === who && statusOf(ev) === 'PENDING', { limit: 100 }).length;
            if (waiting >= LIMITS.pendingPerOrganiser) return { kind: 'LIMIT' };
          }
          return {
            kind: 'OK',
            row: items.insert({
              id: items.nextId('EVT'), ...clean, details,
              registered: 0, reportCount: 0,
              kind: staff ? 'official' : 'student',
              status: staff ? 'APPROVED' : 'PENDING',
              organiser: { id: who, username: callerUsername(req) },
            }),
          };
        });
        if (outcome.kind === 'LIMIT') {
          throw conflict(`You already have ${LIMITS.pendingPerOrganiser} events waiting for approval. Wait for one to be reviewed.`, 'TOO_MANY_PENDING');
        }
        log.info('event created', { id: outcome.row.id, status: outcome.row.status });
        res.status(201).json(outcome.row);
      }));

      // Staff may edit anything. An organiser may edit their own event, but an
      // edit sends it back for approval: otherwise an approved "football match"
      // could be rewritten into anything after it was checked.
      app.patch('/events/:id', wrap(async (req, res) => {
        requireUser(req);
        const ev = items.findById(req.params.id);
        if (!ev) throw notFound('Event');
        const staff = hasRole(req, STAFF);
        if (!staff && !isOrganiser(req, ev)) throw forbidden('Only the organiser or staff may edit this event');
        if (['CANCELLED', 'REMOVED'].includes(statusOf(ev))) throw conflict('This event is no longer active', 'EVENT_CLOSED');

        const editable = ['title', 'club', 'startsAt', 'venue', 'capacity', 'description'];
        const input = Object.fromEntries(editable.filter((f) => f in (req.body ?? {})).map((f) => [f, req.body[f]]));
        const clean = validate(input, { staff: staff || ev.kind === 'official', existing: ev });
        const patch = { ...clean, updatedBy: callerUsername(req) ?? callerId(req) };
        if (!staff && ev.kind !== 'official') patch.status = 'PENDING';
        res.json(items.update(ev.id, patch));
      }));

      /** Approve or reject a proposal. Staff only. */
      app.post('/events/:id/review', wrap(async (req, res) => {
        requireRole(req, STAFF, 'approve events');
        const { decision, reason } = req.body ?? {};
        if (!['APPROVED', 'REJECTED'].includes(decision)) throw badRequest('decision must be APPROVED or REJECTED');
        const why = String(reason ?? '').trim();
        if (decision === 'REJECTED' && !why) throw badRequest('Give the organiser a reason for the rejection');

        const ev = items.findById(req.params.id);
        if (!ev) throw notFound('Event');
        if (statusOf(ev) !== 'PENDING') throw conflict(`This event is ${statusOf(ev).toLowerCase()}, not waiting for review`, 'NOT_PENDING');

        const review = { decision, reason: why || null, by: callerUsername(req) ?? callerId(req), at: new Date().toISOString() };
        const history = [...(ev.reviews ?? []), review];
        const updated = items.update(ev.id, { status: decision, review, reviews: history });
        res.json(updated);

        await publish(EVENTS.CAMPUS_EVENT_REVIEWED, {
          eventId: ev.id, reviewId: `${ev.id}#${history.length}`, title: ev.title, decision,
          reason: review.reason, organiserId: ev.organiser?.id ?? null, organiserUsername: ev.organiser?.username ?? null,
        }, log);
      }));

      // Never erased. The organiser cancels their own; staff remove anyone's,
      // with a reason the organiser is told.
      app.delete('/events/:id', wrap(async (req, res) => {
        requireUser(req);
        const ev = items.findById(req.params.id);
        if (!ev) throw notFound('Event');
        const staff = hasRole(req, STAFF);
        const own = isOrganiser(req, ev);
        if (!staff && !own) throw forbidden('Only the organiser or staff may cancel this event');
        if (['CANCELLED', 'REMOVED'].includes(statusOf(ev))) return res.status(204).end(); // already gone

        const status = own ? 'CANCELLED' : 'REMOVED';
        const reason = String(req.body?.reason ?? req.query.reason ?? '').trim() || null;
        items.update(ev.id, { status, closedBy: callerUsername(req) ?? callerId(req), closedAt: new Date().toISOString(), closedReason: reason });
        res.status(204).end();

        if (status === 'REMOVED' && ev.kind === 'student') {
          await publish(EVENTS.CAMPUS_EVENT_REVIEWED, {
            eventId: ev.id, reviewId: `${ev.id}#removed`, title: ev.title, decision: 'REMOVED',
            reason, organiserId: ev.organiser?.id ?? null, organiserUsername: ev.organiser?.username ?? null,
          }, log);
        }
      }));

      /** Flag an event as inappropriate. Once per person; repeating it changes nothing. */
      app.post('/events/:id/report', wrap(async (req, res) => {
        const who = requireUser(req);
        const reason = String(req.body?.reason ?? '').trim();
        if (reason.length < 3) throw badRequest('Say briefly what is wrong with this event');
        if (reason.length > LIMITS.reportReason) throw badRequest(`Keep the reason under ${LIMITS.reportReason} characters`);
        const outcome = await items.atomic(() => {
          const ev = items.findById(req.params.id);
          if (!ev || statusOf(ev) !== 'APPROVED') return { kind: 'NOT_FOUND' };
          const existing = reports.findOne({ eventId: ev.id, reportedBy: who });
          if (existing) return { kind: 'ALREADY', report: existing };
          const report = reports.insert({ eventId: ev.id, reportedBy: who, username: callerUsername(req), reason });
          items.update(ev.id, { reportCount: (ev.reportCount ?? 0) + 1 });
          return { kind: 'OK', report };
        });
        if (outcome.kind === 'NOT_FOUND') throw notFound('Event');
        res.status(outcome.kind === 'OK' ? 201 : 200).json(outcome.report);
      }));

      // Capacity here has the same race as a seat claim, so it uses the same guard.
      app.post('/events/:id/register', wrap(async (req, res) => {
        // You register yourself; only staff may register someone else.
        const self = requireUser(req);
        const who = hasRole(req, STAFF) && req.body?.studentId ? req.body.studentId : self;
        const outcome = await items.atomic(() => {
          const ev = items.findById(req.params.id);
          if (!ev || statusOf(ev) !== 'APPROVED') return { kind: 'NOT_FOUND' };
          if (regs.findOne({ eventId: ev.id, studentId: who })) return { kind: 'DUPLICATE' };
          if (ev.capacity > 0 && ev.registered >= ev.capacity) return { kind: 'FULL', ev };
          const reg = regs.insert({ eventId: ev.id, studentId: who, username: callerUsername(req) });
          items.update(ev.id, { registered: ev.registered + 1 });
          return { kind: 'OK', reg };
        });
        if (outcome.kind === 'NOT_FOUND') throw notFound('Event');
        if (outcome.kind === 'DUPLICATE') throw conflict('Already registered', 'ALREADY_REGISTERED');
        if (outcome.kind === 'FULL') throw conflict(`Event is full (${outcome.ev.capacity} places)`, 'EVENT_FULL');
        res.status(201).json(outcome.reg);
      }));
    },

    seed({ store, demo }) {
      const items = store.collection('events');
      const official = { kind: 'official', status: 'APPROVED', registered: 0, reportCount: 0, organiser: { id: null, username: 'office' } };
      const a = (doc) => items.insert({ id: items.nextId('EVT'), ...official, details: {}, ...doc });
      a({ title: 'Inter-college Hackathon', club: 'Coding Club', startsAt: '2027-03-05T09:00:00Z', venue: 'IT Lab 1', capacity: 60, details: { teamSize: 4 } });
      a({ title: 'Losar Cultural Evening', club: 'Cultural Club', startsAt: '2027-02-18T17:00:00Z', venue: 'Auditorium', capacity: 300 });
      if (!demo) return;
      // One proposal waiting, so the review queue has something in it.
      items.insert({
        id: items.nextId('EVT'), title: 'Friendly futsal: RKA vs HB', club: 'Student-organised',
        startsAt: '2027-03-12T10:30:00Z', venue: 'Futsal ground', capacity: 20, description: 'Five-a-side, all welcome to watch.',
        details: {}, registered: 0, reportCount: 0, kind: 'student', status: 'PENDING',
        organiser: { id: null, username: 'sonam' },
      });
    },
  });
}
