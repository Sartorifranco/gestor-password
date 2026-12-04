const crypto = require('crypto');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { MIN_PIN_LENGTH, normalizeUsername, usernameToEmail, pinToPassword } = require('./credentials');

initializeApp();

const MEMBERS = 'bacarpass_members';
const ITEMS = 'bacarpass_items';
const SHARE_ATTEMPTS = 'bacarpass_share_attempts';
const AUDIT = 'bacarpass_audit';
const REGION = 'southamerica-east1';

// Failed PIN attempts allowed per share before locking; each further failure doubles the lock.
const FREE_PIN_FAILURES = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;
const MAX_LOCK_DOUBLINGS = 10;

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

exports.bacarpassRegister = onCall({ region: REGION }, async (request) => {
  const data = request.data || {};
  const uid = await createMember({
    username: text(data.username, 'Usuario', { min: 2, max: 60 }),
    pin: pin(data.pin),
    fullName: text(data.fullName, 'Nombre completo', { min: 2 }),
    area: text(data.area, 'Área', { optional: true }),
    role: 'user',
  });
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

// ── Credenciales compartidas ─────────────────────────────────────────────
// Quien recibe una credencial compartida no tiene lectura en bacarpass_items:
// ve el listado sin secretos y obtiene la contraseña solo con el PIN correcto.

const millis = (ts) => (ts && typeof ts.toMillis === 'function' ? ts.toMillis() : null);

const shareFor = (item, uid) =>
  item && item.ownerUid !== uid && Array.isArray(item.sharedWithUids) && item.sharedWithUids.includes(uid)
    ? (item.sharedAccess || []).find((s) => s && s.targetUid === uid) || null
    : null;

const itemIdArg = (value) => {
  if (typeof value !== 'string' || !value || value.length > 1500 || value.includes('/') || value === '.' || value === '..' || /^__.*__$/.test(value)) {
    throw new HttpsError('invalid-argument', 'Credencial inválida.');
  }
  return value;
};

const samePin = (given, stored) => {
  const digest = (v) => crypto.createHash('sha256').update(v, 'utf8').digest();
  return typeof stored === 'string' && stored.length > 0 && crypto.timingSafeEqual(digest(given), digest(stored));
};

function sharedSummary(snap, share) {
  const d = snap.data();
  return {
    id: snap.id,
    title: d.title || '',
    username: d.username || '',
    url: d.url || '',
    tag: d.tag || '',
    createdBy: d.createdBy || '',
    ownerUid: d.ownerUid,
    createdAt: millis(d.createdAt),
    updatedAt: millis(d.updatedAt),
    sharedAt: millis(share.sharedAt),
  };
}

async function openShare(db, uid, itemId, givenPin) {
  const itemRef = db.collection(ITEMS).doc(itemId);
  const attemptsRef = db.collection(SHARE_ATTEMPTS).doc(`${itemId}_${uid}`);
  const auditRef = db.collection(AUDIT).doc();

  return db.runTransaction(async (tx) => {
    const [itemSnap, attemptsSnap] = await Promise.all([tx.get(itemRef), tx.get(attemptsRef)]);
    const item = itemSnap.exists ? itemSnap.data() : null;
    const share = shareFor(item, uid);
    const audit = (outcome) =>
      tx.create(auditRef, { action: 'openShare', itemId, uid, ownerUid: item?.ownerUid ?? null, outcome, at: FieldValue.serverTimestamp() });

    if (!share) {
      audit('not-shared');
      return { outcome: 'not-shared' };
    }

    // A new share from the owner (different sharedAt) starts a fresh attempt counter.
    const sharedAt = millis(share.sharedAt);
    const prev = attemptsSnap.exists && attemptsSnap.data().sharedAt === sharedAt ? attemptsSnap.data() : {};
    const failures = prev.failures || 0;
    const now = Date.now();

    if ((prev.lockedUntil || 0) > now) {
      audit('locked');
      return { outcome: 'locked', retryAt: prev.lockedUntil };
    }

    if (!samePin(givenPin, share.accessPin)) {
      const next = failures + 1;
      const lockedUntil = next >= FREE_PIN_FAILURES ? now + PIN_LOCK_MS * 2 ** Math.min(next - FREE_PIN_FAILURES, MAX_LOCK_DOUBLINGS) : 0;
      tx.set(attemptsRef, { itemId, uid, sharedAt, failures: next, lockedUntil, updatedAt: FieldValue.serverTimestamp() });
      audit('wrong-pin');
      return { outcome: 'wrong-pin', retryAt: lockedUntil || null };
    }

    if (attemptsSnap.exists) tx.delete(attemptsRef);
    audit('ok');
    return { outcome: 'ok', secret: { passwordValue: item.passwordValue || '', notes: item.notes || '' } };
  });
}

exports.bacarpassShared = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sesión requerida.');
  const uid = request.auth.uid;
  const db = getFirestore();
  const caller = await db.collection(MEMBERS).doc(uid).get();
  if (!caller.exists) throw new HttpsError('permission-denied', 'No tenés permisos para esta acción.');

  const data = request.data || {};
  switch (data.action) {
    case 'list': {
      const snap = await db.collection(ITEMS).where('sharedWithUids', 'array-contains', uid).get();
      const items = [];
      for (const d of snap.docs) {
        const share = shareFor(d.data(), uid);
        if (share) items.push(sharedSummary(d, share));
      }
      return { items };
    }
    case 'open': {
      const itemId = itemIdArg(data.itemId);
      if (typeof data.pin !== 'string' || !data.pin || data.pin.length > 64) {
        throw new HttpsError('invalid-argument', 'PIN inválido.');
      }
      // Throw only after the transaction commits so failed attempts and the audit entry persist.
      const result = await openShare(db, uid, itemId, data.pin);
      switch (result.outcome) {
        case 'ok':
          return result.secret;
        case 'not-shared':
          throw new HttpsError('permission-denied', 'Esta credencial no está compartida contigo.');
        case 'locked':
          throw new HttpsError('resource-exhausted', 'Demasiados intentos con PIN incorrecto. Probá más tarde o pedile al propietario que vuelva a compartirla.', { retryAt: result.retryAt });
        default:
          throw new HttpsError('permission-denied', 'PIN incorrecto.', { retryAt: result.retryAt });
      }
    }
    default:
      throw new HttpsError('invalid-argument', 'Acción desconocida.');
  }
});
