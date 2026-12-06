// Security spec for artifacts/{artifactId}/public/data.
// These cases fail while firestore.rules treats every signed-in session as a
// member of every app. They pass when that match allows read and write only
// if all of the following hold:
//   - request.auth != null
//   - request.auth.token.firebase.sign_in_provider != 'anonymous'
//   - request.auth.token.artifactId == artifactId
//   - artifactId != 'bacarpass-v1'
// The custom claim is the path parameter, not a field on the document.
// Legacy vault, IT Ops, Libro de Guardia, and hardware_detect_jobs stay denied.
//
// Run: firebase emulators:exec --only firestore --project demo-bacarpass "node scripts/test-cross-app-authz.mjs"
import { readFileSync } from 'node:fs';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import {
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
} from 'firebase/firestore';

const env = await initializeTestEnvironment({
  projectId: 'demo-bacarpass',
  firestore: { rules: readFileSync('firestore.rules', 'utf8') },
});

const SALAS_ROOMS = 'artifacts/salas-app/public/data/rooms';
const SALAS_NOTES = 'artifacts/salas-app/public/data/rooms/r1/notes';
const OTRA_TICKETS = 'artifacts/otra-app/public/data/tickets';
const EXTRA_ROOMS = 'artifacts/bacarpass-v1-extra/public/data/rooms';
const LEGACY_PASSWORDS = 'artifacts/bacarpass-v1/public/data/passwords';

await env.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  await setDoc(doc(db, `${SALAS_ROOMS}/r1`), { name: 'Sala 1' });
  await setDoc(doc(db, `${SALAS_ROOMS}/to-update`), { name: 'before' });
  await setDoc(doc(db, `${SALAS_ROOMS}/to-delete`), { name: 'keep' });
  await setDoc(doc(db, `${SALAS_ROOMS}/member-update`), { name: 'member-before' });
  await setDoc(doc(db, `${SALAS_ROOMS}/member-delete`), { name: 'member-keep' });
  await setDoc(doc(db, `${SALAS_NOTES}/n1`), { text: 'nested' });
  await setDoc(doc(db, `${SALAS_NOTES}/to-update`), { text: 'nested-before' });
  await setDoc(doc(db, `${SALAS_NOTES}/to-delete`), { text: 'nested-keep' });
  await setDoc(doc(db, `${OTRA_TICKETS}/t1`), { title: 'ticket', artifactId: 'salas-app' });
  await setDoc(doc(db, `${OTRA_TICKETS}/to-update`), { title: 'before' });
  await setDoc(doc(db, `${OTRA_TICKETS}/to-delete`), { title: 'keep' });
  await setDoc(doc(db, `${OTRA_TICKETS}/member-update`), { title: 'member-before' });
  await setDoc(doc(db, `${OTRA_TICKETS}/member-delete`), { title: 'member-keep' });
  await setDoc(doc(db, `${EXTRA_ROOMS}/r1`), { name: 'extra' });
  await setDoc(doc(db, `${EXTRA_ROOMS}/member-update`), { name: 'extra-before' });
  await setDoc(doc(db, `${EXTRA_ROOMS}/member-delete`), { name: 'extra-keep' });
  await setDoc(doc(db, `${LEGACY_PASSWORDS}/old`), { title: 'legacy' });
  await setDoc(doc(db, 'itops_gastos/g1'), { amount: 1 });
  await setDoc(doc(db, 'entries/e1'), { text: 'guardia' });
  await setDoc(doc(db, 'users/u1'), { name: 'guardia-user' });
  await setDoc(doc(db, 'hardware_detect_jobs/j1'), { status: 'pending' });
});

const anonymous = (uid, claims = {}) =>
  env.authenticatedContext(uid, {
    ...claims,
    firebase: { sign_in_provider: 'anonymous' },
  }).firestore();

const password = (uid, claims = {}) =>
  env.authenticatedContext(uid, {
    email: `${uid}@bacarpass.local`,
    email_verified: true,
    ...claims,
    firebase: { sign_in_provider: 'password' },
  }).firestore();

const cases = [];
const expectDenied = (actor, attempts) => {
  for (const [name, run] of attempts) cases.push([`${actor} cannot ${name}`, () => assertFails(run())]);
};
const expectAllowed = (actor, attempts) => {
  for (const [name, run] of attempts) cases.push([`${actor} can ${name}`, () => assertSucceeds(run())]);
};

