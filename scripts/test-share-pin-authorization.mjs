// Security spec for shared vault entries.
//
// A share recipient may learn that an entry was shared. The recipient must not
// receive the current password, any previous password, or any share PIN from
// Firestore. Those values stay readable by the owner and by administrators.
// The on-screen PIN prompt is not a substitute: none of the reads below send a PIN.
//
// This fails while a recipient can read those fields. It passes once that read is gone.
//
// Run from the repo root, with the Firestore emulator (this loads firestore.rules):
//   firebase emulators:exec --only firestore --project demo-bacarpass -- "node scripts/test-share-pin-authorization.mjs"

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { initializeApp } from 'firebase/app';
import {
  collection,
  connectFirestoreEmulator,
  doc,
  getDoc,
  initializeFirestore,
  onSnapshot,
  query,
  setDoc,
  where,
} from 'firebase/firestore';
import { assertFails, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { requiresPin } from '../src/lib/access.ts';

const PROJECT_ID = 'demo-bacarpass';
const ITEMS = 'bacarpass_items';

// Obvious placeholders. These stand in for vault secrets; they are not real credentials.
const CURRENT = 'placeholder-current';
const PREVIOUS = 'placeholder-previous';
const PIN_FOR_RECIPIENT = 'placeholder-pin-recipient';
const PIN_FOR_COWORKER = 'placeholder-pin-coworker';
const OTHER_CURRENT = 'placeholder-other-item';
const OTHER_PIN = 'placeholder-other-pin';

const MARKERS = [CURRENT, PREVIOUS, PIN_FOR_RECIPIENT, PIN_FOR_COWORKER, OTHER_CURRENT, OTHER_PIN];

const owner = member('owner-1', 'owner', 'user');
const recipient = member('recipient-1', 'recipient', 'user');
const coworker = member('coworker-1', 'coworker', 'user');
const outsider = member('outsider-1', 'outsider', 'user');
const admin = member('admin-1', 'admin', 'admin');
const STRANGER_UID = 'stranger-1';

function member(id, username, role) {
  return { id, username, fullName: username, role, area: 'qa' };
}

function leakPaths(value, path = '') {
  const found = [];
  if (typeof value === 'string') {
    if (MARKERS.some((marker) => value.includes(marker))) found.push(path || '(value)');
    return found;
  }
  if (!value || typeof value !== 'object') return found;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => found.push(...leakPaths(entry, `${path}[${index}]`)));
    return found;
  }
  for (const [key, child] of Object.entries(value)) {
    const next = path ? `${path}.${key}` : key;
    if (key === 'passwordValue' || key === 'accessPin') found.push(next);
    if (key === 'history' && Array.isArray(child) && child.length > 0) found.push(next);
    found.push(...leakPaths(child, next));
  }
  return found;
}

function assertNoSecrets(value, label) {
  const leaks = [...new Set(leakPaths(value))];
  if (leaks.length) throw new Error(`${label} disclosed secret fields: ${leaks.join(', ')}`);
}

function assertHasSecrets(value, markers, label) {
  const blob = JSON.stringify(value ?? null);
  if (markers.some((marker) => !blob.includes(marker))) {
    throw new Error(`${label} did not return the secret fields the owner stored`);
  }
}

function containsMarker(value, marker) {
  return JSON.stringify(value ?? null).includes(marker);
}

function isPermissionDenied(err) {
  const code = String(err?.code || '').toLowerCase();
  const message = String(err?.message || '').toLowerCase();
  return code === 'permission-denied' || code === 'permission_denied' || message.includes('permission');
}

function authedDb(uid) {
  const app = initializeApp({ projectId: PROJECT_ID, apiKey: 'placeholder' }, `share-authz-${uid}`);
  // Long polling avoids a first-stream gRPC framing error from the emulator.
  // The snapshot is still the Listen API useVault uses, and rules still apply.
  const db = initializeFirestore(app, { experimentalForceLongPolling: true });
  const hostPort = process.env.FIRESTORE_EMULATOR_HOST;
  if (!hostPort) throw new Error('FIRESTORE_EMULATOR_HOST is not set. Run this script under firebase emulators:exec.');
  const [host, port] = hostPort.split(':');
  connectFirestoreEmulator(db, host, Number(port), {
    mockUserToken: { sub: uid, user_id: uid },
  });
  return db;
}

