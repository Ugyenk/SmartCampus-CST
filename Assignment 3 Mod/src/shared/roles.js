// Who may do what — checked inside each service, not just hidden in the page.
//
// The gateway verifies the token and forwards the caller as headers:
//   x-user-id, x-username, x-student-id, x-user-roles
// It builds those headers itself from the signed token, so a browser cannot
// forge them; and in production no service but the gateway is reachable.
//
// Internal callers (the seed and demo scripts, the serverless functions) use
// the "system" role, which no token can carry: auth never issues it.

import { unauthorised, forbidden } from './errors.js';

export const STAFF = ['sysadmin', 'admin-staff'];
export const TEACHING = ['lecturer', ...STAFF];
export const MAINTENANCE = ['maintenance', ...STAFF];

export const rolesOf = (req) =>
  String(req.get('x-user-roles') ?? '').split(',').map((r) => r.trim()).filter(Boolean);

export const callerId = (req) => req.get('x-user-id') || null;
export const callerUsername = (req) => req.get('x-username') || null;
export const callerStudentId = (req) => req.get('x-student-id') || null;

/** True if the caller holds any of the roles (the system role always does). */
export function hasRole(req, allowed) {
  const roles = rolesOf(req);
  return roles.includes('system') || roles.some((r) => allowed.includes(r));
}

/** 401 if nobody is signed in. Returns the caller's user id. */
export function requireUser(req) {
  const id = callerId(req);
  if (!id) throw unauthorised('Sign in first');
  return id;
}

/** 401 if nobody is signed in; 403 if signed in without one of the roles. */
export function requireRole(req, allowed, what = 'do this') {
  const id = requireUser(req);
  if (!hasRole(req, allowed)) throw forbidden(`Your account may not ${what}`);
  return id;
}

/** Headers an internal caller sends (seed, demo, functions). */
export const systemHeaders = (name, asUser) => ({
  'x-user-id': asUser ?? `system:${name}`,
  'x-user-roles': 'system',
});
