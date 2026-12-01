// API GATEWAY  (Platform)
//
// The single entrance. Every request from the client arrives here and nowhere
// else. It authenticates the caller, applies a per-user rate limit, finds the
// target service through the registry — never a hard-coded address — and
// forwards the request with a correlation id.

import express from 'express';
import { fileURLToPath } from 'node:url';
import { createService } from '../../shared/service.js';
import { wrap, unauthorised, notFound, AppError } from '../../shared/errors.js';
import { lookup, listServices } from '../../shared/registry-client.js';
import { verifyToken } from '../../shared/token.js';
import { config } from '../../shared/config.js';

// Path prefix -> service name.
const ROUTES = {
  auth: 'auth',
  faults: 'fault-reporting',
  'work-orders': 'work-orders',
  assets: 'asset-registry',
  meters: 'utilities-metering',
  media: 'media',
  students: 'student-profile',
  modules: 'module-catalogue',
  offerings: 'enrolment',
  enrolments: 'enrolment',
  attendance: 'attendance',
  hostel: 'hostel-allocation',
  mess: 'mess',
  library: 'library-loans',
  events: 'events',
  analytics: 'analytics',
  feedback: 'feedback',
  notifications: 'notification',
};

// Anything not listed here needs a valid token.
// Electives can be browsed AND registered for from the homepage without an
// account. The documents a registration needs (payment receipt, drug test
// report) may therefore be uploaded without one too — but only as private
// documents, which nobody except staff can read back.
const PUBLIC = [
  { methods: ['POST'], path: /^\/api\/auth\/login$/ },
  { methods: ['POST'], path: /^\/api\/auth\/register$/ },
  { methods: ['GET'], path: /^\/api\/offerings$/ },
  { methods: ['GET'], path: /^\/api\/offerings\/[\w-]+\/seats$/ },
  { methods: ['POST'], path: /^\/api\/offerings\/[\w-]+\/registrations$/ },
  { methods: ['POST'], path: /^\/api\/media$/, when: (req) => req.body?.sensitive === true },
];

const RATE_LIMIT = { windowMs: 60_000, max: 300 };

