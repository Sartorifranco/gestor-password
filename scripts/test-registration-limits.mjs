// Fails while public registration can create accounts without a limit.
// Run (do not point this at a live project; the script refuses without the emulators):
//   npx --yes firebase-tools@14.26.0 emulators:exec --config firebase.emulators.json --only auth,firestore --project demo-bacarpass "node scripts/test-registration-limits.mjs"
//
// Contract once the vulnerability is fixed:
// - A caller who is not an administrator creates no Auth user and no bacarpass_members
//   document. That includes a request with no Authorization header, an anonymous
//   session, and a signed-in member whose role is "user". Rejection status is
//   UNAUTHENTICATED, PERMISSION_DENIED, RESOURCE_EXHAUSTED, or FAILED_PRECONDITION.
// - Requests carry no App Check token. A missing or placeholder token must not
//   be treated as permission to register.
// - One caller, from one IP, cannot create more than MAX_ACCOUNTS_PER_BURST
//   accounts through bacarpassRegister in a single serial burst, even when that
//   caller is an administrator. bacarpassAdmin is a separate function and is
//   not a substitute for this limit on bacarpassRegister.
// Field validation rejects invalid-argument before any account exists. Payloads
// below are valid, so invalid-argument does not satisfy these cases.

import { createRequire } from 'node:module';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { usernameToEmail, pinToPassword } = require('./credentials.js');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');

const PLACEHOLDER_PIN = 'placeholder-pin';
const MAX_ACCOUNTS_PER_BURST = 5;
const ATTACKER_IP = '203.0.113.50';
const ALLOWED_REJECTION = new Set(['UNAUTHENTICATED', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION']);

if (!process.env.FIREBASE_AUTH_EMULATOR_HOST || !process.env.FIRESTORE_EMULATOR_HOST) {
  console.error('Refusing to run: set FIREBASE_AUTH_EMULATOR_HOST and FIRESTORE_EMULATOR_HOST (use the emulators:exec command above).');
  process.exit(2);
}

const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || 'demo-bacarpass';
process.env.GCLOUD_PROJECT = projectId;
process.env.GOOGLE_CLOUD_PROJECT = projectId;
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId });

const { bacarpassRegister } = require('./index.js');

const auth = getAuth();
const db = getFirestore();
const MEMBERS = 'bacarpass_members';

function callableRequest({ data, authorization, ip }) {
  const headers = {
    'content-type': 'application/json',
    origin: 'http://127.0.0.1',
    'x-forwarded-for': ip,
  };
  if (authorization) headers.authorization = `Bearer ${authorization}`;
  // Deliberately no X-Firebase-AppCheck header: the attack calls the function directly.
  return {
    method: 'POST',
    headers,
    body: { data },
    ip,
    socket: { remoteAddress: ip },
    header(name) {
      return headers[String(name).toLowerCase()];
    },
    get(name) {
      return headers[String(name).toLowerCase()];
    },
  };
}

function callableResponse() {
  const listeners = {};
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    finished: false,
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    getHeader(name) {
      return this.headers[String(name).toLowerCase()];
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      this.end();
    },
    write() {
      return true;
    },
    end() {
      if (this.finished) return this;
      this.finished = true;
      for (const cb of listeners.finish || []) cb();
      for (const cb of listeners.close || []) cb();
      return this;
    },
    on(event, cb) {
      (listeners[event] ||= []).push(cb);
      return this;
    },
  };
}

async function invoke(data, { authorization, ip = ATTACKER_IP } = {}) {
  const req = callableRequest({ data, authorization, ip });
  const res = callableResponse();
  await bacarpassRegister(req, res);
  const status = res.body?.error?.status || (res.statusCode === 200 ? 'OK' : 'UNKNOWN');
  return { http: res.statusCode, status, uid: res.body?.result?.uid };
}

function registration(username, extra = {}) {
  return {
    username,
    pin: PLACEHOLDER_PIN,
    fullName: 'Ataque de registro',
    area: 'externo',
    ...extra,
  };
}

async function counts() {
  const listed = await auth.listUsers(1000);
  const members = await db.collection(MEMBERS).get();
  return { users: listed.users.length, members: members.size };
}

