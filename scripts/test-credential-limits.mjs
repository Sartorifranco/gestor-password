// Fails while any member (or administrator) can store an oversized credential.
// Run:
//   npx --yes firebase-tools@14.26.0 emulators:exec --only firestore --project demo-bacarpass "node scripts/test-credential-limits.mjs"
//
// The writes use the same fields createCredential / updateCredential / shareCredential
// send (src/lib/api.ts). Limits are inclusive. A document that only has title,
// ownerUid, and sharedWithUids still has to be allowed: scripts/test-rules.mjs
// already creates that shape.
//
// Not covered here: a cap on how many credential documents one user can create.
// Rules can bound field sizes and keys; they cannot count a collection, and a
// counter updated beside the credential would reject the single-document creates
// the existing rules tests already perform.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc, updateDoc, Timestamp } from 'firebase/firestore';

const LIMIT = {
  title: 200,
  username: 200,
  passwordValue: 2048,
  url: 2048,
  tag: 80,
  notes: 4096,
  createdBy: 80,
  sharedUid: 128,
  sharedWithCount: 30,
  historyCount: 20,
  historyValue: 2048,
  historyBy: 80,
  shareCount: 30,
  accessPin: 128,
  targetUser: 80,
  targetUid: 128,
};

const fill = (n) => 'a'.repeat(n);

function historyEntry(valueLength, byLength = 4) {
  return { value: fill(valueLength), changedAt: Timestamp.now(), changedBy: fill(byLength) };
}

function shareEntry(pinLength = 4) {
  return {
    targetUser: 'beto',
    targetUid: 'beto',
    accessPin: fill(pinLength),
    sharedAt: Timestamp.now(),
  };
}

function fullCredential(overrides = {}) {
  return {
    title: fill(LIMIT.title),
    username: fill(LIMIT.username),
    passwordValue: fill(LIMIT.passwordValue),
    url: fill(LIMIT.url),
    tag: fill(LIMIT.tag),
    notes: fill(LIMIT.notes),
    createdBy: fill(LIMIT.createdBy),
    ownerUid: 'ana',
    history: [historyEntry(LIMIT.historyValue, LIMIT.historyBy)],
    sharedAccess: [shareEntry(LIMIT.accessPin)],
    sharedWithUids: [fill(LIMIT.sharedUid)],
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
    ...overrides,
  };
}

const env = await initializeTestEnvironment({
  projectId: 'demo-bacarpass',
  firestore: { rules: readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'firestore.rules'), 'utf8') },
});

await env.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  await setDoc(doc(db, 'bacarpass_members/admin1'), { username: 'admin', role: 'admin' });
  await setDoc(doc(db, 'bacarpass_members/ana'), { username: 'ana', role: 'user' });
});

const ana = env.authenticatedContext('ana').firestore();
const admin = env.authenticatedContext('admin1').firestore();

