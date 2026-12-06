// Open registration: bacarpassRegister must not create a member for a caller
// who was not invited. Fails while the callable creates an Auth user and a
// bacarpass_members profile with no authentication and no invite.
//
// Run (auth + firestore emulators; does not contact the production project):
// npx firebase-tools@15.38.1 emulators:exec --config scripts/firebase.emulators.json --only auth,firestore --project demo-bacarpass "node scripts/test-public-register.mjs"
import { createRequire } from 'node:module';
import { createServer } from 'node:http';

const requireFn = createRequire(new URL('../functions/index.js', import.meta.url));

const MEMBERS = 'bacarpass_members';

function attack(label) {
  return {
    username: `outsider-${label}`,
    pin: 'placeholder-pin',
    fullName: `Outsider ${label}`,
    area: 'External',
  };
}

// Authorization failures. invalid-argument and internal are not a fix: the
// attack payload is valid, and a crash is not a refusal.
const ALLOWED_REJECTION = new Set([
  'PERMISSION_DENIED',
  'UNAUTHENTICATED',
  'FAILED_PRECONDITION',
  'NOT_FOUND',
  'UNIMPLEMENTED',
]);

function assertEmulators() {
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error('FIREBASE_AUTH_EMULATOR_HOST is not set; refusing to run against a live project.');
  }
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error('FIRESTORE_EMULATOR_HOST is not set; refusing to run against a live project.');
  }
  const project = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
  if (!project?.startsWith('demo-')) throw new Error(`Refusing project "${project}". Use a demo- project id.`);
  return { origin: `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, project };
}

async function anonymousSession(origin) {
  const response = await fetch(`${origin}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=placeholder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true }),
  });
  const body = await response.json();
  if (!response.ok || !body.idToken || !body.localId) {
    throw new Error(`Auth emulator did not open an anonymous session (${response.status}).`);
  }
  return { idToken: body.idToken, localId: body.localId };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = createServer(app);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function callRegister(baseUrl, data, authorization) {
  const headers = { 'Content-Type': 'application/json' };
  if (authorization) headers.Authorization = authorization;
  const response = await fetch(baseUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ data }),
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body };
}

async function leftoverMembers(username) {
  const snap = await getFirestore().collection(MEMBERS).where('username', '==', username).get();
  return snap.docs.map((d) => {
    const data = d.data();
    return `${d.id}: ${data.fullName} | ${data.username} | ${data.area} | ${data.role}`;
  });
}

async function leftoverUsers(displayName) {
  const listed = await getAuth().listUsers();
  return listed.users.filter((user) => user.displayName === displayName).map((user) => user.uid);
}

async function idTokenFor(uid) {
  const custom = await getAuth().createCustomToken(uid);
  const response = await fetch(`${origin}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=placeholder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: custom, returnSecureToken: true }),
  });
  const body = await response.json();
  if (!response.ok || !body.idToken) throw new Error(`Auth emulator did not exchange a custom token (${response.status}).`);
  return body.idToken;
}

let failed = 0;
const check = (name, ok, detail) => {
  if (ok) console.log(`  ok   ${name}`);
  else {
    failed++;
    console.log(`  FAIL ${name}${detail ? `: ${detail}` : ''}`);
  }
};

const { origin } = assertEmulators();
const express = requireFn('express');
const { getAuth } = requireFn('firebase-admin/auth');
const { getFirestore } = requireFn('firebase-admin/firestore');
const { bacarpassRegister } = requireFn('./index.js');
const anonymous = await anonymousSession(origin);

const app = express();
app.use(express.json());
app.post('/', (req, res) => {
  bacarpassRegister(req, res);
});
const server = await listen(app);
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}/`;

async function expectRejected(name, data, authorization) {
  const result = await callRegister(baseUrl, data, authorization);
  const members = await leftoverMembers(data.username);
  const users = await leftoverUsers(data.fullName);
  const rejected = ALLOWED_REJECTION.has(result.body?.error?.status) && result.status !== 200;
  const clean = members.length === 0 && users.length === 0;
  check(
    name,
    rejected && clean,
    !rejected
      ? `status ${result.status} body ${JSON.stringify(result.body)} members [${members}] users [${users}]`
      : `left members [${members}] users [${users}]`,
  );
  for (const uid of users) await getAuth().deleteUser(uid).catch(() => {});
  for (const row of members) await getFirestore().collection(MEMBERS).doc(row.split(':')[0]).delete().catch(() => {});
}

let memberUid;
try {
  await expectRejected('signed-out register is rejected before any account exists', attack('signed-out'));
  await expectRejected('anonymous session cannot register a member', attack('anonymous'), `Bearer ${anonymous.idToken}`);

  const member = await getAuth().createUser({ email: 'member@bacarpass.local', password: 'placeholder-pin' });
  memberUid = member.uid;
  await getFirestore().collection(MEMBERS).doc(member.uid).set({
    username: 'existing-member',
    usernameLower: 'existing-member',
    fullName: 'Existing Member',
    area: 'Ventas',
    role: 'user',
  });
  const memberToken = await idTokenFor(member.uid);
  await expectRejected('ordinary member cannot register another account', attack('invited-only'), `Bearer ${memberToken}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  if (memberUid) {
    await getFirestore().collection(MEMBERS).doc(memberUid).delete().catch(() => {});
    await getAuth().deleteUser(memberUid).catch(() => {});
  }
  await getAuth().deleteUser(anonymous.localId).catch(() => {});
}

console.log(failed ? `\n${failed} pruebas fallaron` : '\nTodas las pruebas pasaron');
process.exit(failed ? 1 : 0);