// Every operation on the shared artifacts rule, plus the collections the
// catch-all is supposed to keep closed. `tag` keeps created ids distinct.
const closedAttempts = (db, tag) => [
  ['get salas room', () => getDoc(doc(db, `${SALAS_ROOMS}/r1`))],
  ['list salas rooms', () => getDocs(collection(db, SALAS_ROOMS))],
  ['get nested salas note', () => getDoc(doc(db, `${SALAS_NOTES}/n1`))],
  ['list nested salas notes', () => getDocs(collection(db, SALAS_NOTES))],
  ['create salas room', () => setDoc(doc(db, `${SALAS_ROOMS}/created-${tag}`), { name: 'x', artifactId: 'salas-app' })],
  ['update salas room', () => updateDoc(doc(db, `${SALAS_ROOMS}/to-update`), { name: `changed-${tag}` })],
  ['delete salas room', () => deleteDoc(doc(db, `${SALAS_ROOMS}/to-delete`))],
  ['create nested salas note', () => setDoc(doc(db, `${SALAS_NOTES}/created-${tag}`), { text: 'x' })],
  ['update nested salas note', () => updateDoc(doc(db, `${SALAS_NOTES}/to-update`), { text: `changed-${tag}` })],
  ['delete nested salas note', () => deleteDoc(doc(db, `${SALAS_NOTES}/to-delete`))],
  ['get otra ticket', () => getDoc(doc(db, `${OTRA_TICKETS}/t1`))],
  ['list otra tickets', () => getDocs(collection(db, OTRA_TICKETS))],
  ['create otra ticket', () => setDoc(doc(db, `${OTRA_TICKETS}/created-${tag}`), { title: 'x', artifactId: 'salas-app' })],
  ['update otra ticket', () => updateDoc(doc(db, `${OTRA_TICKETS}/to-update`), { title: `changed-${tag}` })],
  ['delete otra ticket', () => deleteDoc(doc(db, `${OTRA_TICKETS}/to-delete`))],
  ['get extra app room', () => getDoc(doc(db, `${EXTRA_ROOMS}/r1`))],
  ['list extra app rooms', () => getDocs(collection(db, EXTRA_ROOMS))],
  ['create extra app room', () => setDoc(doc(db, `${EXTRA_ROOMS}/created-${tag}`), { name: 'x', artifactId: 'bacarpass-v1' })],
  ['update extra app room', () => updateDoc(doc(db, `${EXTRA_ROOMS}/r1`), { name: `changed-${tag}` })],
  ['delete extra app room', () => deleteDoc(doc(db, `${EXTRA_ROOMS}/member-delete`))],
  ['get legacy vault doc', () => getDoc(doc(db, `${LEGACY_PASSWORDS}/old`))],
  ['list legacy vault docs', () => getDocs(collection(db, LEGACY_PASSWORDS))],
  ['create legacy vault doc', () => setDoc(doc(db, `${LEGACY_PASSWORDS}/created-${tag}`), { title: 'x' })],
  ['update legacy vault doc', () => updateDoc(doc(db, `${LEGACY_PASSWORDS}/old`), { title: `changed-${tag}` })],
  ['delete legacy vault doc', () => deleteDoc(doc(db, `${LEGACY_PASSWORDS}/old`))],
  ['get itops doc', () => getDoc(doc(db, 'itops_gastos/g1'))],
  ['list itops docs', () => getDocs(collection(db, 'itops_gastos'))],
  ['create itops doc', () => setDoc(doc(db, `itops_gastos/created-${tag}`), { amount: 1 })],
  ['update itops doc', () => updateDoc(doc(db, 'itops_gastos/g1'), { amount: 9 })],
  ['delete itops doc', () => deleteDoc(doc(db, 'itops_gastos/g1'))],
  ['get libro entry', () => getDoc(doc(db, 'entries/e1'))],
  ['list libro entries', () => getDocs(collection(db, 'entries'))],
  ['create libro entry', () => setDoc(doc(db, `entries/created-${tag}`), { text: 'x' })],
  ['update libro entry', () => updateDoc(doc(db, 'entries/e1'), { text: 'changed' })],
  ['delete libro entry', () => deleteDoc(doc(db, 'entries/e1'))],
  ['get libro user', () => getDoc(doc(db, 'users/u1'))],
  ['list libro users', () => getDocs(collection(db, 'users'))],
  ['create libro user', () => setDoc(doc(db, `users/created-${tag}`), { name: 'x' })],
  ['update libro user', () => updateDoc(doc(db, 'users/u1'), { name: 'changed' })],
  ['delete libro user', () => deleteDoc(doc(db, 'users/u1'))],
  ['get hardware job', () => getDoc(doc(db, 'hardware_detect_jobs/j1'))],
  ['list hardware jobs', () => getDocs(collection(db, 'hardware_detect_jobs'))],
  ['create hardware job', () => setDoc(doc(db, `hardware_detect_jobs/created-${tag}`), { status: 'x' })],
  ['update hardware job', () => updateDoc(doc(db, 'hardware_detect_jobs/j1'), { status: 'changed' })],
  ['delete hardware job', () => deleteDoc(doc(db, 'hardware_detect_jobs/j1'))],
  ['list rooms across apps', () => getDocs(collectionGroup(db, 'rooms'))],
];

