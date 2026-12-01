// CONFIG SERVER  (Platform)
//
// One place holding the settings for every service, so nothing is hard-coded
// and a value can change without rebuilding an image. Services fetch their
// profile at boot.

import { createService } from '../../shared/service.js';
import { wrap, notFound } from '../../shared/errors.js';
import { PORTS } from '../../shared/config.js';

const SHARED = {
  'event.transport': 'http',
  'sla.hours.HIGH': 24,
  'sla.hours.MEDIUM': 72,
  'sla.hours.LOW': 168,
  'attendance.threshold.percent': 90,
  'attendance.threshold.medicalPercent': 80,
  'enrolment.elective.capacity': 40,
  'metering.anomaly.deviation.percent': 40,
  'library.loan.days': 14,
};

export function build() {
  return createService({
    name: 'config-server',
    domain: 'Platform',
    routes({ app, store }) {
      const overrides = store.collection('overrides');

      app.get('/config', wrap(async (_req, res) => res.json(SHARED)));

      app.get('/config/:service', wrap(async (req, res) => {
        const name = req.params.service;
        if (!(name in PORTS)) throw notFound(`Configuration for "${name}"`);
        const own = overrides.findOne({ service: name })?.values ?? {};
        res.json({ service: name, port: PORTS[name], ...SHARED, ...own });
      }));

      app.put('/config/:service', wrap(async (req, res) => {
        const name = req.params.service;
        const existing = overrides.findOne({ service: name });
        const row = existing
          ? overrides.update(existing.id, { values: req.body ?? {} })
          : overrides.insert({ service: name, values: req.body ?? {} });
        res.json(row);
      }));
    },
  });
}