export function build() {
  return createService({
    name: 'api-gateway',
    domain: 'Platform',

    routes({ app, log, store }) {
      const hits = store.collection('ratelimit');

      // Behind nginx or a load balancer, trust X-Forwarded-For so the rate
      // limit sees the real client rather than the proxy.
      if (config.trustProxy) app.set('trust proxy', config.trustProxy === 'true' ? true : config.trustProxy);
      app.disable('x-powered-by');

      // Security headers on everything the gateway serves. The page has no
      // third-party scripts, styles or fonts, so the policy can be 'self'.
      app.use((_req, res, next) => {
        res.set({
          'Content-Security-Policy': [
            "default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:", "font-src 'self'", "connect-src 'self'",
            "frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'", "form-action 'self'",
          ].join('; '),
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
          'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
          'Cross-Origin-Opener-Policy': 'same-origin',
        });
        next();
      });

      // Fonts are bundled (npm @fontsource), so the page needs no internet.
      const fontDir = (pkg) => fileURLToPath(new URL(`../../../node_modules/@fontsource/${pkg}/files/`, import.meta.url));
      app.use('/fonts/barlow', express.static(fontDir('barlow'), { maxAge: '30d', immutable: true }));
      app.use('/fonts/bebas-neue', express.static(fontDir('bebas-neue'), { maxAge: '30d', immutable: true }));

      // The web client is served by the gateway so that the page and the API
      // share an origin and there is no CORS to configure. One address for
      // the whole platform: http://host:8080.
      // fileURLToPath, not URL.pathname: on Windows .pathname gives "/D:/3rd%20Year..."
      // (leading slash, encoded spaces), the folder is never found and / returns 404.
      app.use(express.static(fileURLToPath(new URL('../../../web/', import.meta.url))));

      app.get('/routes', (_req, res) => res.json(ROUTES));

      app.get('/stack', wrap(async (_req, res) => res.json(await listServices())));

      // The event journal, for the demo and for debugging. It lives on the
      // registry, and the browser cannot reach the registry — only the
      // gateway is published. Proxying it here is the same reason every other
      // call goes through the gateway: one origin, one entrance.
      app.get('/bus/events', wrap(async (req, res) => {
        const qs = req.query.limit ? `?limit=${encodeURIComponent(req.query.limit)}` : '';
        const upstream = await fetch(`${config.registryUrl}/events${qs}`);
        res.status(upstream.status).json(await upstream.json());
      }));

      app.all('/api/*', wrap(async (req, res) => {
        const rest = req.path.slice('/api/'.length);
        const [prefix, ...tail] = rest.split('/');
        const target = ROUTES[prefix];
        if (!target) throw notFound(`Route /api/${prefix}`);

        // ---- authentication at the edge: an invalid token never reaches a service
        const isPublic = PUBLIC.some((p) =>
          p.methods.includes(req.method) && p.path.test(req.path) && (!p.when || p.when(req)));
        const header = req.get('authorization') || '';
        const token = header.startsWith('Bearer ') ? header.slice(7) : null;
        const claims = token ? verifyToken(token) : null;
        if (!isPublic) {
          if (!token) throw unauthorised('Bearer token required');
          if (!claims) throw unauthorised('Token is invalid or has expired');
        }
        // On a public route a valid token is still used (a signed-in student's
        // registration belongs to their account); an invalid one is ignored.

        // ---- rate limit per caller
        const who = claims?.sub || req.ip;
        const now = Date.now();
        const row = hits.findOne({ who });
        if (row && now - row.windowStart < RATE_LIMIT.windowMs) {
          if (row.count >= RATE_LIMIT.max) {
            throw new AppError(429, 'RATE_LIMITED', 'Too many requests, slow down');
          }
          hits.update(row.id, { count: row.count + 1 });
        } else if (row) {
          hits.update(row.id, { count: 1, windowStart: now });
        } else {
          hits.insert({ who, count: 1, windowStart: now });
        }

        // ---- discovery, then forward
        const base = await lookup(target);
        if (!base) throw new AppError(503, 'SERVICE_UNAVAILABLE', `${target} is not registered`);

        const qs = req.originalUrl.includes('?') ? '?' + req.originalUrl.split('?')[1] : '';
        const url = `${base}/${prefix}${tail.length ? '/' + tail.join('/') : ''}${qs}`;

        const headers = { 'content-type': 'application/json', 'x-request-id': req.requestId };
        // Auth verifies the token itself when a sysadmin creates a staff account.
        if (target === 'auth' && req.get('authorization')) headers.authorization = req.get('authorization');
        if (claims) {
          headers['x-user-id'] = claims.sub;
          headers['x-user-roles'] = (claims.roles || []).join(',');
          if (claims.username) headers['x-username'] = claims.username;
          if (claims.studentId) headers['x-student-id'] = claims.studentId;
        }

        const method = req.method;
        const body = ['GET', 'HEAD'].includes(method) ? undefined : JSON.stringify(req.body ?? {});

        let upstream;
        try {
          upstream = await fetch(url, { method, headers, body });
        } catch (err) {
          log.error('upstream unreachable', { target, url, err: String(err) });
          throw new AppError(502, 'BAD_GATEWAY', `${target} did not respond`);
        }

        // Bytes, not text: decoding a PDF or a photo as UTF-8 corrupts it.
        const payload = Buffer.from(await upstream.arrayBuffer());
        res.status(upstream.status);
        res.set('content-type', upstream.headers.get('content-type') || 'application/json');
        res.send(payload);

        log.info('proxied', {
          method, path: req.path, target, status: upstream.status, requestId: req.requestId,
        });
      }));
    },
  });
}
