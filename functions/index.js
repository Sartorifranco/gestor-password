const crypto = require('crypto');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { MIN_PIN_LENGTH, normalizeUsername, usernameToEmail, pinToPassword } = require('./credentials');

initializeApp();

const MEMBERS = 'bacarpass_members';
const INVITES = 'bacarpass_invites';
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const REGION = 'southamerica-east1';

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

const inviteRef = (code) =>
  getFirestore().collection(INVITES).doc(crypto.createHash('sha256').update(code, 'utf8').digest('hex'));

const invalidInvite = () => new HttpsError('permission-denied', 'La invitación no es válida, venció o ya fue usada.');

// Deletes the invite inside a transaction, so concurrent registrations with the
// same code cannot both get past this point.
async function claimInvite(code) {
  if (typeof code !== 'string' || code.length < 16 || code.length > 128) throw invalidInvite();
  const ref = inviteRef(code);
  const invite = await getFirestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw invalidInvite();
    const data = snap.data();
    if (!(data.expireAt instanceof Timestamp) || data.expireAt.toMillis() <= Date.now()) throw invalidInvite();
    tx.delete(ref);
    return data;
  });
  return { ref, invite };
}

async function requireMember(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sesión requerida.');
  const caller = await getFirestore().collection(MEMBERS).doc(request.auth.uid).get();
  if (!caller.exists) throw new HttpsError('permission-denied', 'Tu cuenta no está habilitada en BacarPass.');
  return caller;
}

exports.bacarpassRegister = onCall({ region: REGION }, async (request) => {
  const data = request.data || {};
  if (typeof data.invite !== 'string' || !data.invite) throw invalidInvite();
  const profile = {
    username: text(data.username, 'Usuario', { min: 2, max: 60 }),
    pin: pin(data.pin),
    fullName: text(data.fullName, 'Nombre completo', { min: 2 }),
    area: text(data.area, 'Área', { optional: true }),
    role: 'user',
  };
  const { ref, invite } = await claimInvite(data.invite);
  try {
    return { uid: await createMember(profile) };
  } catch (err) {
    if (err instanceof HttpsError && err.code === 'already-exists') await ref.create(invite).catch(() => {});
    throw err;
  }
});

exports.bacarpassDirectory = onCall({ region: REGION }, async (request) => {
  await requireMember(request);
  const snap = await getFirestore().collection(MEMBERS).select('username', 'fullName').get();
  return {
    members: snap.docs.map((d) => ({ id: d.id, username: d.get('username') ?? '', fullName: d.get('fullName') ?? '' })),
  };
});

exports.bacarpassAdmin = onCall({ region: REGION }, async (request) => {
  const caller = await requireMember(request);
  if (caller.data().role !== 'admin') {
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
      const role = data.role === 'admin' ? 'admin' : 'user';
      const uid = await createMember({
        username: text(data.username, 'Usuario', { min: 2, max: 60 }),
        pin: pin(data.pin),
        fullName: text(data.fullName, 'Nombre completo', { min: 2 }),
        area: text(data.area, 'Área', { optional: true }),
        role,
      });
      return { uid };
    }
    case 'createInvite': {
      const code = crypto.randomBytes(18).toString('base64url');
      const expireAt = Timestamp.fromMillis(Date.now() + INVITE_TTL_MS);
      await inviteRef(code).create({ createdBy: request.auth.uid, createdAt: FieldValue.serverTimestamp(), expireAt });
      return { code, expiresAt: expireAt.toMillis() };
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
