// ASSET REGISTRY  (Facilities)
//
// Campus assets — what exists, where it is, and what condition it is in. Faults link to an asset so recurring failures on one item become visible.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, conflict } from '../../shared/errors.js';
import { requireRole, requireUser, STAFF, MAINTENANCE } from '../../shared/roles.js';

export function build() {
  return createService({
    name: 'asset-registry',
    domain: 'Facilities',
    routes({ app, store, log }) {
      const items = store.collection('assets');

      app.get('/assets', wrap(async (req, res) => {
        requireUser(req);
        const filters = ['category','block','condition'];
        res.json(items.find((row) => filters.every((f) => !req.query[f] || String(row[f]) === req.query[f])));
      }));

      app.get('/assets/:id', wrap(async (req, res) => {
        requireUser(req);
        const row = items.findById(req.params.id);
        if (!row) throw notFound('Record');
        res.json(row);
      }));

      app.post('/assets', wrap(async (req, res) => {
        requireRole(req, STAFF, 'register equipment');
        const { tag, category, block, room, condition = 'GOOD', purchasedOn } = req.body ?? {};
        const missing = ['tag','category','block'].filter((f) => !(req.body ?? {})[f]);
        if (missing.length) throw badRequest(`missing required field(s): ${missing.join(', ')}`);
        const row = items.insert({ id: items.nextId('AST'), ...{ tag, category, block, room: room ?? null, condition, purchasedOn: purchasedOn ?? null } });
        log.info('created', { id: row.id });
        res.status(201).json(row);
      }));

      app.patch('/assets/:id', wrap(async (req, res) => {
        requireRole(req, MAINTENANCE, 'update equipment');
        const row = items.findById(req.params.id);
        if (!row) throw notFound('Record');
        const { id, createdAt, ...patch } = req.body ?? {};
        res.json(items.update(row.id, patch));
      }));

      app.delete('/assets/:id', wrap(async (req, res) => {
        requireRole(req, STAFF, 'remove equipment');
        if (!items.findById(req.params.id)) throw notFound('Record');
        items.remove(req.params.id);
        res.status(204).end();
      }));

    },

    seed({ store }) {
      const items = store.collection('assets');
      const a = (doc) => items.insert({ id: items.nextId('AST'), ...doc });
      a({ tag: 'PRJ-001', category: 'projector', block: 'Academic Block B', room: 'B-204', condition: 'GOOD' });
      a({ tag: 'AC-014', category: 'air-conditioner', block: 'Academic Block B', room: 'B-204', condition: 'FAIR' });
      a({ tag: 'GEN-002', category: 'generator', block: 'Service Yard', condition: 'GOOD' });
    },
  });
}
