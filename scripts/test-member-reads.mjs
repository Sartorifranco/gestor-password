// Staff-directory disclosure: a vault member must not read other profiles.
// Fails while firestore.rules lets every member read bacarpass_members.
// Run: npx firebase-tools@15.38.1 emulators:exec --only firestore --project demo-bacarpass "node scripts/test-member-reads.mjs"
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, query, setDoc, where } from 'firebase/firestore';

const MEMBERS = 'bacarpass_members';

const env = await initializeTestEnvironment({
  projectId: 'demo-bacarpass',
  firestore: { rules: readFileSync('firestore.rules', 'utf8') },
});

const staff = {
  admin1: { username: 'ada', usernameLower: 'ada', fullName: 'Ada Admin', area: 'Sistemas', role: 'admin' },
  ana: { username: 'ana', usernameLower: 'ana', fullName: 'Ana Perez', area: 'Ventas', role: 'user' },
  attacker: { username: 'outsider', usernameLower: 'outsider', fullName: 'Outsider Person', area: 'External', role: 'user' },
};

await env.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  for (const [id, profile] of Object.entries(staff)) {
    await setDoc(doc(db, `${MEMBERS}/${id}`), profile);
  }
});

const as = (uid) => (uid ? env.authenticatedContext(uid).firestore() : env.unauthenticatedContext().firestore());
const attacker = as('attacker');
const admin = as('admin1');
const stranger = as('stranger-without-profile');
const signedOut = as(null);

const profileOf = (snap) => {
  const data = snap.data();
  if (!data) return '(missing)';
  return `${data.fullName} | ${data.username} | ${data.area} | ${data.role}`;
};

const rowsOf = (snap) => snap.docs.map((d) => `${d.id}: ${profileOf(d)}`).join('; ');

function denied(err) {
  return err?.code === 'permission-denied' || err?.code === 'firestore/permission-denied';
}

// Secure outcome: the read is rejected. A successful read fails the test and
// records the profile fields the rules returned.
async function expectHidden(name, run, describe) {
  try {
    const snap = await run();
    throw new Error(`${name}: read succeeded (${describe(snap)})`);
  } catch (err) {
    if (denied(err)) return;
    throw err;
  }
}

async function expectAllowed(name, run) {
  await run();
}

const cases = [
  [
    'member cannot list the staff directory',
    () => expectHidden('member cannot list the staff directory', () => getDocs(collection(attacker, MEMBERS)), rowsOf),
  ],
  [
    'member cannot read another profile by id',
    () => expectHidden('member cannot read another profile by id', () => getDoc(doc(attacker, `${MEMBERS}/ana`)), profileOf),
  ],
  [
    'member cannot read an administrator profile by id',
    () =>
      expectHidden(
        'member cannot read an administrator profile by id',
        () => getDoc(doc(attacker, `${MEMBERS}/admin1`)),
        profileOf,
      ),
  ],
  [
    'member cannot query profiles by role',
    () =>
      expectHidden(
        'member cannot query profiles by role',
        () => getDocs(query(collection(attacker, MEMBERS), where('role', '==', 'admin'))),
        rowsOf,
      ),
  ],
  [
    'member cannot query profiles by username',
    () =>
      expectHidden(
        'member cannot query profiles by username',
        () => getDocs(query(collection(attacker, MEMBERS), where('username', '==', 'ana'))),
        rowsOf,
      ),
  ],
  [
    'member cannot query profiles by work area',
    () =>
      expectHidden(
        'member cannot query profiles by work area',
        () => getDocs(query(collection(attacker, MEMBERS), where('area', '==', 'Ventas'))),
        rowsOf,
      ),
  ],
  ['member can read their own profile', () => expectAllowed('member can read their own profile', () => getDoc(doc(attacker, `${MEMBERS}/attacker`)))],
  ['administrator can list every profile', () => expectAllowed('administrator can list every profile', () => getDocs(collection(admin, MEMBERS)))],
  ['administrator can read another profile', () => expectAllowed('administrator can read another profile', () => getDoc(doc(admin, `${MEMBERS}/ana`)))],
  [
    'signed-out caller cannot list profiles',
    () => expectHidden('signed-out caller cannot list profiles', () => getDocs(collection(signedOut, MEMBERS)), rowsOf),
  ],
  [
    'authenticated caller without a profile cannot list profiles',
    () =>
      expectHidden(
        'authenticated caller without a profile cannot list profiles',
        () => getDocs(collection(stranger, MEMBERS)),
        rowsOf,
      ),
  ],
  [
    'authenticated caller without a profile cannot read a profile by id',
    () =>
      expectHidden(
        'authenticated caller without a profile cannot read a profile by id',
        () => getDoc(doc(stranger, `${MEMBERS}/ana`)),
        profileOf,
      ),
  ],
];

let failed = 0;
for (const [name, run] of cases) {
  try {
    await run();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}: ${err.message?.split('\n')[0]}`);
  }
}

await env.cleanup();
console.log(failed ? `\n${failed} pruebas fallaron` : `\nTodas las pruebas pasaron (${cases.length})`);
process.exit(failed ? 1 : 0);
