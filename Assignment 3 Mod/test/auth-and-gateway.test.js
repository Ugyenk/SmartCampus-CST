// AUTHENTICATION AND THE GATEWAY EDGE
//
// Security tests, which is why they are Tier 1 in the test plan. A bug here
// does not produce a wrong number on a report; it lets the wrong person read
// somebody else's record.
//
// The gateway's contract is narrow and worth stating:
//   - a request with no token, a forged token or a tampered token is refused
//     at the edge and never reaches a service
//   - a valid token is turned into x-user-id / x-user-roles headers, so no
//     downstream service parses a JWT
//   - a password is never stored or returned in a readable form

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build as buildAuth } from '../src/services/auth/index.js';
import { issueToken, verifyToken, hashPassword, checkPassword } from '../src/shared/token.js';

const PORT = 19081;
let svc, BASE;

before(async () => {
  svc = buildAuth();
  ({ url: BASE } = await svc.start({ port: PORT, register: false }));
});
after(async () => { await svc.stop(); });

async function call(method, path, { body, token } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// --- passwords -------------------------------------------------------

test('a password is never stored in a readable form', async () => {
  const hash = hashPassword('student123');
  assert.ok(!hash.includes('student123'), 'the hash must not contain the password');
  assert.ok(hash.length > 40, 'the hash should carry a salt and a digest');
});

test('the same password hashes differently every time', async () => {
  // A per-password salt. Without it, two users with the same password have
  // the same hash, and one leaked hash exposes every account that shares it.
  assert.notEqual(hashPassword('same-password'), hashPassword('same-password'));
});

test('a correct password verifies and a wrong one does not', async () => {
  const hash = hashPassword('correct horse');
  assert.equal(checkPassword('correct horse', hash), true);
  assert.equal(checkPassword('correct horse ', hash), false);
  assert.equal(checkPassword('Correct Horse', hash), false);
  assert.equal(checkPassword('', hash), false);
});

// --- tokens ----------------------------------------------------------

test('a token issued here verifies here', async () => {
  const token = issueToken({ sub: 'u1', roles: ['student'], name: 'Test' });
  const claims = verifyToken(token);
  assert.equal(claims.sub, 'u1');
  assert.deepEqual(claims.roles, ['student']);
});

test('a token with a tampered payload is rejected', async () => {
  // The attack this defends against: decode the token, change
  // roles:["student"] to roles:["sysadmin"], re-encode, and send it.
  const token = issueToken({ sub: 'u1', roles: ['student'], name: 'Test' });
  const [header, payload, signature] = token.split('.');

  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  claims.roles = ['sysadmin'];
  const forged = Buffer.from(JSON.stringify(claims)).toString('base64url');

  assert.equal(verifyToken(`${header}.${forged}.${signature}`), null,
    'a payload that does not match the signature must be rejected');
});

test('nonsense in the authorization header is rejected, not crashed on', async () => {
  for (const bad of ['', 'abc', 'a.b.c', 'null', '....', 'Bearer Bearer x']) {
    assert.equal(verifyToken(bad), null, `"${bad}" must not verify`);
  }
});

// --- login -----------------------------------------------------------

test('a valid login returns a token and the user, but never the hash', async () => {
  const res = await call('POST', '/auth/login', { body: { username: 'sonam', password: 'student123' } });
  assert.equal(res.status, 200);
  assert.ok(res.body.token, 'a token must be returned');
  assert.equal(res.body.user.username, 'sonam');
  assert.equal(res.body.user.passwordHash, undefined, 'the hash must never leave the service');
  assert.ok(!JSON.stringify(res.body).includes('student123'), 'the password must not be echoed');
});

test('a wrong password is refused', async () => {
  const res = await call('POST', '/auth/login', { body: { username: 'sonam', password: 'wrong' } });
  assert.equal(res.status, 401);
});

test('an unknown user is refused with the same response as a wrong password', async () => {
  // Deliberate: a different message or status would tell an attacker which
  // usernames exist.
  const unknown = await call('POST', '/auth/login', { body: { username: 'nobody', password: 'x' } });
  const wrongPw = await call('POST', '/auth/login', { body: { username: 'sonam', password: 'x' } });
  assert.equal(unknown.status, wrongPw.status);
  assert.equal(unknown.body.error, wrongPw.body.error);
});

test('/auth/me requires a token', async () => {
  const anon = await call('GET', '/auth/me');
  assert.equal(anon.status, 401);

  const { body: login } = await call('POST', '/auth/login', {
    body: { username: 'sonam', password: 'student123' },
  });
  const me = await call('GET', '/auth/me', { token: login.token });
  assert.equal(me.status, 200);
  assert.equal(me.body.username, 'sonam');
});

test('a student cannot list all users; a sysadmin can', async () => {
  const { body: student } = await call('POST', '/auth/login', {
    body: { username: 'sonam', password: 'student123' },
  });
  const refused = await call('GET', '/auth/users', { token: student.token });
  assert.equal(refused.status, 403, 'role check must refuse a student');

  const { body: admin } = await call('POST', '/auth/login', {
    body: { username: 'admin', password: 'admin123' },
  });
  const allowed = await call('GET', '/auth/users', { token: admin.token });
  assert.equal(allowed.status, 200);
  assert.ok(Array.isArray(allowed.body));
  assert.ok(!JSON.stringify(allowed.body).includes('passwordHash'),
    'even an admin listing must not expose hashes');
});

// --- sign-up -----------------------------------------------------------

test('public sign-up creates a student account that can sign in', async () => {
  const res = await call('POST', '/auth/register', {
    body: { username: 'New.Student', password: 'secret12', name: 'Synthetic Student', studentId: '02249999' },
  });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.roles, ['student']);
  assert.equal(res.body.username, 'new.student', 'usernames are stored lower-case');
  assert.equal(res.body.passwordHash, undefined);
  const login = await call('POST', '/auth/login', { body: { username: 'new.student', password: 'secret12' } });
  assert.equal(login.status, 200);
});

test('nobody can sign themselves up as an administrator', async () => {
  // This was a real hole: the public endpoint accepted any roles it was sent.
  const anon = await call('POST', '/auth/register', {
    body: { username: 'sneaky', password: 'secret12', roles: ['sysadmin'] },
  });
  assert.equal(anon.status, 401, 'no token: we do not know who is asking');

  const student = await call('POST', '/auth/login', { body: { username: 'sonam', password: 'student123' } });
  const asStudent = await call('POST', '/auth/register', {
    body: { username: 'sneaky2', password: 'secret12', roles: ['admin-staff'] }, token: student.body.token,
  });
  assert.equal(asStudent.status, 403, 'a student is known, and not allowed');

  const admin = await call('POST', '/auth/login', { body: { username: 'admin', password: 'admin123' } });
  const asAdmin = await call('POST', '/auth/register', {
    body: { username: 'new.lecturer', password: 'secret12', roles: ['lecturer'] }, token: admin.body.token,
  });
  assert.equal(asAdmin.status, 201, 'a sysadmin may create staff accounts');
});

test('sign-up refuses a taken username, a reused student number and a bad student number', async () => {
  const taken = await call('POST', '/auth/register', { body: { username: 'SONAM', password: 'secret12' } });
  assert.equal(taken.status, 409);
  const reused = await call('POST', '/auth/register', {
    body: { username: 'someone.else', password: 'secret12', studentId: '02240101' },
  });
  assert.equal(reused.body.error, 'STUDENT_EXISTS');
  const badId = await call('POST', '/auth/register', {
    body: { username: 'someone.new', password: 'secret12', studentId: '123' },
  });
  assert.equal(badId.status, 400);
});