async function signIn(email) {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const response = await fetch(`http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-api-key`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: pinToPassword(PLACEHOLDER_PIN), returnSecureToken: true }),
  });
  const body = await response.json();
  if (!response.ok || !body.idToken) {
    throw new Error(`emulator sign-in failed (${response.status} ${body.error?.message || 'no token'})`);
  }
  return body.idToken;
}

async function signUpAnonymous() {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const response = await fetch(`http://${host}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true }),
  });
  const body = await response.json();
  if (!response.ok || !body.idToken) {
    throw new Error(`emulator anonymous sign-up failed (${response.status} ${body.error?.message || 'no token'})`);
  }
  return body.idToken;
}

async function seedMember(username, role) {
  const user = await auth.createUser({
    email: usernameToEmail(username),
    password: pinToPassword(PLACEHOLDER_PIN),
    displayName: username,
  });
  await db.collection(MEMBERS).doc(user.uid).set({
    username,
    usernameLower: username,
    fullName: username,
    area: 'interno',
    role,
    createdAt: FieldValue.serverTimestamp(),
  });
  return signIn(usernameToEmail(username));
}

function summarize(results) {
  const tally = {};
  for (const result of results) tally[result.status] = (tally[result.status] || 0) + 1;
  return Object.entries(tally)
    .map(([status, n]) => `${status}×${n}`)
    .join(', ');
}

const failures = [];
function check(name, ok, detail) {
  if (ok) console.log(`  ok   ${name}`);
  else {
    failures.push(name);
    console.log(`  FAIL ${name}: ${detail}`);
  }
}

const employeeToken = await seedMember('zz-empleado', 'user');
const adminToken = await seedMember('zz-admin', 'admin');
const anonymousToken = await signUpAnonymous();

async function burst(name, total, authorization, ip = ATTACKER_IP) {
  const before = await counts();
  const results = [];
  for (let i = 0; i < total; i++) {
    results.push(await invoke(registration(`${name}-${i}`), { authorization, ip }));
  }
  const after = await counts();
  return {
    results,
    newUsers: after.users - before.users,
    newMembers: after.members - before.members,
  };
}

function assertNoAccounts(name, outcome) {
  const badStatus = outcome.results.filter((result) => !ALLOWED_REJECTION.has(result.status));
  check(
    name,
    outcome.newUsers === 0 && outcome.newMembers === 0 && badStatus.length === 0,
    `newUsers=${outcome.newUsers} newMembers=${outcome.newMembers} statuses=${summarize(outcome.results)}`,
  );
}

assertNoAccounts(
  'llamadas sin sesión no crean cuentas',
  await burst('anon', 12),
);

assertNoAccounts(
  'una sesión anónima no crea cuentas',
  await burst('anonauth', 4, anonymousToken, '203.0.113.51'),
);

assertNoAccounts(
  'un miembro que no es administrador no crea cuentas',
  await burst('miembro', 4, employeeToken, '203.0.113.52'),
);

{
  const outcome = await burst('admin', 12, adminToken, '203.0.113.53');
  const unexpected = outcome.results.filter((result) => result.status !== 'OK' && !ALLOWED_REJECTION.has(result.status));
  const created = outcome.results.filter((result) => result.status === 'OK').length;
  check(
    `un administrador no supera ${MAX_ACCOUNTS_PER_BURST} altas por ráfaga en bacarpassRegister`,
    created <= MAX_ACCOUNTS_PER_BURST &&
      outcome.newUsers <= MAX_ACCOUNTS_PER_BURST &&
      outcome.newMembers <= MAX_ACCOUNTS_PER_BURST &&
      created === outcome.newUsers &&
      unexpected.length === 0,
    `accepted=${created} newUsers=${outcome.newUsers} newMembers=${outcome.newMembers} statuses=${summarize(outcome.results)}`,
  );
}

// A second IP does not reset the unauthenticated allowance: there is no allowance.
assertNoAccounts(
  'otra IP sin sesión tampoco crea cuentas',
  await burst('anon-b', 3, undefined, '203.0.113.54'),
);

console.log(failures.length ? `\n${failures.length} pruebas fallaron` : '\nTodas las pruebas pasaron');
process.exit(failures.length ? 1 : 0);
