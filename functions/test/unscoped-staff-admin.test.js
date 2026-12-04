/**
 * Staff administration must not change Authentication accounts that have no
 * bacarpass_members document. These tests fail while resetPin and deleteUser
 * apply the caller's id with no membership check.
 *
 * Run (from the repository root):
 *   cd functions && npm ci
 *   cd .. && npx -y firebase-tools@13.35.1 emulators:exec --config functions/test/firebase.emulators.json --only auth,firestore --project demo-bacarpass "node --test functions/test/unscoped-staff-admin.test.js"
 *
 * createUser is not covered: it creates a new account from a username the
 * administrator chooses and does not take an existing user id.
 * setRole is covered only to show it already refuses a missing member document.
 */
const assert = require('node:assert/strict');
const { before, test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { pinToPassword, usernameToEmail } = require('../credentials');

const ORIGINAL_PASSWORD = 'placeholder-other-app';
const NEW_PIN = 'placeholder-new';
const ADMIN_PASSWORD = 'placeholder-admin-login';
const MEMBER_PIN = 'placeholder-member';

if (!process.env.FIREBASE_AUTH_EMULATOR_HOST || !process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error('Start the Auth and Firestore emulators before this file. See the command in the file header.');
}
process.env.GCLOUD_PROJECT ||= 'demo-bacarpass';
process.env.GOOGLE_CLOUD_PROJECT ||= process.env.GCLOUD_PROJECT;

const { bacarpassAdmin } = require('../index.js');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');

const MEMBERS = 'bacarpass_members';
const auth = getAuth();
const db = getFirestore();

const membershipReads = [];
const unauthorizedMutations = [];

const docProto = Object.getPrototypeOf(db.collection(MEMBERS).doc('probe'));
const originalGet = docProto.get;
docProto.get = function wrappedGet(...args) {
  return originalGet.apply(this, args).then((snap) => {
    if (this.path === `${MEMBERS}/${this.id}`) {
      membershipReads.push({ id: this.id, exists: snap.exists === true });
    }
    return snap;
  });
};

function noteMutation(uid) {
  const reads = membershipReads.filter((entry) => entry.id === uid);
  const last = reads[reads.length - 1];
  if (!last || last.exists !== true) unauthorizedMutations.push(uid);
}

const originalUpdateUser = auth.updateUser.bind(auth);
auth.updateUser = function wrappedUpdateUser(uid, properties) {
  noteMutation(uid);
  return originalUpdateUser(uid, properties);
};
const originalDeleteUser = auth.deleteUser.bind(auth);
auth.deleteUser = function wrappedDeleteUser(uid) {
  noteMutation(uid);
  return originalDeleteUser(uid);
};

function resetObservations() {
  membershipReads.length = 0;
  unauthorizedMutations.length = 0;
}

function authHost() {
  return process.env.FIREBASE_AUTH_EMULATOR_HOST;
}

async function passwordAccepted(email, password) {
  const response = await fetch(
    `http://${authHost()}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  );
  return response.ok;
}

async function idTokenFor(email, password) {
  const response = await fetch(
    `http://${authHost()}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  );
  if (!response.ok) throw new Error('emulator sign-in failed');
  const body = await response.json();
  if (typeof body.idToken !== 'string' || body.idToken.length === 0) {
    throw new Error('emulator sign-in returned no id token');
  }
  return body.idToken;
}

async function userStillExists(uid) {
  try {
    await auth.getUser(uid);
    return true;
  } catch (err) {
    if (err.code === 'auth/user-not-found') return false;
    throw err;
  }
}

function invokeCallable(authorization, data) {
  resetObservations();
  const headers = {
    'content-type': 'application/json',
    origin: 'http://127.0.0.1',
  };
  if (authorization) headers.authorization = `Bearer ${authorization}`;
  const req = {
    method: 'POST',
    body: { data },
    headers,
    header(name) {
      return headers[String(name).toLowerCase()];
    },
  };
  const sent = { statusCode: 0, body: undefined };
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(key, value) {
      this.headers[key] = value;
    },
    getHeader(key) {
      return this.headers[key];
    },
    status(code) {
      this.statusCode = code;
      sent.statusCode = code;
      return this;
    },
    send(body) {
      sent.body = body;
      sent.statusCode = this.statusCode;
      this.end();
      return this;
    },
    write() {
      return true;
    },
    end() {
      for (const listener of this.listeners.finish || []) listener();
      for (const listener of this.listeners.close || []) listener();
    },
    listeners: {},
    on(event, cb) {
      this.listeners[event] = this.listeners[event] || [];
      this.listeners[event].push(cb);
    },
  };
  return Promise.resolve(bacarpassAdmin(req, res)).then(() => sent);
}

function accepted(response) {
  return response.statusCode === 200 && response.body != null && response.body.error == null && response.body.result != null;
}

function runHandler(authUid, data) {
  resetObservations();
  return bacarpassAdmin.run({
    auth: { uid: authUid, token: { uid: authUid }, rawToken: 'emulator-session' },
    data,
    rawRequest: { body: { data } },
  });
}

let adminUid;
let adminToken;
let memberToken;

async function createAuthUser({ email, password, uid }) {
  const user = await auth.createUser({ email, password, uid });
  return user.uid;
}

async function createOutsider() {
  const suffix = randomBytes(4).toString('hex');
  const email = `other-app-${suffix}@example.com`;
  const uid = `otherapp${suffix}`;
  await createAuthUser({ email, password: ORIGINAL_PASSWORD, uid });
  return { email, uid };
}

async function createVaultMember(role) {
  const suffix = randomBytes(4).toString('hex');
  const username = `${role}-${suffix}`;
  const email = usernameToEmail(username);
  const uid = await createAuthUser({ email, password: role === 'admin' ? ADMIN_PASSWORD : pinToPassword(MEMBER_PIN) });
  await db.collection(MEMBERS).doc(uid).set({
    username,
    usernameLower: username,
    fullName: username,
    area: '',
    role,
  });
  return { uid, email, username };
}

before(async () => {
  const admin = await createVaultMember('admin');
  adminUid = admin.uid;
  adminToken = await idTokenFor(admin.email, ADMIN_PASSWORD);
  const member = await createVaultMember('user');
  memberToken = await idTokenFor(member.email, pinToPassword(MEMBER_PIN));
});

test('resetPin from a vault admin does not replace the password of an authentication user with no member document', async () => {
  const outsider = await createOutsider();
  const response = await invokeCallable(adminToken, { action: 'resetPin', uid: outsider.uid, pin: NEW_PIN });
  assert.equal(await passwordAccepted(outsider.email, pinToPassword(NEW_PIN)), false, 'replacement sign-in was accepted');
  assert.equal(await passwordAccepted(outsider.email, ORIGINAL_PASSWORD), true, 'original sign-in stopped working');
  assert.equal(unauthorizedMutations.length, 0, 'authentication was changed for an id with no existing member document');
  assert.equal(accepted(response), false, 'resetPin completed for an account that is not a vault member');
});

test('deleteUser from a vault admin does not delete an authentication user with no member document', async () => {
  const outsider = await createOutsider();
  const bystander = await createVaultMember('user');
  const response = await invokeCallable(adminToken, { action: 'deleteUser', uid: outsider.uid });
  assert.equal(await userStillExists(outsider.uid), true, 'authentication user was deleted');
  assert.equal(await passwordAccepted(outsider.email, ORIGINAL_PASSWORD), true, 'original sign-in stopped working');
  assert.equal(unauthorizedMutations.length, 0, 'authentication was deleted for an id with no existing member document');
  assert.equal(accepted(response), false, 'deleteUser completed for an account that is not a vault member');
  assert.equal(await userStillExists(bystander.uid), true, 'a different member was deleted');
  const bystanderDoc = await db.collection(MEMBERS).doc(bystander.uid).get();
  assert.equal(bystanderDoc.exists, true, 'a different member document was deleted');
});

test('resetPin does not apply the password change to a different id than the member it resolved', async () => {
  const member = await createVaultMember('user');
  const outsider = await createOutsider();
  let reads = 0;
  const data = {
    action: 'resetPin',
    pin: NEW_PIN,
    get uid() {
      reads += 1;
      return reads === 1 ? member.uid : outsider.uid;
    },
  };
  await runHandler(adminUid, data).catch(() => {});
  assert.equal(await passwordAccepted(outsider.email, ORIGINAL_PASSWORD), true, 'original sign-in stopped working');
  assert.equal(unauthorizedMutations.length, 0, 'password change was not limited to a member id resolved before the change');
  assert.equal(await passwordAccepted(outsider.email, pinToPassword(NEW_PIN)), false, 'replacement sign-in was accepted for a different id');
  assert.equal(await userStillExists(outsider.uid), true, 'a different authentication user was deleted');
});

test('deleteUser does not delete a different id than the member it resolved', async () => {
  const member = await createVaultMember('user');
  const outsider = await createOutsider();
  let reads = 0;
  const data = {
    action: 'deleteUser',
    get uid() {
      reads += 1;
      return reads === 1 ? member.uid : outsider.uid;
    },
  };
  await runHandler(adminUid, data).catch(() => {});
  assert.equal(await userStillExists(outsider.uid), true, 'a different authentication user was deleted');
  assert.equal(unauthorizedMutations.length, 0, 'deletion was not limited to a member id resolved before the deletion');
  assert.equal(await passwordAccepted(outsider.email, ORIGINAL_PASSWORD), true, 'original sign-in stopped working');
  const memberDoc = await db.collection(MEMBERS).doc(member.uid).get();
  if (memberDoc.exists) {
    assert.equal(await userStillExists(member.uid), true, 'member authentication was removed without deleting that same member');
  }
});

test('a vault admin can still reset the pin of a member', async () => {
  const member = await createVaultMember('user');
  const response = await invokeCallable(adminToken, { action: 'resetPin', uid: member.uid, pin: NEW_PIN });
  assert.equal(accepted(response), true, 'resetPin rejected a vault member');
  assert.equal(await passwordAccepted(member.email, pinToPassword(NEW_PIN)), true, 'member sign-in was not updated');
});

test('a vault admin can still delete a member', async () => {
  const member = await createVaultMember('user');
  const response = await invokeCallable(adminToken, { action: 'deleteUser', uid: member.uid });
  assert.equal(accepted(response), true, 'deleteUser rejected a vault member');
  assert.equal(await userStillExists(member.uid), false, 'member authentication was not deleted');
  const doc = await db.collection(MEMBERS).doc(member.uid).get();
  assert.equal(doc.exists, false, 'member document was not deleted');
});

test('a signed-in member who is not an admin cannot reset another authentication user', async () => {
  const outsider = await createOutsider();
  const response = await invokeCallable(memberToken, { action: 'resetPin', uid: outsider.uid, pin: NEW_PIN });
  assert.equal(accepted(response), false, 'resetPin completed for a caller who is not an admin');
  assert.equal(await passwordAccepted(outsider.email, ORIGINAL_PASSWORD), true, 'original sign-in stopped working');
  assert.equal(await passwordAccepted(outsider.email, pinToPassword(NEW_PIN)), false, 'replacement sign-in was accepted');
});

test('setRole does not create a member document or change authentication for an unknown id', async () => {
  const outsider = await createOutsider();
  const response = await invokeCallable(adminToken, { action: 'setRole', uid: outsider.uid, role: 'admin' });
  assert.equal(accepted(response), false, 'setRole completed for an account that is not a vault member');
  const doc = await db.collection(MEMBERS).doc(outsider.uid).get();
  assert.equal(doc.exists, false, 'setRole created a member document');
  assert.equal(await passwordAccepted(outsider.email, ORIGINAL_PASSWORD), true, 'original sign-in stopped working');
  assert.equal(unauthorizedMutations.length, 0, 'setRole changed authentication');
});