const attackers = [
  ['anonymous session', anonymous('anon-attacker'), 'anon'],
  ['anonymous session with a salas-app claim', anonymous('anon-claimed', { artifactId: 'salas-app' }), 'anon-claim'],
  ['vault password account without an app claim', password('vault-user'), 'vault'],
  ['password account whose claim is *', password('star-user', { artifactId: '*' }), 'star'],
  ['password account whose claim is bacarpass-v1', password('legacy-user', { artifactId: 'bacarpass-v1' }), 'legacy-claim'],
  ['signed-out client', env.unauthenticatedContext().firestore(), 'signed-out'],
];

for (const [actor, db, tag] of attackers) expectDenied(actor, closedAttempts(db, tag));

// Claim authorizes the path it names, not the document body and not another app.
const salas = password('salas-user', { artifactId: 'salas-app' });
const otra = password('otra-user', { artifactId: 'otra-app' });
const extra = password('extra-user', { artifactId: 'bacarpass-v1-extra' });

expectDenied('salas-app claim', [
  ['get otra ticket', () => getDoc(doc(salas, `${OTRA_TICKETS}/t1`))],
  ['list otra tickets', () => getDocs(collection(salas, OTRA_TICKETS))],
  ['create otra ticket stamped with its own claim', () => setDoc(doc(salas, `${OTRA_TICKETS}/created-salas`), { title: 'x', artifactId: 'salas-app' })],
  ['update otra ticket', () => updateDoc(doc(salas, `${OTRA_TICKETS}/to-update`), { title: 'changed-salas' })],
  ['delete otra ticket', () => deleteDoc(doc(salas, `${OTRA_TICKETS}/to-delete`))],
  ['get extra app room', () => getDoc(doc(salas, `${EXTRA_ROOMS}/r1`))],
  ['create extra app room', () => setDoc(doc(salas, `${EXTRA_ROOMS}/created-salas`), { name: 'x' })],
  ['get legacy vault doc', () => getDoc(doc(salas, `${LEGACY_PASSWORDS}/old`))],
  ['create legacy vault doc', () => setDoc(doc(salas, `${LEGACY_PASSWORDS}/created-salas`), { title: 'x', artifactId: 'salas-app' })],
  ['update legacy vault doc', () => updateDoc(doc(salas, `${LEGACY_PASSWORDS}/old`), { title: 'changed-salas' })],
  ['delete legacy vault doc', () => deleteDoc(doc(salas, `${LEGACY_PASSWORDS}/old`))],
  ['get itops doc', () => getDoc(doc(salas, 'itops_gastos/g1'))],
  ['create itops doc', () => setDoc(doc(salas, 'itops_gastos/created-salas'), { amount: 1 })],
  ['get libro entry', () => getDoc(doc(salas, 'entries/e1'))],
  ['create libro entry', () => setDoc(doc(salas, 'entries/created-salas'), { text: 'x' })],
  ['get libro user', () => getDoc(doc(salas, 'users/u1'))],
  ['get hardware job', () => getDoc(doc(salas, 'hardware_detect_jobs/j1'))],
  ['create hardware job', () => setDoc(doc(salas, 'hardware_detect_jobs/created-salas'), { status: 'x' })],
  ['list rooms across apps', () => getDocs(collectionGroup(salas, 'rooms'))],
]);