const cases = [
  ['un miembro guarda una credencial en el límite de cada campo', () => assertSucceeds(setDoc(doc(ana, 'bacarpass_items/at-limit'), fullCredential()))],
  ['sigue permitida la credencial mínima que ya usan las otras pruebas', () =>
    assertSucceeds(setDoc(doc(ana, 'bacarpass_items/minimal'), { title: 'N', ownerUid: 'ana', sharedWithUids: [] }))],

  ['title por encima del límite se rechaza', () => assertFails(setDoc(doc(ana, 'bacarpass_items/big-title'), fullCredential({ title: fill(LIMIT.title + 1) })))],
  ['username por encima del límite se rechaza', () => assertFails(setDoc(doc(ana, 'bacarpass_items/big-username'), fullCredential({ username: fill(LIMIT.username + 1) })))],
  ['passwordValue por encima del límite se rechaza', () =>
    assertFails(setDoc(doc(ana, 'bacarpass_items/big-password'), fullCredential({ passwordValue: fill(LIMIT.passwordValue + 1) })))],
  ['url por encima del límite se rechaza', () => assertFails(setDoc(doc(ana, 'bacarpass_items/big-url'), fullCredential({ url: fill(LIMIT.url + 1) })))],
  ['tag por encima del límite se rechaza', () => assertFails(setDoc(doc(ana, 'bacarpass_items/big-tag'), fullCredential({ tag: fill(LIMIT.tag + 1) })))],
  ['notes por encima del límite se rechaza', () => assertFails(setDoc(doc(ana, 'bacarpass_items/big-notes'), fullCredential({ notes: fill(LIMIT.notes + 1) })))],
  ['createdBy por encima del límite se rechaza', () => assertFails(setDoc(doc(ana, 'bacarpass_items/big-createdby'), fullCredential({ createdBy: fill(LIMIT.createdBy + 1) })))],
  ['un uid compartido por encima del límite se rechaza', () =>
    assertFails(setDoc(doc(ana, 'bacarpass_items/big-share-uid'), fullCredential({ sharedWithUids: [fill(LIMIT.sharedUid + 1)] })))],
  ['más uids compartidos que el límite se rechaza', () =>
    assertFails(setDoc(doc(ana, 'bacarpass_items/many-shares'), fullCredential({ sharedWithUids: Array.from({ length: LIMIT.sharedWithCount + 1 }, (_, i) => `u${i}`) })))],
  ['history más larga que el límite se rechaza', () =>
    assertFails(setDoc(doc(ana, 'bacarpass_items/long-history'), fullCredential({ history: Array.from({ length: LIMIT.historyCount + 1 }, () => historyEntry(4)) })))],
  ['history[0].value por encima del límite se rechaza', () =>
    assertFails(setDoc(doc(ana, 'bacarpass_items/hist0'), fullCredential({ history: [historyEntry(LIMIT.historyValue + 1)] })))],
  ['history[1].value por encima del límite se rechaza', () =>
    assertFails(setDoc(doc(ana, 'bacarpass_items/hist1'), fullCredential({ history: [historyEntry(4), historyEntry(LIMIT.historyValue + 1)] })))],
  ['un campo extra dentro de history se rechaza', () =>
    assertFails(setDoc(doc(ana, 'bacarpass_items/hist-extra'), fullCredential({
      history: [{ ...historyEntry(4), padding: fill(LIMIT.notes + 1) }],
    })))],
  ['sharedAccess más larga que el límite se rechaza', () =>
    assertFails(setDoc(doc(ana, 'bacarpass_items/many-access'), fullCredential({ sharedAccess: Array.from({ length: LIMIT.shareCount + 1 }, () => shareEntry()) })))],
  ['sharedAccess[0].accessPin por encima del límite se rechaza', () =>
    assertFails(setDoc(doc(ana, 'bacarpass_items/pin0'), fullCredential({ sharedAccess: [shareEntry(LIMIT.accessPin + 1)] })))],
  ['sharedAccess[1].accessPin por encima del límite se rechaza', () =>
    assertFails(setDoc(doc(ana, 'bacarpass_items/pin1'), fullCredential({ sharedAccess: [shareEntry(4), shareEntry(LIMIT.accessPin + 1)] })))],
  ['un campo desconocido y grande se rechaza', () =>
    assertFails(setDoc(doc(ana, 'bacarpass_items/padding'), fullCredential({ padding: fill(LIMIT.notes + 1) })))],

  ['un administrador tampoco guarda notes por encima del límite', () =>
    assertFails(setDoc(doc(admin, 'bacarpass_items/admin-big'), fullCredential({ ownerUid: 'ana', notes: fill(LIMIT.notes + 1) })))],

  ['el miembro edita notes dentro del límite', async () => {
    await assertSucceeds(setDoc(doc(ana, 'bacarpass_items/editable'), { title: 'N', ownerUid: 'ana', sharedWithUids: [], notes: 'corta' }));
    await assertSucceeds(updateDoc(doc(ana, 'bacarpass_items/editable'), { notes: fill(LIMIT.notes) }));
  }],
  ['el miembro no agranda notes por encima del límite', async () => {
    await assertSucceeds(setDoc(doc(ana, 'bacarpass_items/grow'), { title: 'N', ownerUid: 'ana', sharedWithUids: [], notes: 'corta' }));
    await assertFails(updateDoc(doc(ana, 'bacarpass_items/grow'), { notes: fill(LIMIT.notes + 1) }));
  }],
  ['el miembro no agrega un campo desconocido al editar', async () => {
    await assertSucceeds(setDoc(doc(ana, 'bacarpass_items/edit-extra'), { title: 'N', ownerUid: 'ana', sharedWithUids: [] }));
    await assertFails(updateDoc(doc(ana, 'bacarpass_items/edit-extra'), { padding: fill(LIMIT.notes + 1) }));
  }],
  ['el administrador no agranda passwordValue al editar', async () => {
    await assertSucceeds(setDoc(doc(admin, 'bacarpass_items/admin-edit'), { title: 'N', ownerUid: 'ana', sharedWithUids: [], passwordValue: 'corta' }));
    await assertFails(updateDoc(doc(admin, 'bacarpass_items/admin-edit'), { passwordValue: fill(LIMIT.passwordValue + 1) }));
  }],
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
