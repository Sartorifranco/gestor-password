// Local stand-in for the Identity Toolkit endpoints this product calls.
// Built from the versions locked in this repo and from the public Auth REST contract:
// - @firebase/auth 1.10.8 signUp() posts /v1/accounts:signUp?key=<web API key>
//   (dist/node/totp-324f49e5.js signUp, _performApiRequest).
// - REST "Sign up with email / password": that request body is email, password,
//   and returnSecureToken. Password sign-in disabled -> OPERATION_NOT_ALLOWED.
//   Duplicate email -> EMAIL_EXISTS. Passwords shorter than 6 characters ->
//   WEAK_PASSWORD (auth error map in the same SDK file).
// - firebase-admin 12.7.0 createUser() posts /accounts with the Admin credential
//   and maps EMAIL_EXISTS to auth/email-already-exists. It does not run beforeCreate.
// - gcip-cloud-functions documents that only the client API triggers beforeCreate.
//   firebase-functions 6.6.0 exposes that handler as __endpoint.blockingTrigger
//   and func.run (v1 auth.js beforeOperation and v2 identity.js beforeOperation).
// - beforeCreate runs before the user record is saved. A thrown error means the
//   record is not written.
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';
import Module from 'node:module';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { usernameToEmail, pinToPassword } = require(join(root, 'functions/credentials.js'));

const MIN_PASSWORD_LENGTH = 6;

export function readWebApiKey() {
  const source = readFileSync(join(root, 'src/lib/firebase.ts'), 'utf8');
  const match = source.match(/apiKey:\s*'([^']*)'/);
  if (!match) throw new Error('Could not find apiKey in src/lib/firebase.ts');
  return match[1];
}

// Same steps as src/lib/credentials.ts usernameToEmail (the copy shipped in the client).
export async function publishedClientEmail(username) {
  const normalized = username.trim().normalize('NFC').toLowerCase();
  const digest = await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized));
  const hex = Buffer.from(digest).toString('hex');
  return `u${hex.slice(0, 40)}@bacarpass.local`;
}

export function serverEmail(username) {
  return usernameToEmail(username);
}

export function issuedPassword(pin) {
  return pinToPassword(pin);
}

function authError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function httpError(status, message) {
  return { status, ok: false, error: { message } };
}

