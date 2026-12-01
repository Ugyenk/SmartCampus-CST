// FEEDBACK AND GRIEVANCE  (Cross-cutting)
//
// A single channel for anything that is not a maintenance fault. Free-form by nature, so the shape of a submission varies — a document store fits it.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, conflict, forbidden } from '../../shared/errors.js';
import { requireRole, requireUser, hasRole, callerUsername, STAFF } from '../../shared/roles.js';

export function build() {
  return createService({
    name: 'feedback',
    domain: 'Cross-cutting',
    routes({ app, store, log }) {
      const items = store.collection('submissions');

      // Staff read everything; anyone else, with ?mine=true, only what they
      // submitted under their name. Anonymous submissions are never linked back.
      app.get('/feedback', wrap(async (req, res) => {
        const who = requireUser(req);
        const mine = req.query.mine === 'true';
        if (!mine) requireRole(req, STAFF, 'read all feedback');
        const filters = ['category','status'];
        res.json(items.find((row) => (!mine || row.submittedBy === who) &&
          filters.every((f) => !req.query[f] || String(row[f]) === req.query[f]), { limit: 10_000 }));
      }));

      app.get('/feedback/:id', wrap(async (req, res) => {
        const who = requireUser(req);
        const row = items.findById(req.params.id);
        if (!row) throw notFound('Record');
        if (!hasRole(req, STAFF) && row.submittedBy !== who) throw forbidden('You may only read your own feedback');
        res.json(row);
      }));

      app.post('/feedback', wrap(async (req, res) => {
        const who = requireUser(req);
        const { category, subject, body, anonymous = false } = req.body ?? {};
        const missing = ['category','subject','body'].filter((f) => !(req.body ?? {})[f]);
        if (missing.length) throw badRequest(`missing required field(s): ${missing.join(', ')}`);
        const row = items.insert({ id: items.nextId('FBK'), ...{ category, subject, body, anonymous: Boolean(anonymous), status: 'OPEN', submittedBy: anonymous ? null : who, submittedByName: anonymous ? null : callerUsername(req) } });
        log.info('created', { id: row.id });
        res.status(201).json(row);
      }));

      app.patch('/feedback/:id', wrap(async (req, res) => {
        requireRole(req, STAFF, 'edit feedback');
        const row = items.findById(req.params.id);
        if (!row) throw notFound('Record');
        const { id, createdAt, ...patch } = req.body ?? {};
        res.json(items.update(row.id, patch));
      }));

      app.delete('/feedback/:id', wrap(async (req, res) => {
        requireRole(req, STAFF, 'delete feedback');
        if (!items.findById(req.params.id)) throw notFound('Record');
        items.remove(req.params.id);
        res.status(204).end();
      }));

      app.patch('/feedback/:id/status', wrap(async (req, res) => {
        requireRole(req, STAFF, 'respond to feedback');
        const row = items.findById(req.params.id);
        if (!row) throw notFound('Submission');
        const { status, response } = req.body ?? {};
        if (!['OPEN', 'UNDER_REVIEW', 'RESOLVED', 'CLOSED'].includes(status)) {
          throw badRequest('status must be OPEN, UNDER_REVIEW, RESOLVED or CLOSED');
        }
        res.json(items.update(row.id, { status, response: response ?? row.response ?? null }));
      }));
    },

    seed({ store }) {
      const items = store.collection('submissions');
      const a = (doc) => items.insert({ id: items.nextId('FBK'), ...doc });
      a({ category: 'facilities', subject: 'Library hours', body: 'Could the library stay open until 9pm during exam weeks?', anonymous: false });
      a({ category: 'mess', subject: 'More vegetarian options', body: 'Please add a second vegetarian dish at dinner.', anonymous: true });
    },
  });
}