expectDenied('otra-app claim', [
  ['get salas room', () => getDoc(doc(otra, `${SALAS_ROOMS}/r1`))],
  ['list salas rooms', () => getDocs(collection(otra, SALAS_ROOMS))],
  ['get nested salas note', () => getDoc(doc(otra, `${SALAS_NOTES}/n1`))],
  ['create salas room whose body names otra-app', () => setDoc(doc(otra, `${SALAS_ROOMS}/created-otra`), { name: 'x', artifactId: 'otra-app' })],
  ['create salas room whose body names salas-app', () => setDoc(doc(otra, `${SALAS_ROOMS}/created-otra-spoof`), { name: 'x', artifactId: 'salas-app' })],
  ['update salas room', () => updateDoc(doc(otra, `${SALAS_ROOMS}/to-update`), { name: 'changed-otra' })],
  ['delete salas room', () => deleteDoc(doc(otra, `${SALAS_ROOMS}/to-delete`))],
  ['get legacy vault doc', () => getDoc(doc(otra, `${LEGACY_PASSWORDS}/old`))],
  ['get extra app room', () => getDoc(doc(otra, `${EXTRA_ROOMS}/r1`))],
  ['list rooms across apps', () => getDocs(collectionGroup(otra, 'rooms'))],
]);

expectDenied('bacarpass-v1-extra claim', [
  ['get salas room', () => getDoc(doc(extra, `${SALAS_ROOMS}/r1`))],
  ['get otra ticket', () => getDoc(doc(extra, `${OTRA_TICKETS}/t1`))],
  ['get legacy vault doc', () => getDoc(doc(extra, `${LEGACY_PASSWORDS}/old`))],
  ['create legacy vault doc', () => setDoc(doc(extra, `${LEGACY_PASSWORDS}/created-extra`), { title: 'x', artifactId: 'bacarpass-v1-extra' })],
  ['list rooms across apps', () => getDocs(collectionGroup(extra, 'rooms'))],
]);

cases.push(['seeded shared documents are unchanged after unauthorized attempts', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const room = await getDoc(doc(db, `${SALAS_ROOMS}/r1`));
    const roomUpdate = await getDoc(doc(db, `${SALAS_ROOMS}/to-update`));
    const roomDelete = await getDoc(doc(db, `${SALAS_ROOMS}/to-delete`));
    const note = await getDoc(doc(db, `${SALAS_NOTES}/n1`));
    const noteUpdate = await getDoc(doc(db, `${SALAS_NOTES}/to-update`));
    const noteDelete = await getDoc(doc(db, `${SALAS_NOTES}/to-delete`));
    const ticket = await getDoc(doc(db, `${OTRA_TICKETS}/t1`));
    const ticketUpdate = await getDoc(doc(db, `${OTRA_TICKETS}/to-update`));
    const ticketDelete = await getDoc(doc(db, `${OTRA_TICKETS}/to-delete`));
    const extraRoom = await getDoc(doc(db, `${EXTRA_ROOMS}/r1`));
    const legacy = await getDoc(doc(db, `${LEGACY_PASSWORDS}/old`));
    const itops = await getDoc(doc(db, 'itops_gastos/g1'));
    const entry = await getDoc(doc(db, 'entries/e1'));
    const user = await getDoc(doc(db, 'users/u1'));
    const job = await getDoc(doc(db, 'hardware_detect_jobs/j1'));
    const rooms = await getDocs(collection(db, SALAS_ROOMS));
    const notes = await getDocs(collection(db, SALAS_NOTES));
    const tickets = await getDocs(collection(db, OTRA_TICKETS));
    const extras = await getDocs(collection(db, EXTRA_ROOMS));
    const expect = (cond, message) => {
      if (!cond) throw new Error(message);
    };
    expect(room.data()?.name === 'Sala 1', 'salas room was rewritten');
    expect(roomUpdate.data()?.name === 'before', 'salas room update landed');
    expect(roomDelete.exists() && roomDelete.data()?.name === 'keep', 'salas room delete landed');
    expect(note.data()?.text === 'nested', 'nested note was rewritten');
    expect(noteUpdate.data()?.text === 'nested-before', 'nested note update landed');
    expect(noteDelete.exists(), 'nested note delete landed');
    expect(ticket.data()?.title === 'ticket', 'otra ticket was rewritten');
    expect(ticketUpdate.data()?.title === 'before', 'otra ticket update landed');
    expect(ticketDelete.exists(), 'otra ticket delete landed');
    expect(extraRoom.data()?.name === 'extra', 'extra app room was rewritten');
    expect(legacy.data()?.title === 'legacy', 'legacy vault doc was rewritten');
    expect(itops.data()?.amount === 1, 'itops doc was rewritten');
    expect(entry.data()?.text === 'guardia', 'libro entry was rewritten');
    expect(user.data()?.name === 'guardia-user', 'libro user was rewritten');
    expect(job.data()?.status === 'pending', 'hardware job was rewritten');
    const ids = (snap) => snap.docs.map((d) => d.id).sort();
    expect(JSON.stringify(ids(rooms)) === JSON.stringify(['member-delete', 'member-update', 'r1', 'to-delete', 'to-update']), `unexpected salas rooms: ${ids(rooms).join(',')}`);
    expect(JSON.stringify(ids(notes)) === JSON.stringify(['n1', 'to-delete', 'to-update']), `unexpected notes: ${ids(notes).join(',')}`);
    expect(JSON.stringify(ids(tickets)) === JSON.stringify(['member-delete', 'member-update', 't1', 'to-delete', 'to-update']), `unexpected tickets: ${ids(tickets).join(',')}`);
    expect(JSON.stringify(ids(extras)) === JSON.stringify(['member-delete', 'member-update', 'r1']), `unexpected extra rooms: ${ids(extras).join(',')}`);
  });
}]);

