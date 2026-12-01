// SERVICE REGISTRY  (Platform)
//
// Two jobs:
//   1. Service discovery — services announce where they run; the gateway asks
//      here instead of holding hard-coded addresses. Instances that stop
//      heartbeating are evicted.
//   2. The event bus — a publisher POSTs an event and the bus fans it out to
//      every subscriber. With EVENT_TRANSPORT=rabbit this role moves to
//      RabbitMQ; the HTTP bus is what lets the platform run with no broker
//      installed, which is how the local demo works.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, notFound } from '../../shared/errors.js';
import { PORTS, config } from '../../shared/config.js';

const TTL_MS = 40_000;

// Pauses between delivery attempts to a subscriber that is down or failing:
// five attempts over about a minute, long enough to ride out a restart.
// Overridable so tests do not wait a minute.
export const RETRY_DELAYS_MS = (process.env.BUS_RETRY_DELAYS_MS ?? '500,2000,8000,30000')
  .split(',').map(Number).filter((n) => n >= 0);

// The journal is a ring buffer, not an archive. It exists so that a
// demonstration and a debugging session can see what moved through the bus;
// RabbitMQ keeps the real thing. Dropping the OLDEST entries is the only
// useful direction — a journal that fills up and then ignores everything new
// shows you the start of the session and nothing about what just happened.
const JOURNAL_MAX = 500;

export function build() {
  return createService({
    name: 'service-registry',
    domain: 'Platform',

    routes({ app, store, log }) {
      const instances = store.collection('instances');
      const subs = store.collection('subscriptions');
      const journal = store.collection('events');

      const isAlive = (r) => Date.now() - new Date(r.lastSeen).getTime() < TTL_MS;

      /** Keeps the journal to its last JOURNAL_MAX entries. */
      const trimJournal = () => {
        const all = journal.find({}, { limit: Number.MAX_SAFE_INTEGER });
        for (const row of all.slice(0, Math.max(0, all.length - JOURNAL_MAX))) {
          journal.remove(row.id);
        }
      };

      // The registry registers itself. It cannot heartbeat to itself over the
      // network while it is still starting, so it keeps its own lease fresh
      // directly. Without this the platform reports nineteen of twenty
      // services, which is misleading — the registry is running.
      const SELF = `http://${config.advertiseHost}:${process.env.PORT ?? PORTS['service-registry']}`;
      instances.insert({ name: 'service-registry', url: SELF, lastSeen: new Date().toISOString() });
      const selfLease = setInterval(() => {
        const row = instances.findOne({ name: 'service-registry' });
        if (row) instances.update(row.id, { lastSeen: new Date().toISOString() });
      }, 10_000);
      selfLease.unref?.();

      // ---------------- discovery ----------------
      app.post('/register', wrap(async (req, res) => {
        const { name, url } = req.body ?? {};
        if (!name || !url) throw badRequest('name and url are required');
        const existing = instances.findOne({ name });
        const row = existing
          ? instances.update(existing.id, { url, lastSeen: new Date().toISOString() })
          : instances.insert({ name, url, lastSeen: new Date().toISOString() });
        res.status(existing ? 200 : 201).json(row);
      }));

      app.get('/services', wrap(async (_req, res) => {
        res.json(instances.find({}).filter(isAlive).map(({ name, url, lastSeen }) => ({ name, url, lastSeen })));
      }));

      app.get('/services/:name', wrap(async (req, res) => {
        const row = instances.findOne({ name: req.params.name });
        if (!row || !isAlive(row)) throw notFound(`Service "${req.params.name}"`);
        res.json({ name: row.name, url: row.url });
      }));

      app.delete('/services/:name', wrap(async (req, res) => {
        const row = instances.findOne({ name: req.params.name });
        if (row) instances.remove(row.id);
        res.status(204).end();
      }));

      // ---------------- event bus ----------------
      app.post('/subscriptions', wrap(async (req, res) => {
        const { service, url, eventTypes } = req.body ?? {};
        if (!service || !url || !Array.isArray(eventTypes)) {
          throw badRequest('service, url and eventTypes[] are required');
        }
        const existing = subs.findOne({ service });
        const row = existing
          ? subs.update(existing.id, { url, eventTypes })
          : subs.insert({ service, url, eventTypes });
        res.status(201).json(row);
      }));

      app.get('/subscriptions', wrap(async (_req, res) => res.json(subs.find({}))));

      /** Publish: accept, acknowledge, then deliver. The publisher is never
       *  made to wait for the subscribers — that is the whole point. */
      app.post('/events', wrap(async (req, res) => {
        const event = req.body ?? {};
        if (!event.type) throw badRequest('event type is required');
        const targets = subs.find((s) => s.eventTypes.includes(event.type));
        journal.insert({
          type: event.type, payload: event.payload,
          publishedAt: event.publishedAt, eventId: event.id,
          deliveredTo: targets.map((t) => t.service),
        });
        trimJournal();
        res.status(202).json({ accepted: true, type: event.type });

        for (const t of targets) deliver(t, event);
        log.info('event fanned out', { type: event.type, subscribers: targets.length });
      }));

      /**
       * Delivers one event to one subscriber, retrying until it is accepted.
       * This is what "at least once" means here: a subscriber that is
       * restarting, or answers 5xx, is tried again with growing pauses. A retry
       * can follow a delivery that in fact succeeded (the reply was lost), so
       * the same event may arrive twice — which is why every consumer is
       * idempotent. A 4xx is the subscriber refusing the event; retrying the
       * same bytes cannot change that answer, so it is not retried.
       */
      async function deliver(target, event) {
        for (let attempt = 1; attempt <= RETRY_DELAYS_MS.length + 1; attempt++) {
          try {
            const res = await fetch(target.url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(event),
              signal: AbortSignal.timeout(5_000),
            });
            if (res.ok) return true;
            if (res.status < 500) {
              log.warn('event refused by subscriber', { to: target.service, type: event.type, status: res.status });
              return false;
            }
            throw new Error(`HTTP ${res.status}`);
          } catch (err) {
            const wait = RETRY_DELAYS_MS[attempt - 1];
            if (wait === undefined) {
              log.error('event delivery gave up', { to: target.service, type: event.type, eventId: event.id, attempts: attempt, err: String(err) });
              return false;
            }
            log.warn('event delivery failed, will retry', { to: target.service, type: event.type, attempt, retryInMs: wait, err: String(err) });
            await new Promise((r) => setTimeout(r, wait).unref?.());
          }
        }
        return false;
      }

      /** The event journal — this is what gets shown in the demo in place of
       *  the RabbitMQ management UI. */
      app.get('/events', wrap(async (req, res) => {
        const rows = journal.find(req.query.type ? { type: req.query.type } : {}, { limit: JOURNAL_MAX });
        const limit = Math.min(Number(req.query.limit) || JOURNAL_MAX, JOURNAL_MAX);
        // Newest last, which is the order a log reads in. Callers that want
        // the most recent take from the end.
        res.json(rows.slice(-limit));
      }));
    },
  });
}
