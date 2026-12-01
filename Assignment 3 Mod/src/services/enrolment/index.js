// ENROLMENT AND REGISTRATION  (Academic)  — Tier 1
//
// The hardest correctness problem in the platform. Around 200 students submit
// for a capped elective within the same few minutes, and the seat count must
// never be over-subscribed.
//
// The bug this service exists to avoid:
//
//     const taken = await countEnrolments(offeringId);   // both read 39
//     if (taken < capacity) await insertEnrolment(...);  // both insert  -> 41
//
// Two requests can both read the count before either writes. Nothing throws,
// nothing appears in the logs, and there are 41 students in a 40-seat room.
//
// The fix is to make read-check-write one indivisible step. In the Docker
// profile that is PostgreSQL doing it:
//
//     BEGIN;
//     SELECT seats_taken FROM offering WHERE id = $1 FOR UPDATE;  -- row lock
//     INSERT INTO enrolment ...;
//     UPDATE offering SET seats_taken = seats_taken + 1 WHERE id = $1;
//     COMMIT;
//
// Here the same guarantee comes from collection.atomic(), which serialises the
// critical section. Either way the rule holds: the count is never read outside
// the lock. See docs/adr/0004.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, conflict, forbidden, unauthorised } from '../../shared/errors.js';
import { publish, EVENTS } from '../../shared/events.js';
import { ELECTIVES } from '../../shared/electives.js';
import { validateRegistration, isStaff } from '../../shared/registration.js';

/** Personal details are visible to the student themselves and to staff, nobody else. */
const visibleTo = (req) => (e) =>
  isStaff(req.get('x-user-roles')) || e.studentId === req.get('x-user-id')
    ? e
    : (({ registration, ...rest }) => rest)(e);