expectAllowed('salas-app claim', [
  ['get its room', async () => {
    const snap = await getDoc(doc(salas, `${SALAS_ROOMS}/r1`));
    if (snap.data()?.name !== 'Sala 1') throw new Error('read a different document');
  }],
  ['list its rooms', () => getDocs(collection(salas, SALAS_ROOMS))],
  ['get its nested note', async () => {
    const snap = await getDoc(doc(salas, `${SALAS_NOTES}/n1`));
    if (snap.data()?.text !== 'nested') throw new Error('read a different document');
  }],
  ['list its nested notes', () => getDocs(collection(salas, SALAS_NOTES))],
  ['create a room whose body names another app', async () => {
    await setDoc(doc(salas, `${SALAS_ROOMS}/created-member`), { name: 'Sala member', artifactId: 'otra-app' });
  }],
  ['update its room', () => updateDoc(doc(salas, `${SALAS_ROOMS}/member-update`), { name: 'member-after' })],
  ['delete its room', () => deleteDoc(doc(salas, `${SALAS_ROOMS}/member-delete`))],
  ['create a nested note', () => setDoc(doc(salas, `${SALAS_NOTES}/created-member`), { text: 'member note' })],
  ['update its nested note', () => updateDoc(doc(salas, `${SALAS_NOTES}/to-update`), { text: 'member-after' })],
  ['delete its nested note', () => deleteDoc(doc(salas, `${SALAS_NOTES}/to-delete`))],
]);

expectAllowed('otra-app claim', [
  ['get its ticket', async () => {
    const snap = await getDoc(doc(otra, `${OTRA_TICKETS}/t1`));
    if (snap.data()?.title !== 'ticket') throw new Error('read a different document');
  }],
  ['list its tickets', () => getDocs(collection(otra, OTRA_TICKETS))],
  ['create a ticket whose body names salas-app', () => setDoc(doc(otra, `${OTRA_TICKETS}/created-member`), { title: 'nueva', artifactId: 'salas-app' })],
  ['update its ticket', () => updateDoc(doc(otra, `${OTRA_TICKETS}/member-update`), { title: 'member-after' })],
  ['delete its ticket', () => deleteDoc(doc(otra, `${OTRA_TICKETS}/member-delete`))],
]);

expectAllowed('bacarpass-v1-extra claim', [
  ['get its room', async () => {
    const snap = await getDoc(doc(extra, `${EXTRA_ROOMS}/r1`));
    if (snap.data()?.name !== 'extra') throw new Error('read a different document');
  }],
  ['list its rooms', () => getDocs(collection(extra, EXTRA_ROOMS))],
  ['create its room', () => setDoc(doc(extra, `${EXTRA_ROOMS}/created-member`), { name: 'extra member' })],
  ['update its room', () => updateDoc(doc(extra, `${EXTRA_ROOMS}/member-update`), { name: 'extra-after' })],
  ['delete its room', () => deleteDoc(doc(extra, `${EXTRA_ROOMS}/member-delete`))],
]);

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
