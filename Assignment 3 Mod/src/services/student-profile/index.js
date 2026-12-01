// STUDENT PROFILE  (Academic)
//
// The record of who a student is. Every service that needs a name, programme or year asks this one, rather than keeping its own copy.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, conflict, forbidden } from '../../shared/errors.js';
import { EVENTS } from '../../shared/events.js';
import { requireRole, requireUser, hasRole, callerStudentId, TEACHING, STAFF } from '../../shared/roles.js';

export function build() {
  return createService({
    name: 'student-profile',
    domain: 'Academic',
    subscribes: [EVENTS.USER_REGISTERED],
    routes({ app, store, log }) {
      const items = store.collection('students');

      // The class list is for lecturers and staff; a student sees only themselves.
      app.get('/students', wrap(async (req, res) => {
        requireRole(req, TEACHING, 'list students');
        const filters = ['programme','year'];
        res.json(items.find((row) => filters.every((f) => !req.query[f] || String(row[f]) === req.query[f])));
      }));

      // Accepts either the internal record id (STU-0001) or the College
      // student number (02240337). Other services and the serverless functions
      // only ever know the student number, so insisting on the internal id
      // would force every caller to do a lookup first.
      app.get('/students/:id', wrap(async (req, res) => {
        requireUser(req);
        const row = items.findById(req.params.id) ?? items.findOne({ studentId: req.params.id });
        if (!row) throw notFound('Record');
        if (!hasRole(req, TEACHING) && row.studentId !== callerStudentId(req)) {
          throw forbidden('You may only view your own record');
        }
        res.json(row);
      }));

      app.post('/students', wrap(async (req, res) => {
        requireRole(req, STAFF, 'create student records');
        const { studentId, name, programme, year, email, phone } = req.body ?? {};
        const missing = ['studentId','name','programme'].filter((f) => !(req.body ?? {})[f]);
        if (missing.length) throw badRequest(`missing required field(s): ${missing.join(', ')}`);
        if (items.findOne({ studentId })) throw conflict('A record already exists for that student number', 'STUDENT_EXISTS');
        const row = items.insert({ id: items.nextId('STU'), ...{ studentId, name, programme, year: Number(year ?? 1), email: email ?? null, phone: phone ?? null } });
        log.info('created', { id: row.id });
        res.status(201).json(row);
      }));

      app.patch('/students/:id', wrap(async (req, res) => {
        requireRole(req, STAFF, 'edit student records');
        const row = items.findById(req.params.id);
        if (!row) throw notFound('Record');
        const { id, createdAt, ...patch } = req.body ?? {};
        res.json(items.update(row.id, patch));
      }));

      app.delete('/students/:id', wrap(async (req, res) => {
        requireRole(req, STAFF, 'delete student records');
        if (!items.findById(req.params.id)) throw notFound('Record');
        items.remove(req.params.id);
        res.status(204).end();
      }));

    },

    // A student who signs up gets a record here, so lecturers can mark them.
    // Idempotent: the bus delivers at least once, and a second delivery (or a
    // record staff already created) must not produce a duplicate.
    onEvent(event, { store, log }) {
      if (event.type !== EVENTS.USER_REGISTERED) return;
      const p = event.payload ?? {};
      if (!p.studentId) return; // staff accounts have no student record
      const items = store.collection('students');
      const existing = items.findOne({ studentId: p.studentId });
      if (existing) {
        if (!existing.userId) items.update(existing.id, { userId: p.userId, username: p.username });
        return;
      }
      items.insert({
        id: items.nextId('STU'), studentId: p.studentId, name: p.name, programme: null, year: null,
        email: null, phone: null, userId: p.userId, username: p.username, source: 'sign-up',
      });
      log.info('student record created from sign-up', { studentId: p.studentId });
    },

    seed({ store, demo }) {
      if (!demo) return; // sample students are demo data only
      const items = store.collection('students');
      const a = (doc) => items.insert({ id: items.nextId('STU'), ...doc });
      // Synthetic records. No real student data is used anywhere in this
      // project; every name, number and address below is invented.
      a({ studentId: '02240101', name: 'Sonam Wangmo', programme: 'BE Information Technology', year: 3, email: 'student1@example.test', tutorId: 'karma.l' });
      a({ studentId: '02240102', name: 'Pema Dorji', programme: 'BE Information Technology', year: 3, email: 'student2@example.test', tutorId: 'karma.l' });
      a({ studentId: '02240337', name: 'Tashi Lhamo', programme: 'BE Information Technology', year: 3, email: 'student3@example.test', tutorId: 'karma.l' });
      a({ studentId: '02240201', name: 'Jigme Norbu', programme: 'BE Civil Engineering', year: 2, email: 'student4@example.test', tutorId: 'karma.l' });
    },
  });
}