async function loadWriters() {
  const dir = mkdtempSync(join(tmpdir(), 'share-authz-'));
  const entry = join(dir, 'entry.mjs');
  // Keep the bundle inside this package so Node can resolve the firebase dependency.
  const outfile = join(process.cwd(), 'scripts/.share-authz-bundle.mjs');
  const shim = join(process.cwd(), 'scripts/share-authz-firebase-shim.mjs');
  writeFileSync(
    entry,
    `export { createCredential, updateCredential, shareCredential } from ${JSON.stringify(join(process.cwd(), 'src/lib/api.ts'))};\n` +
      `export { useFirestore } from ${JSON.stringify(shim)};\n`,
  );
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    plugins: [
      {
        name: 'shim-hosted-firebase',
        setup(build) {
          build.onResolve({ filter: /^\.\/firebase$/ }, (args) => {
            if (args.importer.includes(`${join('src', 'lib', 'api.ts')}`)) return { path: shim };
          });
        },
      },
    ],
    external: ['firebase/auth', 'firebase/firestore', 'firebase/app', 'firebase/functions'],
  });
  try {
    return await import(pathToFileURL(outfile).href);
  } finally {
    rmSync(outfile, { force: true });
  }
}

function once(ref) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error('listener timed out'));
    }, 15000);
    const unsub = onSnapshot(
      ref,
      (snap) => {
        clearTimeout(timer);
        unsub();
        resolve(snap);
      },
      (err) => {
        clearTimeout(timer);
        unsub();
        reject(err);
      },
    );
  });
}

// Same queries as src/hooks/useVault.ts. Administrators subscribe to every
// item. Everyone else subscribes to items they own and items shared with them.
function vaultQueries(db, who) {
  const itemsRef = collection(db, ITEMS);
  if (who.role === 'admin') return [itemsRef];
  return [
    query(itemsRef, where('ownerUid', '==', who.id)),
    query(itemsRef, where('sharedWithUids', 'array-contains', who.id)),
  ];
}

async function loadVault(db, who) {
  const merged = new Map();
  for (const ref of vaultQueries(db, who)) {
    let snap;
    try {
      snap = await once(ref);
    } catch (err) {
      if (isPermissionDenied(err)) continue;
      throw err;
    }
    for (const document of snap.docs) {
      merged.set(document.id, { id: document.id, ...document.data() });
    }
  }
  return [...merged.values()];
}

async function readItem(db, id) {
  try {
    const snap = await getDoc(doc(db, ITEMS, id));
    return snap.exists() ? { id: snap.id, ...snap.data() } : null;
  } catch (err) {
    if (isPermissionDenied(err)) return null;
    throw err;
  }
}

async function ownedItem(db, who, title) {
  const items = await loadVault(db, who);
  const found = items.find((item) => item.ownerUid === who.id && item.title === title);
  if (!found) throw new Error(`owner vault is missing ${title}`);
  return found;
}

function inputOf(item) {
  return {
    title: item.title,
    username: item.username,
    passwordValue: item.passwordValue,
    url: item.url,
    tag: item.tag,
    notes: item.notes ?? '',
  };
}

const env = await initializeTestEnvironment({
  projectId: PROJECT_ID,
  firestore: { rules: readFileSync('firestore.rules', 'utf8') },
});

await env.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  for (const who of [owner, recipient, coworker, outsider, admin]) {
    await setDoc(doc(db, 'bacarpass_members', who.id), {
      username: who.username,
      fullName: who.fullName,
      role: who.role,
      area: who.area,
    });
  }
});

const writers = await loadWriters();
const { createCredential, updateCredential, shareCredential, useFirestore } = writers;

const ownerDb = authedDb(owner.id);
const recipientDb = authedDb(recipient.id);
const coworkerDb = authedDb(coworker.id);
const outsiderDb = authedDb(outsider.id);
const adminDb = authedDb(admin.id);
const strangerDb = authedDb(STRANGER_UID);

useFirestore(ownerDb);

