// The twenty services, their domain, owner and implementation language.
// start-all.js, the health check and the docs all read this one list.

export const SERVICES = [
  { name: 'service-registry',   domain: 'Platform',      owner: 'Ugyen',    lang: 'node',   tier: 3 },
  { name: 'config-server',      domain: 'Platform',      owner: 'Ugyen',    lang: 'node',   tier: 3 },
  { name: 'api-gateway',        domain: 'Platform',      owner: 'Ugyen',    lang: 'node',   tier: 1 },
  { name: 'auth',               domain: 'Platform',      owner: 'Ugyen',    lang: 'node',   tier: 1 },
  { name: 'notification',       domain: 'Platform',      owner: 'Ugyen',    lang: 'node',   tier: 2 },

  { name: 'fault-reporting',    domain: 'Facilities',    owner: 'Thinley',  lang: 'node',   tier: 1 },
  { name: 'work-orders',        domain: 'Facilities',    owner: 'Thinley',  lang: 'node',   tier: 1 },
  { name: 'asset-registry',     domain: 'Facilities',    owner: 'Thinley',  lang: 'node',   tier: 3 },
  { name: 'utilities-metering', domain: 'Facilities',    owner: 'Thinley',  lang: 'python', tier: 2 },
  { name: 'media',              domain: 'Cross-cutting', owner: 'Thinley',  lang: 'node',   tier: 2 },

  { name: 'student-profile',    domain: 'Academic',      owner: 'Karma',    lang: 'node',   tier: 2 },
  { name: 'module-catalogue',   domain: 'Academic',      owner: 'Karma',    lang: 'node',   tier: 3 },
  { name: 'enrolment',          domain: 'Academic',      owner: 'Karma',    lang: 'node',   tier: 1 },
  { name: 'attendance',         domain: 'Academic',      owner: 'Karma',    lang: 'node',   tier: 2 },
  { name: 'analytics',          domain: 'Cross-cutting', owner: 'Karma',    lang: 'python', tier: 2 },

  { name: 'hostel-allocation',  domain: 'Campus Life',   owner: 'Tshering', lang: 'node',   tier: 2 },
  { name: 'mess',               domain: 'Campus Life',   owner: 'Tshering', lang: 'node',   tier: 3 },
  { name: 'library-loans',      domain: 'Campus Life',   owner: 'Tshering', lang: 'node',   tier: 3 },
  { name: 'events',             domain: 'Campus Life',   owner: 'Tshering', lang: 'node',   tier: 3 },
  { name: 'feedback',           domain: 'Cross-cutting', owner: 'Tshering', lang: 'node',   tier: 3 },
];

export const NODE_SERVICES = SERVICES.filter((s) => s.lang === 'node').map((s) => s.name);
