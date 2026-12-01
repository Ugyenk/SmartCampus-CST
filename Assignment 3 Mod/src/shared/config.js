// Central configuration. Every service reads its settings from here, so nothing
// is hard-coded. In the Docker profile these come from the config server;
// locally they fall back to sensible defaults so the stack runs with no setup.

const env = process.env;

/**
 * Shifts every local port by a fixed amount. On Windows, Hyper-V/WSL port
 * reservations or another program (a stray Java server on 8080, say) can make
 * the default ports unusable; PORT_OFFSET=1000 moves the whole platform to
 * 9080–9097, 9761, 9762. Default 0. Docker sets PORT explicitly and is unaffected.
 */
export const PORT_OFFSET = Number(env.PORT_OFFSET) || 0;

/** Base port map, before the offset. */
const BASE_PORTS = {
  'service-registry': 8761,
  'config-server': 8762,
  'api-gateway': 8080,
  auth: 8081,
  notification: 8082,
  'fault-reporting': 8083,
  'work-orders': 8084,
  'asset-registry': 8085,
  'utilities-metering': 8086,
  media: 8087,
  'student-profile': 8088,
  'module-catalogue': 8089,
  enrolment: 8090,
  attendance: 8091,
  'hostel-allocation': 8092,
  mess: 8093,
  'library-loans': 8094,
  events: 8095,
  analytics: 8096,
  feedback: 8097,
};

/** Fixed port map with PORT_OFFSET applied — used by every service, the gateway, the health check, seed and demo. */
export const PORTS = Object.fromEntries(
  Object.entries(BASE_PORTS).map(([name, port]) => [name, port + PORT_OFFSET]),
);

/** http://127.0.0.1:<port> for a service, for scripts that call services directly. */
export const localUrl = (serviceName) => `http://127.0.0.1:${PORTS[serviceName]}`;

const DEV_SECRET = 'smartcampus-dev-secret-not-for-production';
export const isProduction = env.NODE_ENV === 'production';

export const config = {
  // Address to listen on. In a container this is 0.0.0.0.
  host: env.HOST || '127.0.0.1',
  // Address OTHER services use to reach this one. In Docker that is the
  // container's service name (0.0.0.0 means nothing to anyone else).
  advertiseHost: env.ADVERTISE_HOST || (env.HOST && env.HOST !== '0.0.0.0' ? env.HOST : '127.0.0.1'),
  registryUrl: env.REGISTRY_URL || `http://127.0.0.1:${PORTS['service-registry']}`,
  jwtSecret: env.JWT_SECRET || DEV_SECRET,

  // "memory" needs nothing installed (local demo, tests); "postgres" is the
  // production store — DATABASE_URL points at this service's own database.
  storeMode: env.STORE_MODE || 'memory',
  databaseUrl: env.DATABASE_URL || '',

  // Events go through the registry's bus: at-least-once, with retries.
  eventTransport: 'http',

  // Demo data (sample accounts, faults, students). On by default locally,
  // OFF in production unless explicitly asked for.
  seedDemo: env.SEED_DEMO_DATA ? env.SEED_DEMO_DATA === 'true' : !isProduction,
  // The first administrator, created on an empty auth database in production.
  adminUsername: env.ADMIN_USERNAME || 'admin',
  adminPassword: env.ADMIN_PASSWORD || '',

  // Behind a reverse proxy (nginx, a load balancer) set TRUST_PROXY=1 so the
  // rate limit sees the real client address.
  trustProxy: env.TRUST_PROXY || false,

  logLevel: env.LOG_LEVEL || 'info',
};

/**
 * Refuses to start production with settings that would be unsafe. Better a
 * container that will not start than one that runs with a public secret.
 */
export function assertProductionConfig(serviceName) {
  if (!isProduction) return;
  const problems = [];
  if (config.jwtSecret === DEV_SECRET || config.jwtSecret.length < 32) {
    problems.push('JWT_SECRET must be set to a random value of at least 32 characters');
  }
  if (config.storeMode !== 'postgres' && !['service-registry', 'config-server', 'api-gateway'].includes(serviceName)) {
    problems.push('STORE_MODE must be "postgres" — memory mode loses every record on restart');
  }
  if (serviceName === 'auth' && !config.seedDemo && config.adminPassword.length < 10) {
    problems.push('ADMIN_PASSWORD must be set (at least 10 characters) for the first administrator');
  }
  if (problems.length) {
    throw new Error(`${serviceName}: unsafe production configuration —\n  - ${problems.join('\n  - ')}`);
  }
}

export function portOf(serviceName) {
  const p = PORTS[serviceName];
  if (!p) throw new Error(`No port configured for service "${serviceName}"`);
  return Number(env.PORT) || p;
}

export function urlOf(serviceName) {
  return `http://${config.host}:${PORTS[serviceName]}`;
}
