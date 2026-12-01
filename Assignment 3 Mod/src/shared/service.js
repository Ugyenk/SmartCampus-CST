// The service template. Every Node service in the platform is built from this
// function, which is why twenty services could be written in a week: the
// scaffolding — health endpoint, error shape, logging, registry registration,
// event subscriptions, graceful shutdown — is written once and reused.

import express from 'express';
import { config, portOf, assertProductionConfig } from './config.js';
import { createLogger } from './logger.js';
import { errorHandler } from './errors.js';
import { Store } from './store.js';
import { registerSelf } from './registry-client.js';
import { subscribe } from './events.js';

/**
 * @param {object} opts
 * @param {string} opts.name        service name, must match the port map
 * @param {string} opts.domain      Platform | Facilities | Academic | Campus Life | Cross-cutting
 * @param {string[]} [opts.subscribes]  event types to receive
 * @param {(ctx) => void} opts.routes   mounts this service's own endpoints
 * @param {(event, ctx) => void} [opts.onEvent]  handles a delivered event
 * @param {(ctx) => void} [opts.seed]   starting data; runs only on an EMPTY store.
 *                                       ctx.demo says whether sample data is wanted.
 */
export function createService(opts) {
  const { name, domain, routes, onEvent, seed, subscribes = [] } = opts;
  const log = createLogger(name, config.logLevel);
  assertProductionConfig(name);
  // Platform services whose state is ephemeral by design (registry leases,
  // gateway rate-limit windows, config) never need a database.
  const ephemeral = ['service-registry', 'config-server', 'api-gateway'].includes(name);
  const store = new Store(name, ephemeral ? 'memory' : config.storeMode, { databaseUrl: config.databaseUrl, log });
  const app = express();
  const startedAt = Date.now();

  // 4 MB: a 2 MB upload (the media limit) is ~2.7 MB once base64-encoded.
  app.use(express.json({ limit: '4mb' }));

  // Durable before acknowledged: with a database behind the store, hold every
  // response until the writes it made are committed. If they cannot be, the
  // caller gets 503 instead of a success that was never saved.
  if (store.mode === 'postgres') {
    app.use((req, res, next) => {
      const send = res.send.bind(res);
      res.send = (body) => {
        store.flush().then(
          () => send(body),
          (err) => {
            log.error('response withheld: write not durable', { path: req.path, err: err.message });
            res.status(503).type('application/json');
            send(JSON.stringify({ error: 'STORAGE_UNAVAILABLE', message: 'The change could not be saved. Please try again.' }));
          },
        );
        return res;
      };
      next();
    });
  }

  // Correlation id, so one request can be followed across services in the logs.
  app.use((req, res, next) => {
    req.requestId = req.get('x-request-id') || `req-${Math.random().toString(36).slice(2, 10)}`;
    res.set('x-request-id', req.requestId);
    next();
  });

  // Every service exposes this identically. The health check script and the
  // container health probes both depend on it.
  app.get('/health', async (_req, res) => {
    const dbOk = await store.healthy();
    res.status(dbOk ? 200 : 503).json({
      status: dbOk ? 'UP' : 'DOWN',
      service: name,
      domain,
      store: store.mode,
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    });
  });

  const ctx = { name, log, store, app, demo: config.seedDemo, config };

  // Inbox for asynchronous events delivered by the bus.
  if (onEvent) {
    app.post('/events/inbox', (req, res) => {
      res.status(202).json({ received: true });
      Promise.resolve(onEvent(req.body, ctx)).catch((err) =>
        log.error('event handler failed', { type: req.body?.type, err: String(err) })
      );
    });
  }

  routes(ctx);

  app.use((req, res) => {
    res.status(404).json({ error: 'NOT_FOUND', message: `No route ${req.method} ${req.path}` });
  });
  app.use(errorHandler(log));

  let server = null;
  let stopHeartbeat = null;

  return {
    app,
    ctx,
    async start({ port: override, register = true } = {}) {
      const port = override ?? portOf(name);
      // Load this service's data, then seed — but only a brand-new database.
      await store.open();
      if (seed && store.isEmpty()) {
        seed(ctx);
        await store.flush();
        log.info('seeded starting data', { demo: ctx.demo });
      }
      const url = `http://${override ? '127.0.0.1' : config.advertiseHost}:${port}`;
      server = await new Promise((resolve) => {
        const s = app.listen(port, config.host, () => resolve(s));
      });
      log.info('service started', { port, domain, store: store.mode });
      if (register && name !== 'service-registry') {
        stopHeartbeat = await registerSelf({ name, url, log });
        await subscribe({ service: name, url, eventTypes: subscribes, log });
      }
      return { url, port, server };
    },
    /** Lets a test shut the service down so the process can exit. */
    async stop() {
      stopHeartbeat?.();
      if (server) await new Promise((resolve) => server.close(resolve));
      server = null;
      await store.close();
    },
  };
}
