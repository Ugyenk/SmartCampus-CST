// AUTH & IDENTITY  (Platform)  — Tier 1
//
// Who you are and what you are allowed to do. Every other service trusts the
// gateway to have validated the token, and reads the caller from the
// x-user-id / x-user-roles headers it forwards.
//
// Passwords are salted and hashed with PBKDF2 and are never stored, logged or
// returned.

import { createService } from '../../shared/service.js';
import { wrap, badRequest, unauthorised, forbidden, conflict, notFound } from '../../shared/errors.js';
import { issueToken, verifyToken, hashPassword, checkPassword } from '../../shared/token.js';
import { publish, EVENTS } from '../../shared/events.js';

export const ROLES = ['student', 'lecturer', 'maintenance', 'admin-staff', 'sysadmin'];

const publicView = ({ id, username, name, roles, studentId, disabled = false }) =>
  ({ id, username, name, roles, studentId, disabled });

export function build() {
  return createService({
    name: 'auth',
    domain: 'Platform',

    routes({ app, store, log }) {
      const users = store.collection('users');

      const requireUser = (req) => {
        const header = req.get('authorization') || '';
        const claims = header.startsWith('Bearer ') ? verifyToken(header.slice(7)) : null;
        if (!claims) throw unauthorised();
        // A token outlives the account's state. Re-checking here means a
        // disabled account cannot keep using a session it opened earlier, and
        // roles are taken from the account now, not from when it signed in.
        const user = users.findById(claims.sub);
        if (!user) throw unauthorised('Account no longer exists');
        if (user.disabled) throw forbidden('This account has been disabled');
        return { ...claims, roles: user.roles };
      };

      // Public sign-up. Anyone may create a STUDENT account; any other role
      // needs a sysadmin's token. Without this check, posting
      // {"roles":["sysadmin"]} to a public endpoint made you an administrator.
      app.post('/auth/register', wrap(async (req, res) => {
        const { password, name, studentId } = req.body ?? {};
        const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
        const roles = req.body?.roles ?? ['student'];
        if (!username || !password) throw badRequest('username and password are required');
        if (!/^[a-z0-9._-]{3,30}$/.test(username)) {
          throw badRequest('username: 3 to 30 characters — letters, numbers, dot, dash or underscore');
        }
        if (typeof password !== 'string' || password.length < 6) throw badRequest('password must be at least 6 characters');
        if (!Array.isArray(roles) || !roles.length) throw badRequest('roles must be a non-empty list');
        const bad = roles.filter((r) => !ROLES.includes(r));
        if (bad.length) throw badRequest(`unknown role(s): ${bad.join(', ')}`);

        if (roles.some((r) => r !== 'student')) {
          const claims = requireUser(req); // 401 if there is no valid token at all
          if (!claims.roles?.includes('sysadmin')) throw forbidden('Only a sysadmin may create staff accounts');
        }
        if (studentId !== undefined && studentId !== null && studentId !== '') {
          if (!/^\d{8}$/.test(String(studentId))) throw badRequest('studentId: the 8-digit student number');
          if (users.findOne({ studentId: String(studentId) })) {
            throw conflict('An account already exists for that student number', 'STUDENT_EXISTS');
          }
        }
        if (users.findOne({ username })) throw conflict('That username is taken', 'USERNAME_TAKEN');

        const user = users.insert({
          username, name: (typeof name === 'string' && name.trim()) || username, roles,
          studentId: studentId ? String(studentId) : undefined,
          passwordHash: hashPassword(password),
        });
        log.info('user registered', { username, roles });
        res.status(201).json(publicView(user));
        // Student-profile listens for this and creates the student's record,
        // so a student who signs up can be marked present by a lecturer.
        await publish(EVENTS.USER_REGISTERED, {
          userId: user.id, username: user.username, name: user.name,
          studentId: user.studentId ?? null, roles: user.roles,
        }, log);
      }));

      app.post('/auth/login', wrap(async (req, res) => {
        const { username, password } = req.body ?? {};
        if (!username || !password) throw badRequest('username and password are required');
        const user = users.findOne({ username });
        // Same response whether the user is unknown or the password is wrong,
        // so the endpoint cannot be used to discover valid usernames.
        if (!user || !checkPassword(password, user.passwordHash)) {
          log.warn('failed login', { username });
          throw unauthorised('Invalid username or password');
        }
        // Checked after the password, so a disabled account is only revealed
        // to someone who already knows its password.
        if (user.disabled) throw forbidden('This account has been disabled. Contact the administration.');
        const token = issueToken({ sub: user.id, roles: user.roles, name: user.name, username: user.username, studentId: user.studentId });
        log.info('login', { username });
        res.json({ token, expiresIn: 8 * 3600, user: publicView(user) });
      }));

      app.get('/auth/me', wrap(async (req, res) => {
        const claims = requireUser(req);
        const user = users.findById(claims.sub);
        if (!user) throw notFound('User');
        res.json(publicView(user));
      }));

      app.post('/auth/verify', wrap(async (req, res) => {
        const claims = verifyToken(req.body?.token);
        if (!claims) throw unauthorised('Token is invalid or has expired');
        res.json({ valid: true, claims });
      }));

      app.get('/auth/users', wrap(async (req, res) => {
        const claims = requireUser(req);
        // 403, not 401. The caller proved who they are; they are simply not
        // allowed. A client that cannot tell the two apart will send the user
        // back to the login screen for a permission problem, and they will
        // sign in again and again to no effect.
        if (!claims.roles?.includes('sysadmin')) {
          throw forbidden('Only a sysadmin may list users');
        }
        res.json(users.find({}, { limit: 10_000 }).map(publicView));
      }));

      /**
       * A sysadmin changes someone's roles, name, or disables the account.
       * You cannot remove your own sysadmin access or disable yourself. Since
       * the caller must be an ACTIVE sysadmin (requireUser re-checks), that
       * one rule guarantees at least one active sysadmin always remains.
       */
      app.patch('/auth/users/:id', wrap(async (req, res) => {
        const claims = requireUser(req);
        if (!claims.roles?.includes('sysadmin')) throw forbidden('Only a sysadmin may change accounts');
        const user = users.findById(req.params.id);
        if (!user) throw notFound('User');

        const { roles, disabled, name } = req.body ?? {};
        if (roles !== undefined) {
          if (!Array.isArray(roles) || !roles.length) throw badRequest('roles must be a non-empty list');
          const bad = roles.filter((r) => !ROLES.includes(r));
          if (bad.length) throw badRequest(`unknown role(s): ${bad.join(', ')}`);
        }
        if (disabled !== undefined && typeof disabled !== 'boolean') throw badRequest('disabled must be true or false');
        if (name !== undefined && (typeof name !== 'string' || name.trim().length < 2)) throw badRequest('name is too short');

        const next = { ...user, ...(roles && { roles }), ...(disabled !== undefined && { disabled }) };
        const losesAdmin = user.roles.includes('sysadmin') && (!next.roles.includes('sysadmin') || next.disabled);
        if (losesAdmin && user.id === claims.sub) {
          throw conflict('You cannot remove your own sysadmin access or disable yourself', 'SELF_LOCKOUT');
        }

        const updated = users.update(user.id, {
          ...(roles && { roles }),
          ...(disabled !== undefined && { disabled }),
          ...(name !== undefined && { name: name.trim() }),
          updatedBy: claims.sub, updatedAt: new Date().toISOString(),
        });
        log.info('user updated', { user: user.username, by: claims.sub, roles: updated.roles, disabled: updated.disabled ?? false });
        res.json(publicView(updated));
      }));
    },

    // Runs only on an empty database. In production (no demo data) the ONLY
    // account created is the first administrator, from ADMIN_USERNAME /
    // ADMIN_PASSWORD; everyone else is created by that admin or signs up.
    seed({ store, demo, config, log }) {
      const users = store.collection('users');
      const make = (username, password, name, roles, studentId) =>
        users.insert({ username, name, roles, studentId, passwordHash: hashPassword(password) });

      if (!demo) {
        make(config.adminUsername, config.adminPassword, 'System Administrator', ['sysadmin', 'admin-staff']);
        log.info('first administrator created', { username: config.adminUsername });
        return;
      }
      make('admin', config.adminPassword || 'admin123', 'System Administrator', ['sysadmin', 'admin-staff']);
      make('sonam', 'student123', 'Sonam Wangmo', ['student'], '02240101');
      make('pema', 'student123', 'Pema Dorji', ['student'], '02240102');
      make('karma.l', 'lecturer123', 'Karma Tshering', ['lecturer']);
      make('dorji.m', 'maint123', 'Dorji Phuntsho', ['maintenance']);
      make('estate', 'estate123', 'Estate Section', ['admin-staff']);
    },
  });
}
