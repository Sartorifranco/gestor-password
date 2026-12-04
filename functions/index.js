const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { MIN_PIN_LENGTH, normalizeUsername, usernameToEmail, pinToPassword } = require('./credentials');

initializeApp();

const MEMBERS = 'bacarpass_members';
const RATE_LIMITS = 'bacarpass_rate_limits';
const REGION = 'southamerica-east1';

// Account creation quota, shared by bacarpassRegister and bacarpassAdmin/createUser,
// counted per caller uid and per client IP in a fixed window.
const ACCOUNT_CREATE_LIMIT = 5;
const ACCOUNT_CREATE_WINDOW_MS = 10 * 60 * 1000;

const text = (value, field, { min = 1, max = 80, optional = false } = {}) => {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v && optional) return '';
  if (v.length < min || v.length > max) {
    throw new HttpsError('invalid-argument', `El campo "${field}" debe tener entre ${min} y ${max} caracteres.`);
  }
  return v;
};

const pin = (value) => {
  if (typeof value !== 'string' || value.length < MIN_PIN_LENGTH || value.length > 64) {
    throw new HttpsError('invalid-argument', `El PIN debe tener al menos ${MIN_PIN_LENGTH} caracteres.`);
  }
  return value;
};

const callerIp = (request) => {
  const raw = request.rawRequest?.ip || request.rawRequest?.socket?.remoteAddress || '';
  return String(raw).replace(/[^0-9a-fA-F:.]/g, '').slice(0, 64) || 'unknown';
};

// Checks the caller's admin role and takes one slot from the caller's and the IP's
// quota in the same transaction, so a demoted admin or a concurrent burst cannot
// slip between the check and the account creation.
async function reserveAccountCreation(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sesión requerida.');
  const db = getFirestore();
  const callerRef = db.collection(MEMBERS).doc(request.auth.uid);
  const bucketRefs = [`uid:${request.auth.uid}`, `ip:${callerIp(request)}`].map((key) => db.collection(RATE_LIMITS).doc(key));

  await db.runTransaction(async (tx) => {
    const [caller, ...buckets] = await tx.getAll(callerRef, ...bucketRefs);
    if (!caller.exists || caller.data().role !== 'admin') {
      throw new HttpsError('permission-denied', 'Solo un administrador puede crear cuentas.');
    }
    const now = Date.now();
    const updates = buckets.map((bucket) => {
      const prev = bucket.exists ? bucket.data() : null;
      const fresh = !prev || typeof prev.windowStart !== 'number' || now - prev.windowStart >= ACCOUNT_CREATE_WINDOW_MS;
      const count = fresh ? 0 : Number(prev.count) || 0;
      if (count >= ACCOUNT_CREATE_LIMIT) {
        throw new HttpsError('resource-exhausted', 'Se alcanzó el límite de altas. Esperá unos minutos y volvé a intentar.');
      }
      return { windowStart: fresh ? now : prev.windowStart, count: count + 1 };
    });
    buckets.forEach((bucket, i) => tx.set(bucket.ref, updates[i]));
  });
}

async function createMember({ username, pin: rawPin, fullName, area, role }) {
  const email = usernameToEmail(username);
  let user;
  try {
    user = await getAuth().createUser({ email, password: pinToPassword(rawPin), displayName: fullName });
  } catch (err) {
    if (err.code === 'auth/email-already-exists') {
      throw new HttpsError('already-exists', 'Ese nombre de usuario ya está en uso.');
    }
    throw err;
  }
  await getFirestore().collection(MEMBERS).doc(user.uid).set({
    username,
    usernameLower: normalizeUsername(username),
    fullName,
    area,
    role,
    createdAt: FieldValue.serverTimestamp(),
  });
  return user.uid;
}

// Members are provisioned by an administrator; there is no public self-registration.
exports.bacarpassRegister = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sesión requerida.');
  const data = request.data || {};
  const member = {
    username: text(data.username, 'Usuario', { min: 2, max: 60 }),
    pin: pin(data.pin),
    fullName: text(data.fullName, 'Nombre completo', { min: 2 }),
    area: text(data.area, 'Área', { optional: true }),
    role: 'user',
  };
  await reserveAccountCreation(request);
  const uid = await createMember(member);
  return { uid };
});

exports.bacarpassAdmin = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sesión requerida.');
  const caller = await getFirestore().collection(MEMBERS).doc(request.auth.uid).get();
  if (!caller.exists || caller.data().role !== 'admin') {
    throw new HttpsError('permission-denied', 'Solo un administrador puede hacer esto.');
  }

  const data = request.data || {};
  const targetUid = () => {
    const uid = text(data.uid, 'uid', { max: 128 });
    if (uid === request.auth.uid) {
      throw new HttpsError('failed-precondition', 'No podés aplicar esta acción sobre tu propia cuenta.');
    }
    return uid;
  };

  switch (data.action) {
    case 'createUser': {
      const member = {
        username: text(data.username, 'Usuario', { min: 2, max: 60 }),
        pin: pin(data.pin),
        fullName: text(data.fullName, 'Nombre completo', { min: 2 }),
        area: text(data.area, 'Área', { optional: true }),
        role: data.role === 'admin' ? 'admin' : 'user',
      };
      await reserveAccountCreation(request);
      const uid = await createMember(member);
      return { uid };
    }
    case 'resetPin': {
      await getAuth().updateUser(targetUid(), { password: pinToPassword(pin(data.pin)) });
      return { ok: true };
    }
    case 'setRole': {
      const role = data.role === 'admin' ? 'admin' : 'user';
      await getFirestore().collection(MEMBERS).doc(targetUid()).update({ role });
      return { ok: true };
    }
    case 'deleteUser': {
      const uid = targetUid();
      await getFirestore().collection(MEMBERS).doc(uid).delete();
      await getAuth().deleteUser(uid).catch((err) => {
        if (err.code !== 'auth/user-not-found') throw err;
      });
      return { ok: true };
    }
    default:
      throw new HttpsError('invalid-argument', 'Acción desconocida.');
  }
});