export function createProject() {
  const webApiKey = readWebApiKey();
  // src/lib/api.ts login() is signInWithEmailAndPassword. The REST contract
  // returns OPERATION_NOT_ALLOWED when that provider is disabled, so the
  // product as shipped has the provider enabled.
  const passwordSignInEnabled = true;
  const usersByEmail = new Map();
  const usersByUid = new Map();
  const docs = new Map();
  const migrationWrites = [];
  const armedClientSignUps = [];
  let seq = 0;
  let functionsModule = null;

  function nextUid() {
    seq += 1;
    return `uid-${seq}`;
  }

  function beforeCreateHandlers() {
    if (!functionsModule) return [];
    const handlers = [];
    for (const value of Object.values(functionsModule)) {
      const eventType = value?.__endpoint?.blockingTrigger?.eventType || '';
      if (typeof value?.run !== 'function') continue;
      if (!eventType.includes('user.beforeCreate')) continue;
      handlers.push({ platform: value.__endpoint?.platform || 'gcfv2', run: value.run });
    }
    return handlers;
  }

  async function runBeforeCreate(user) {
    const event = {
      eventType: 'providers/cloud.auth/eventTypes/user.beforeCreate:password',
      authType: 'USER',
      data: user,
    };
    for (const handler of beforeCreateHandlers()) {
      if (handler.platform === 'gcfv1') await handler.run(user, event);
      else await handler.run(event);
    }
  }

  function insertUser(user) {
    usersByEmail.set(user.email, user);
    usersByUid.set(user.uid, user);
    return user;
  }

  async function clientSignUp({ key, email, password }) {
    if (key !== webApiKey) {
      return httpError(400, 'API key not valid. Please pass a valid API key.');
    }
    if (!passwordSignInEnabled) return httpError(400, 'OPERATION_NOT_ALLOWED');
    if (typeof email !== 'string' || !email.includes('@')) return httpError(400, 'INVALID_EMAIL');
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
      return httpError(400, 'WEAK_PASSWORD : Password should be at least 6 characters');
    }
    if (usersByEmail.has(email)) return httpError(400, 'EMAIL_EXISTS');
    const user = { uid: nextUid(), email, password, displayName: undefined, member: false };
    try {
      await runBeforeCreate({
        uid: user.uid,
        email: user.email,
        emailVerified: false,
        disabled: false,
        providerData: [{ providerId: 'password', uid: email }],
      });
    } catch (err) {
      return httpError(400, err.message || 'BLOCKING_FUNCTION_ERROR_RESPONSE');
    }
    insertUser(user);
    return { status: 200, ok: true, localId: user.uid, email, idToken: `placeholder-id-token-${user.uid}`, refreshToken: `placeholder-refresh-${user.uid}`, expiresIn: '3600' };
  }

  async function flushArmed() {
    while (armedClientSignUps.length) {
      const pending = armedClientSignUps.shift();
      await clientSignUp(pending);
    }
  }

  async function adminCreateAccount({ email, password, displayName }) {
    // Admin SDK creation does not run beforeCreate. An armed client sign-up
    // lands at this write, after any earlier lookup the caller already did.
    await flushArmed();
    if (typeof email !== 'string' || !email) throw authError('auth/invalid-email', 'The email address is improperly formatted.');
    if (usersByEmail.has(email)) {
      throw authError('auth/email-already-exists', 'The email address is already in use by another account.');
    }
    if (typeof password === 'string' && password.length < MIN_PASSWORD_LENGTH) {
      throw authError('auth/invalid-password', 'The password must be a string with at least 6 characters.');
    }
    const user = insertUser({ uid: nextUid(), email, password, displayName, member: false });
    return { uid: user.uid, email: user.email, displayName: user.displayName };
  }

  function signInWithPassword({ key, email, password }) {
    if (key !== webApiKey) return httpError(400, 'API key not valid. Please pass a valid API key.');
    if (!passwordSignInEnabled) return httpError(400, 'OPERATION_NOT_ALLOWED');
    const user = usersByEmail.get(email);
    if (!user || user.password !== password) return httpError(400, 'INVALID_PASSWORD');
    return { status: 200, ok: true, localId: user.uid, email };
  }

  const authApi = {
    createUser: (properties) => adminCreateAccount(properties),
    async getUser(uid) {
      const user = usersByUid.get(uid);
      if (!user) throw authError('auth/user-not-found', 'There is no user record corresponding to the provided identifier.');
      return { ...user };
    },
    async getUserByEmail(email) {
      const user = usersByEmail.get(email);
      if (!user) throw authError('auth/user-not-found', 'There is no user record corresponding to the provided email.');
      return { ...user };
    },
    async updateUser(uid, properties) {
      const user = usersByUid.get(uid);
      if (!user) throw authError('auth/user-not-found', 'There is no user record corresponding to the provided identifier.');
      if (typeof properties.password === 'string') {
        if (properties.password.length < MIN_PASSWORD_LENGTH) {
          throw authError('auth/invalid-password', 'The password must be a string with at least 6 characters.');
        }
        user.password = properties.password;
      }
      if (typeof properties.displayName === 'string') user.displayName = properties.displayName;
      if (typeof properties.email === 'string' && properties.email !== user.email) {
        if (usersByEmail.has(properties.email)) {
          throw authError('auth/email-already-exists', 'The email address is already in use by another account.');
        }
        usersByEmail.delete(user.email);
        user.email = properties.email;
        usersByEmail.set(user.email, user);
      }
      return { ...user };
    },
    async deleteUser(uid) {
      const user = usersByUid.get(uid);
      if (!user) throw authError('auth/user-not-found', 'There is no user record corresponding to the provided identifier.');
      usersByUid.delete(uid);
      usersByEmail.delete(user.email);
    },
  };

  function docRef(collectionName, id) {
    const key = `${collectionName}/${id}`;
    return {
      async set(data) {
        docs.set(key, { ...data });
      },
      async update(partial) {
        const current = docs.get(key);
        if (!current) throw Object.assign(new Error('No document to update'), { code: 5 });
        docs.set(key, { ...current, ...partial });
      },
      async delete() {
        docs.delete(key);
      },
      async get() {
        const data = docs.get(key);
        return { exists: data !== undefined, data: () => (data === undefined ? undefined : { ...data }) };
      },
    };
  }

  const firestoreApi = {
    collection(name) {
      return { doc: (id) => docRef(name, id) };
    },
  };

  function loadFunctions() {
    if (functionsModule) return functionsModule;
    const original = Module.prototype.require;
    Module.prototype.require = function patched(id) {
      if (id === 'firebase-admin/app') return { initializeApp() {} };
      if (id === 'firebase-admin/auth') return { getAuth: () => authApi };
      if (id === 'firebase-admin/firestore') {
        return { getFirestore: () => firestoreApi, FieldValue: { serverTimestamp() { return { serverTimestamp: true }; } } };
      }
      return original.apply(this, arguments);
    };
    try {
      functionsModule = require(join(root, 'functions/index.js'));
    } finally {
      Module.prototype.require = original;
    }
    return functionsModule;
  }

  function decodeFields(fields = {}) {
    const out = {};
    for (const [key, value] of Object.entries(fields)) {
      if (value && Object.prototype.hasOwnProperty.call(value, 'stringValue')) out[key] = value.stringValue;
      else out[key] = value;
    }
    return out;
  }

  return {
    webApiKey,
    loadFunctions,
    clientSignUp,
    signInWithPassword,
    armClientSignUp(request) {
      armedClientSignUps.push(request);
    },
    reset() {
      usersByEmail.clear();
      usersByUid.clear();
      docs.clear();
      migrationWrites.length = 0;
      armedClientSignUps.length = 0;
      seq = 0;
    },
    seedMember(uid, { email, password, profile }) {
      insertUser({ uid, email, password, displayName: profile.fullName, member: true });
      docs.set(`bacarpass_members/${uid}`, { ...profile });
    },
    userByEmail(email) {
      const user = usersByEmail.get(email);
      return user ? { uid: user.uid, email: user.email, password: user.password, displayName: user.displayName } : undefined;
    },
    member(uid) {
      const data = docs.get(`bacarpass_members/${uid}`);
      return data ? { ...data } : undefined;
    },
    async handleFetch(url, options = {}) {
      const parsed = new URL(url);
      const headers = options.headers || {};
      const authorization = headers.Authorization || headers.authorization;
      const body = options.body ? JSON.parse(options.body) : {};
      if (parsed.hostname === 'identitytoolkit.googleapis.com') {
        if (parsed.pathname.endsWith('/accounts:signUp')) {
          return json(await clientSignUp({ key: parsed.searchParams.get('key'), authorization, email: body.email, password: body.password }));
        }
        if (parsed.pathname.endsWith('/accounts:signInWithPassword')) {
          return json(signInWithPassword({ key: parsed.searchParams.get('key'), email: body.email, password: body.password }));
        }
        if (parsed.pathname.endsWith('/accounts:lookup')) {
          const email = body.email?.[0];
          const user = email ? usersByEmail.get(email) : undefined;
          return json({ status: 200, ok: true, users: user ? [{ localId: user.uid, email: user.email }] : [] });
        }
        if (parsed.pathname.endsWith('/accounts:update')) {
          try {
            const updated = await authApi.updateUser(body.localId, { password: body.password, displayName: body.displayName, email: body.email });
            return json({ status: 200, ok: true, localId: updated.uid, email: updated.email });
          } catch (err) {
            return json(httpError(400, err.code === 'auth/user-not-found' ? 'USER_NOT_FOUND' : 'EMAIL_EXISTS'));
          }
        }
        if (parsed.pathname.endsWith('/accounts:delete')) {
          try {
            await authApi.deleteUser(body.localId);
            return json({ status: 200, ok: true });
          } catch {
            return json(httpError(400, 'USER_NOT_FOUND'));
          }
        }
        if (parsed.pathname.endsWith('/accounts') && (options.method || 'GET') === 'POST') {
          if (!authorization?.startsWith('Bearer ')) return json(httpError(401, 'UNAUTHENTICATED'));
          try {
            const created = await adminCreateAccount(body);
            return json({ status: 200, ok: true, localId: created.uid, email: created.email });
          } catch (err) {
            const message = err.code === 'auth/email-already-exists' ? 'EMAIL_EXISTS' : 'INVALID_ARGUMENT';
            return json(httpError(400, message));
          }
        }
      }
      if (parsed.hostname === 'firestore.googleapis.com') {
        if (parsed.pathname.endsWith(':commit')) {
          for (const write of body.writes || []) {
            migrationWrites.push(write);
            const name = write.update?.name || '';
            const marker = '/documents/';
            const idx = name.indexOf(marker);
            if (idx === -1) continue;
            const path = name.slice(idx + marker.length);
            docs.set(path, decodeFields(write.update.fields));
          }
          return json({ status: 200, ok: true, writeResults: (body.writes || []).map(() => ({ updateTime: '2026-01-01T00:00:00Z' })) });
        }
        if ((options.method || 'GET') === 'GET') {
          return json({ status: 200, ok: true, ...listCollection(parsed.pathname) });
        }
      }
      throw new Error(`Stand-in refused ${options.method || 'GET'} ${parsed.hostname}${parsed.pathname}`);
    },
    migrationMembers() {
      return migrationWrites
        .filter((write) => (write.update?.name || '').includes('/bacarpass_members/'))
        .map((write) => {
          const name = write.update.name;
          return { uid: name.split('/').pop(), ...decodeFields(write.update.fields) };
        });
    },
    migrationItems() {
      return migrationWrites
        .filter((write) => (write.update?.name || '').includes('/bacarpass_items/'))
        .map((write) => {
          const name = write.update.name;
          return { id: name.split('/').pop(), ...decodeFields(write.update.fields) };
        });
    },
  };

  function listCollection(pathname) {
    if (pathname.endsWith('/app_users')) {
      return {
        documents: [
          {
            name: 'projects/legajosonline-959f6/databases/(default)/documents/artifacts/bacarpass-v1/public/data/app_users/legacy-1',
            fields: {
              username: { stringValue: 'José Peña' },
              pin: { stringValue: '4321' },
              fullName: { stringValue: 'José Peña' },
              area: { stringValue: 'Operaciones' },
              role: { stringValue: 'user' },
            },
          },
        ],
      };
    }
    if (pathname.endsWith('/passwords')) {
      return {
        documents: [
          {
            name: 'projects/legajosonline-959f6/databases/(default)/documents/artifacts/bacarpass-v1/public/data/passwords/item-1',
            fields: {
              title: { stringValue: 'Router' },
              createdBy: { stringValue: 'José Peña' },
              username: { stringValue: 'fixture-user' },
              passwordValue: { stringValue: 'fixture-vault-secret' },
              url: { stringValue: 'https://example.invalid' },
              tag: { stringValue: 'qa' },
              notes: { stringValue: '' },
            },
          },
        ],
      };
    }
    return {};
  }
}

function json(result) {
  const status = result.status ?? (result.ok === false ? 400 : 200);
  const payload = result.ok === false ? { error: result.error } : (({ status: _status, ok: _ok, error: _error, ...rest }) => rest)(result);
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload;
    },
  };
}

export function shippedBundleMentionsSignUp() {
  const assets = join(root, 'dist/assets');
  const files = readdirSync(assets).filter((name) => name.endsWith('.js'));
  const text = files.map((name) => readFileSync(join(assets, name), 'utf8')).join('\n');
  return {
    hasDomain: text.includes('bacarpass.local'),
    hasSignUpEndpoint: text.includes('accounts:signUp'),
  };
}