await createCredential(
  {
    title: 'Shared entry',
    username: 'placeholder-account',
    passwordValue: PREVIOUS,
    url: 'https://example.invalid/shared',
    tag: 'folder',
    notes: '',
  },
  owner,
);
let shared = await ownedItem(ownerDb, owner, 'Shared entry');
await updateCredential(shared, { ...inputOf(shared), passwordValue: CURRENT }, owner);
shared = await ownedItem(ownerDb, owner, 'Shared entry');
await shareCredential(shared, recipient, PIN_FOR_RECIPIENT);
shared = await ownedItem(ownerDb, owner, 'Shared entry');
await shareCredential(shared, coworker, PIN_FOR_COWORKER);
shared = await ownedItem(ownerDb, owner, 'Shared entry');

await createCredential(
  {
    title: 'Other entry',
    username: 'placeholder-account',
    passwordValue: OTHER_CURRENT,
    url: 'https://example.invalid/other',
    tag: 'folder',
    notes: '',
  },
  owner,
);
let other = await ownedItem(ownerDb, owner, 'Other entry');
await shareCredential(other, coworker, OTHER_PIN);
other = await ownedItem(ownerDb, owner, 'Other entry');

const cases = [
  [
    'owner still receives the current password, the previous password, and every share PIN',
    async () => {
      const item = await readItem(ownerDb, shared.id);
      assertHasSecrets(item, [CURRENT, PREVIOUS, PIN_FOR_RECIPIENT, PIN_FOR_COWORKER], 'owner get');
    },
  ],
  [
    'administrator still receives secret fields on the shared entry',
    async () => {
      const items = await loadVault(adminDb, admin);
      const item = items.find((entry) => entry.id === shared.id);
      assertHasSecrets(item, [CURRENT, PREVIOUS, PIN_FOR_RECIPIENT, PIN_FOR_COWORKER], 'admin vault');
    },
  ],
  [
    'recipient vault listener returns no current password, previous password, or share PIN',
    async () => {
      const items = await loadVault(recipientDb, recipient);
      assertNoSecrets(items, 'recipient listener');
      assertNoSecrets(
        items.filter((item) => requiresPin(item, recipient)),
        'recipient listener while the client PIN gate would lock the entry',
      );
    },
  ],
  [
    'recipient direct read of the shared entry returns no secret fields',
    async () => {
      assertNoSecrets(await readItem(recipientDb, shared.id), 'recipient get of the shared entry');
    },
  ],
  [
    'recipient read of one entry does not return a different entry, shared or not',
    async () => {
      const item = await readItem(recipientDb, shared.id);
      if (containsMarker(item, OTHER_CURRENT) || containsMarker(item, OTHER_PIN)) {
        throw new Error('recipient read of the shared entry included a different entry\'s secret fields');
      }
      const foreign = await readItem(recipientDb, other.id);
      if (foreign) throw new Error('recipient could read an entry that was not shared with them');
    },
  ],
  [
    'second share recipient vault listener returns no secret fields',
    async () => {
      assertNoSecrets(await loadVault(coworkerDb, coworker), 'coworker listener');
    },
  ],
  [
    'second share recipient direct read returns no secret fields for either shared entry',
    async () => {
      const first = await readItem(coworkerDb, shared.id);
      const second = await readItem(coworkerDb, other.id);
      assertNoSecrets(first, 'coworker get of the first shared entry');
      assertNoSecrets(second, 'coworker get of the second shared entry');
      if (containsMarker(first, OTHER_CURRENT) || containsMarker(first, OTHER_PIN)) {
        throw new Error('read of the first shared entry included the second entry\'s secret fields');
      }
      if (containsMarker(second, CURRENT) || containsMarker(second, PREVIOUS) || containsMarker(second, PIN_FOR_RECIPIENT)) {
        throw new Error('read of the second shared entry included the first entry\'s secret fields');
      }
    },
  ],
  [
    'a member who was not added to the share cannot read the entry',
    async () => {
      await assertFails(getDoc(doc(outsiderDb, ITEMS, shared.id)));
    },
  ],
  [
    'an authenticated user who is not a vault member cannot read the entry',
    async () => {
      await assertFails(getDoc(doc(strangerDb, ITEMS, shared.id)));
    },
  ],
];

let failed = 0;
for (const [name, run] of cases) {
  try {
    await run();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}: ${err.message.split('\n')[0]}`);
  }
}

await env.cleanup();
console.log(failed ? `\n${failed} pruebas fallaron` : `\nTodas las pruebas pasaron (${cases.length})`);
process.exit(failed ? 1 : 0);