export function build() {
  return createService({
    name: 'enrolment',
    domain: 'Academic',

    routes({ app, store, log }) {
      const offerings = store.collection('offerings');
      const enrolments = store.collection('enrolments');
      // Registration details of waitlisted students, so a promoted student's
      // enrolment is as complete as anyone else's.
      const waiting = store.collection('waitlist_details');

      app.get('/offerings', wrap(async (req, res) => {
        const { semester, kind } = req.query;
        res.json(offerings.find((o) =>
          (!semester || o.semester === semester) && (!kind || o.kind === kind)
        ));
      }));

      app.get('/offerings/:id', wrap(async (req, res) => {
        const o = offerings.findById(req.params.id);
        if (!o) throw notFound('Offering');
        res.json(o);
      }));

      app.get('/offerings/:id/seats', wrap(async (req, res) => {
        const o = offerings.findById(req.params.id);
        if (!o) throw notFound('Offering');
        res.json({
          offeringId: o.id, capacity: o.capacity, taken: o.seatsTaken,
          remaining: o.capacity - o.seatsTaken, waitlisted: o.waitlist.length,
        });
      }));

      // ---------------------------------------------------------------
      // The seat claim. Everything that reads or writes the seat count
      // happens inside atomic(); nothing outside it may touch the count.
      // ---------------------------------------------------------------
      app.post('/enrolments', wrap(async (req, res) => {
        const studentId = req.get('x-user-id') || req.body?.studentId;
        await claimSeat(req, res, req.body?.offeringId, studentId);
      }));

      // Public registration from the homepage — no account needed. The student
      // is identified by the email on the form; a signed-in student is still
      // identified by their account, so the seat appears under My registrations.
      app.post('/offerings/:id/registrations', wrap(async (req, res) => {
        const email = String(req.body?.registration?.email ?? '').trim().toLowerCase();
        const studentId = req.get('x-user-id') || (email ? `guest:${email}` : null);
        await claimSeat(req, res, req.params.id, studentId);
      }));

      async function claimSeat(req, res, offeringId, studentId) {
        if (!offeringId) throw badRequest('offeringId is required');
        if (!studentId) throw badRequest('studentId is required');

        // Checked before the lock: a bad form must never hold up the seat claim.
        const { value: registration, errors } = validateRegistration(req.body?.registration);
        if (errors) throw badRequest(`Registration incomplete — ${errors.join('; ')}`, 'INVALID_REGISTRATION');

        const outcome = await offerings.atomic(() => {
          const offering = offerings.findById(offeringId);
          if (!offering) return { kind: 'NOT_FOUND' };
          if (offering.open === false) return { kind: 'CLOSED' };

          // One seat per person per elective — by account, or by email for a
          // registration made without one.
          const already = enrolments.findOne((e) => e.offeringId === offeringId && e.status === 'CONFIRMED' &&
            (e.studentId === studentId || e.registration?.email === registration.email));
          if (already) return { kind: 'DUPLICATE', enrolment: already };

          if (offering.seatsTaken >= offering.capacity) {
            // Full. Offer the waitlist rather than a bare rejection.
            const queued = waiting.findOne((w) => w.offeringId === offeringId && w.registration?.email === registration.email);
            if (!offering.waitlist.includes(studentId) && !queued) {
              offerings.update(offering.id, { waitlist: [...offering.waitlist, studentId] });
              waiting.insert({ offeringId, studentId, registration, waitlistedAt: new Date().toISOString() });
            }
            return { kind: 'FULL', offering };
          }

          const enrolment = enrolments.insert({
            id: enrolments.nextId('ENR'),
            offeringId, studentId, status: 'CONFIRMED',
            moduleCode: offering.moduleCode, semester: offering.semester,
            registration, registeredAt: new Date().toISOString(),
            review: { status: 'PENDING' },
          });
          offerings.update(offering.id, { seatsTaken: offering.seatsTaken + 1 });
          return { kind: 'CONFIRMED', enrolment };
        });

        if (outcome.kind === 'NOT_FOUND') throw notFound('Offering');
        if (outcome.kind === 'CLOSED') throw conflict('Registration for this elective is closed', 'REGISTRATION_CLOSED');
        if (outcome.kind === 'DUPLICATE') {
          throw conflict('You are already enrolled in this offering', 'ALREADY_ENROLLED');
        }
        if (outcome.kind === 'FULL') {
          throw conflict(
            `This offering is full (${outcome.offering.capacity} seats). You have been waitlisted.`,
            'OFFERING_FULL'
          );
        }

        res.status(201).json(outcome.enrolment);
        await publish(EVENTS.ENROLMENT_CONFIRMED, {
          enrolmentId: outcome.enrolment.id, offeringId, studentId,
          moduleCode: outcome.enrolment.moduleCode, semester: outcome.enrolment.semester,
        }, log);
      }

      // ---------------------------------------------------------------
      // Seat release. Withdrawing, an admin rejecting a registration and an
      // admin raising the capacity all free seats; the waitlist rule lives
      // here once. Both helpers must be called INSIDE offerings.atomic().
      // ---------------------------------------------------------------

      /** Moves the first waitlisted student into a free seat. Returns the new enrolment or null. */
      function promoteNext(offering) {
        const [next, ...rest] = offering.waitlist;
        if (!next) return null;
        const details = waiting.findOne({ offeringId: offering.id, studentId: next });
        const promoted = enrolments.insert({
          id: enrolments.nextId('ENR'), offeringId: offering.id, studentId: next,
          status: 'CONFIRMED', moduleCode: offering.moduleCode, semester: offering.semester,
          registration: details?.registration ?? null, registeredAt: new Date().toISOString(),
          review: { status: 'PENDING' }, fromWaitlist: true,
        });
        if (details) waiting.remove(details.id);
        offerings.update(offering.id, { waitlist: rest });
        return promoted;
      }

      /** Frees one confirmed seat; the first waitlisted student takes it if there is one. */
      function releaseSeat(enrolment, changes) {
        enrolments.update(enrolment.id, changes);
        const offering = offerings.findById(enrolment.offeringId);
        if (!offering) return null;
        const promoted = promoteNext(offering);
        if (!promoted) offerings.update(offering.id, { seatsTaken: Math.max(0, offering.seatsTaken - 1) });
        return promoted;
      }

      const announcePromotion = (p) => p && publish(EVENTS.ENROLMENT_CONFIRMED, {
        enrolmentId: p.id, offeringId: p.offeringId, studentId: p.studentId,
        moduleCode: p.moduleCode, semester: p.semester, fromWaitlist: true,
      }, log);

      /** Withdrawing frees a seat. Only the student themselves, or staff, may do it. */
      app.delete('/enrolments/:id', wrap(async (req, res) => {
        const result = await offerings.atomic(() => {
          const enrolment = enrolments.findById(req.params.id);
          if (!enrolment || enrolment.status !== 'CONFIRMED') return { kind: 'NOT_FOUND' };
          // Without this check any signed-in user could withdraw anyone's seat.
          if (enrolment.studentId !== req.get('x-user-id') && !isStaff(req.get('x-user-roles'))) {
            return { kind: 'FORBIDDEN' };
          }
          const promoted = releaseSeat(enrolment, { status: 'WITHDRAWN', withdrawnAt: new Date().toISOString() });
          return { kind: 'OK', enrolment, promoted };
        });

        if (result.kind === 'NOT_FOUND') throw notFound('Enrolment');
        if (result.kind === 'FORBIDDEN') throw forbidden('You may only withdraw your own registration');
        res.json({ withdrawn: result.enrolment.id, promoted: result.promoted?.studentId ?? null });
        await announcePromotion(result.promoted);
      }));

      // ---------------------------------------------------------------
      // Administration — staff only (sysadmin, admin-staff).
      // ---------------------------------------------------------------
      const requireStaff = (req) => {
        if (!req.get('x-user-id')) throw unauthorised('Sign in as staff');
        if (!isStaff(req.get('x-user-roles'))) throw forbidden('Only administration staff may do this');
        return req.get('x-user-id');
      };

      /**
       * Approve or reject a registration after checking the payment receipt
       * and drug test report. Rejecting frees the seat for the waitlist.
       * Re-sending the same decision is a no-op (safe to retry).
       */
      app.patch('/enrolments/:id/review', wrap(async (req, res) => {
        const reviewer = requireStaff(req);
        const decision = String(req.body?.decision ?? '').toUpperCase();
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '';
        if (!['APPROVED', 'REJECTED'].includes(decision)) throw badRequest('decision must be APPROVED or REJECTED');
        if (decision === 'REJECTED' && reason.length < 3) throw badRequest('A rejection needs a reason the student can act on');

        const result = await offerings.atomic(() => {
          const e = enrolments.findById(req.params.id);
          if (!e) return { kind: 'NOT_FOUND' };
          if (e.review?.status === decision) return { kind: 'UNCHANGED', enrolment: e };
          if (e.status !== 'CONFIRMED') return { kind: 'CLOSED', enrolment: e };

          const review = { status: decision, reason: reason || null, reviewedBy: reviewer, reviewedAt: new Date().toISOString() };
          if (decision === 'APPROVED') {
            return { kind: 'OK', enrolment: enrolments.update(e.id, { review }) };
          }
          const promoted = releaseSeat(e, { status: 'REJECTED', review });
          return { kind: 'OK', enrolment: enrolments.findById(e.id), promoted };
        });

        if (result.kind === 'NOT_FOUND') throw notFound('Registration');
        if (result.kind === 'CLOSED') {
          throw conflict(`This registration is already ${result.enrolment.status.toLowerCase()}`, 'REGISTRATION_CLOSED');
        }
        res.json(result.enrolment);
        if (result.kind === 'UNCHANGED') return;

        const e = result.enrolment;
        await publish(EVENTS.ENROLMENT_REVIEWED, {
          enrolmentId: e.id, offeringId: e.offeringId, studentId: e.studentId,
          email: e.registration?.email ?? null, decision, reason: reason || null,
        }, log);
        await announcePromotion(result.promoted);
      }));

      /**
       * Change an elective's capacity or open/close registration. Capacity can
       * never drop below the seats already taken; raising it promotes students
       * from the waitlist straight away. Done under the same lock as a claim.
       */
      app.patch('/offerings/:id', wrap(async (req, res) => {
        requireStaff(req);
        const { capacity, open, title } = req.body ?? {};
        if (capacity !== undefined && (!Number.isInteger(capacity) || capacity < 1 || capacity > 500)) {
          throw badRequest('capacity must be a whole number from 1 to 500');
        }
        if (open !== undefined && typeof open !== 'boolean') throw badRequest('open must be true or false');
        if (title !== undefined && (typeof title !== 'string' || title.trim().length < 2)) throw badRequest('title is too short');

        const result = await offerings.atomic(() => {
          const o = offerings.findById(req.params.id);
          if (!o) return { kind: 'NOT_FOUND' };
          if (capacity !== undefined && capacity < o.seatsTaken) return { kind: 'TOO_SMALL', offering: o };
          offerings.update(o.id, {
            ...(capacity !== undefined && { capacity }),
            ...(open !== undefined && { open }),
            ...(title !== undefined && { title: title.trim() }),
          });
          const promoted = [];
          let current = offerings.findById(o.id);
          while (current.seatsTaken < current.capacity && current.waitlist.length) {
            promoted.push(promoteNext(current));
            offerings.update(o.id, { seatsTaken: current.seatsTaken + 1 });
            current = offerings.findById(o.id);
          }
          return { kind: 'OK', offering: current, promoted };
        });

        if (result.kind === 'NOT_FOUND') throw notFound('Offering');
        if (result.kind === 'TOO_SMALL') {
          throw conflict(`${result.offering.seatsTaken} seats are already taken; capacity cannot go below that`, 'CAPACITY_BELOW_TAKEN');
        }
        res.json({ ...result.offering, promoted: result.promoted.map((p) => p.studentId) });
        for (const p of result.promoted) await announcePromotion(p);
      }));

      /** Headline numbers for the admin overview. */
      app.get('/enrolments/stats/summary', wrap(async (req, res) => {
        requireStaff(req);
        const all = enrolments.find({}, { limit: 100_000 });
        const count = (fn) => all.filter(fn).length;
        res.json({
          confirmed: count((e) => e.status === 'CONFIRMED'),
          pendingReview: count((e) => e.status === 'CONFIRMED' && (e.review?.status ?? 'PENDING') === 'PENDING'),
          approved: count((e) => e.review?.status === 'APPROVED' && e.status === 'CONFIRMED'),
          rejected: count((e) => e.status === 'REJECTED'),
          withdrawn: count((e) => e.status === 'WITHDRAWN'),
          waitlisted: offerings.find({}).reduce((s, o) => s + o.waitlist.length, 0),
        });
      }));

      app.get('/enrolments', wrap(async (req, res) => {
        // Staff see every registration; anyone else defaults to their own.
        const studentId = req.query.studentId || (isStaff(req.get('x-user-roles')) ? null : req.get('x-user-id'));
        res.json(enrolments.find((e) =>
          (!studentId || e.studentId === studentId) &&
          (!req.query.offeringId || e.offeringId === req.query.offeringId)
        , { limit: 10_000 }).map(visibleTo(req)));
      }));

      app.get('/enrolments/me', wrap(async (req, res) => {
        const studentId = req.get('x-user-id');
        if (!studentId) throw badRequest('No caller identity on the request');
        res.json(enrolments.find({ studentId, status: 'CONFIRMED' }));
      }));
    },

    seed({ store }) {
      const offerings = store.collection('offerings');
      const base = { semester: '2026-2', seatsTaken: 0, waitlist: [], open: true };
      // One 40-seat elective per CST department.
      for (const [code, title] of ELECTIVES) {
        offerings.insert({ id: `ELEC-${code}-A`, moduleCode: `ELEC-${code}`, title, kind: 'elective', capacity: 40, ...base });
      }
    },
  });
}
