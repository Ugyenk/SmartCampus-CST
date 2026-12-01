// MESS AND CAFETERIA  (Campus Life)
//
// Daily menus and headcount. Recording how many actually ate against how many were catered for is what makes food wastage measurable.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, conflict } from '../../shared/errors.js';
import { requireRole, STAFF } from '../../shared/roles.js';

export function build() {
  return createService({
    name: 'mess',
    domain: 'Campus Life',
    routes({ app, store, log }) {
      const items = store.collection('menus');

      app.get('/mess', wrap(async (req, res) => {
        const filters = ['date','meal'];
        res.json(items.find((row) => filters.every((f) => !req.query[f] || String(row[f]) === req.query[f])));
      }));

      // Declared before /mess/:id — otherwise "wastage" is taken as a menu id
      // and this report is unreachable (it was, until this was fixed).
      // Wastage is the gap between what was cooked for and what was eaten.
      app.get('/mess/wastage', wrap(async (req, res) => {
        requireRole(req, STAFF, 'see wastage figures');
        const rows = items.find({}, { limit: 10000 }).filter((r) => r.cateredFor > 0 && r.served > 0);
        const total = rows.reduce((s, r) => s + (r.cateredFor - r.served), 0);
        res.json({
          meals: rows.length,
          uneatenPortions: total,
          averagePercent: rows.length
            ? Number((rows.reduce((s, r) => s + (r.cateredFor - r.served) / r.cateredFor, 0) / rows.length * 100).toFixed(1))
            : 0,
        });
      }));

      app.get('/mess/:id', wrap(async (req, res) => {
        const row = items.findById(req.params.id);
        if (!row) throw notFound('Record');
        res.json(row);
      }));

      app.post('/mess', wrap(async (req, res) => {
        requireRole(req, STAFF, 'publish menus');
        // "dishes" not "items": naming it items hid the collection of the same
        // name, so every POST /mess crashed with "items.insert is not a function".
        const { date, meal, items: dishes = [], cateredFor, served } = req.body ?? {};
        const missing = ['date','meal'].filter((f) => !(req.body ?? {})[f]);
        if (missing.length) throw badRequest(`missing required field(s): ${missing.join(', ')}`);
        const row = items.insert({ id: items.nextId('MNU'), ...{ date, meal, items: dishes, cateredFor: Number(cateredFor ?? 0), served: Number(served ?? 0) } });
        log.info('created', { id: row.id });
        res.status(201).json(row);
      }));

      app.patch('/mess/:id', wrap(async (req, res) => {
        requireRole(req, STAFF, 'edit menus');
        const row = items.findById(req.params.id);
        if (!row) throw notFound('Record');
        const { id, createdAt, ...patch } = req.body ?? {};
        res.json(items.update(row.id, patch));
      }));

      app.delete('/mess/:id', wrap(async (req, res) => {
        requireRole(req, STAFF, 'delete menus');
        if (!items.findById(req.params.id)) throw notFound('Record');
        items.remove(req.params.id);
        res.status(204).end();
      }));

    },

    seed({ store }) {
      const items = store.collection('menus');
      const a = (doc) => items.insert({ id: items.nextId('MNU'), ...doc });
      a({ date: '2026-11-20', meal: 'lunch', items: ['Red rice', 'Ema datshi', 'Dal'], cateredFor: 420, served: 388 });
      a({ date: '2026-11-20', meal: 'dinner', items: ['Rice', 'Kewa datshi', 'Chicken curry'], cateredFor: 420, served: 401 });
    },
  });
}
