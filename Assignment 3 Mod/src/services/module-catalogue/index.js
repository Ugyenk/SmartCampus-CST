// MODULE CATALOGUE  (Academic)
//
// Modules, credits and prerequisites. Document-shaped because what a module carries differs by programme — a lab module has equipment, a project module has deliverables.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound, conflict } from '../../shared/errors.js';
import { requireRole, STAFF } from '../../shared/roles.js';
import { ELECTIVES } from '../../shared/electives.js';

export function build() {
  return createService({
    name: 'module-catalogue',
    domain: 'Academic',
    routes({ app, store, log }) {
      const items = store.collection('modules');

      app.get('/modules', wrap(async (req, res) => {
        const filters = ['programme','semester'];
        res.json(items.find((row) => filters.every((f) => !req.query[f] || String(row[f]) === req.query[f])));
      }));

      app.get('/modules/:id', wrap(async (req, res) => {
        const row = items.findById(req.params.id);
        if (!row) throw notFound('Record');
        res.json(row);
      }));

      app.post('/modules', wrap(async (req, res) => {
        requireRole(req, STAFF, 'add modules');
        const { code, title, credits, programme, semester, prerequisites = [], details } = req.body ?? {};
        const missing = ['code','title'].filter((f) => !(req.body ?? {})[f]);
        if (missing.length) throw badRequest(`missing required field(s): ${missing.join(', ')}`);
        const row = items.insert({ id: items.nextId('MOD'), ...{ code, title, credits: Number(credits ?? 12), programme: programme ?? null, semester: semester ?? null, prerequisites, details: details ?? {} } });
        log.info('created', { id: row.id });
        res.status(201).json(row);
      }));

      app.patch('/modules/:id', wrap(async (req, res) => {
        requireRole(req, STAFF, 'edit modules');
        const row = items.findById(req.params.id);
        if (!row) throw notFound('Record');
        const { id, createdAt, ...patch } = req.body ?? {};
        res.json(items.update(row.id, patch));
      }));

      app.delete('/modules/:id', wrap(async (req, res) => {
        requireRole(req, STAFF, 'delete modules');
        if (!items.findById(req.params.id)) throw notFound('Record');
        items.remove(req.params.id);
        res.status(204).end();
      }));

    },

    seed({ store }) {
      const items = store.collection('modules');
      const a = (doc) => items.insert({ id: items.nextId('MOD'), ...doc });
      a({ code: 'SWE303', title: 'Software Project Management', credits: 12, programme: 'BE IT', semester: '2026-2' });
      a({ code: 'SWE302', title: 'Software Testing and Quality Assurance', credits: 12, programme: 'BE IT', semester: '2026-2' });
      a({ code: 'WEB303', title: 'Microservices and Serverless Applications', credits: 12, programme: 'BE IT', semester: '2026-2', prerequisites: ['WEB201'] });
      for (const [code, title] of ELECTIVES) {
        a({ code: `ELEC-${code}`, title, credits: 12, programme: 'All programmes', semester: '2026-2' });
      }
    },
  });
}
