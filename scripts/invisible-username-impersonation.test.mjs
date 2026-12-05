/**
 * Security spec for lookalike staff usernames.
 *
 * These assertions describe the fixed behavior. They fail while a second
 * account can be registered with a username that differs only by a Unicode
 * format, control, or zero-width character, and while the share picker can
 * show that account as the same person.
 *
 * Run from the repository root, after installing dependencies:
 *   npm install
 *   npm install --prefix functions
 *   npm install --no-save firebase-tools@13.29.1
 *   node scripts/invisible-username-impersonation.test.mjs
 *
 * The command starts the Auth and Firestore emulators, calls the real
 * bacarpassRegister and bacarpassAdmin handlers, and renders ShareDialog.
 * UsersView and scripts/migrate.mjs are not covered: the first is the admin
 * directory, and the second is an operator migration.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'functions/package.json'));
const { usernameToEmail } = require('./credentials');

const PROJECT_ID = 'demo-bacarpass';
const AUTH_HOST = '127.0.0.1:9099';
const FIRESTORE_HOST = '127.0.0.1:8080';
const PIN = 'pin-placeholder';
const FULL_NAME = 'Maria Soto';
const AREA = 'Ventas';

// Format (Cf), control (Cc), and zero-width characters the uniqueness check
// must not treat as a different username. Positions cover prefix, infix, and suffix.
const HIDDEN_SAMPLES = [
  ['zero-width space suffix', (base) => `${base}\u200B`],
  ['zero-width space prefix', (base) => `\u200B${base}`],
  ['zero-width space infix', (base) => `${base.slice(0, 2)}\u200B${base.slice(2)}`],
  ['zero-width non-joiner', (base) => `${base}\u200C`],
  ['zero-width joiner', (base) => `${base}\u200D`],
  ['byte order mark', (base) => `${base.slice(0, 2)}\uFEFF${base.slice(2)}`],
  ['word joiner', (base) => `${base}\u2060`],
  ['soft hyphen', (base) => `${base}\u00AD`],
  ['right-to-left override', (base) => `\u202E${base}`],
  ['bidi isolates', (base) => `\u2066${base}\u2069`],
  ['left-to-right mark', (base) => `${base}\u200E`],
  ['control character', (base) => `${base}\u0001`],
  ['delete control', (base) => `${base}\u007F`],
  ['combining grapheme joiner', (base) => `${base}\u034F`],
];

const failures = [];

function fail(name, detail) {
  failures.push(`${name}: ${detail}`);
  console.log(`  FAIL ${name}: ${detail}`);
}

function pass(name) {
  console.log(`  ok   ${name}`);
}

function hasHiddenCharacter(value) {
  return /[\p{Cf}\p{Cc}\u034F]/u.test(value);
}

function visibleText(html) {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\p{Cf}/gu, '')
    .replace(/\p{Cc}/gu, '')
    .replace(/\u034F/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function buttonBodies(html) {
  return [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((match) => ({
    attrs: match[1],
    body: match[2],
  }));
}

function roleIsVisible(text, role) {
  if (role === 'admin') return /admin/i.test(text);
  return /\buser\b|usuario/i.test(text);
}

async function renderShareDialog(members) {
  const outDir = mkdtempSync(path.join(tmpdir(), 'share-dialog-'));
  const outfile = path.join(outDir, 'render.cjs');
  const stub = path.join(root, 'scripts/api-stub.js');
  await build({
    absWorkingDir: root,
    entryPoints: ['scripts/share-dialog-render-entry.tsx'],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    outfile,
    jsx: 'automatic',
    plugins: [
      {
        name: 'stub-api',
        setup(buildApi) {
          buildApi.onResolve({ filter: /\/api$/ }, () => ({ path: stub }));
        },
      },
    ],
  });
  const rendered = await import(pathToFileURL(outfile).href);
  return rendered.renderShareDialog(members);
}

function startEmulators() {
  const bin = path.join(root, 'node_modules/.bin/firebase');
  const child = spawn(
    bin,
    ['emulators:start', '--only', 'auth,firestore', '--project', PROJECT_ID, '--config', 'firebase.emulators.json'],
    {
    cwd: root,
    env: { ...process.env, CI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('emulators did not become ready')), 180000);
    const onData = (chunk) => {
      log += chunk.toString();
      if (/All emulators ready/.test(log)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      if (!/All emulators ready/.test(log)) {
        clearTimeout(timer);
        reject(new Error(`firebase emulators exited ${code} before ready\n${log.slice(-2000)}`));
      }
    });
  });
  return {
    ready,
    log: () => log,
    stop() {
      child.kill('SIGTERM');
    },
  };
}

async function loadFunctions() {
  process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: PROJECT_ID });
  process.env.GCLOUD_PROJECT = PROJECT_ID;
  process.env.GOOGLE_CLOUD_PROJECT = PROJECT_ID;
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  return import(pathToFileURL(path.join(root, 'functions/index.js')).href);
}

async function call(fn, data, auth = null) {
  try {
    const result = await fn.run({ data, auth: auth ?? undefined });
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error };
  }
}

async function main() {
  console.log('share picker');
  await testSharePicker();

  console.log('emulators');
  const emulators = startEmulators();
  try {
    await emulators.ready;
    const fns = await loadFunctions();
    const { getAuth } = require('firebase-admin/auth');
    const { getFirestore } = require('firebase-admin/firestore');
    const auth = getAuth();
    const db = getFirestore();

    const register = (username, extra = {}) =>
      call(fns.bacarpassRegister, {
        username,
        pin: PIN,
        fullName: extra.fullName ?? FULL_NAME,
        area: extra.area ?? AREA,
      });

    await testPlainRegistration(register, auth);
    await testHiddenUsernames('public register', 'maria.soto', register, auth, db);
    await testFreshDisguisedUsername(register, auth, db);
    await testAdminCreate(fns, auth, db);
    await testNoHiddenMembersRemain(db);
  } finally {
    emulators.stop();
  }

  if (failures.length) {
    console.log(`\n${failures.length} assertion(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall assertions passed');
  }
}

async function testSharePicker() {
  const name = 'share picker distinguishes invisible-username lookalikes';
  const members = [
    { id: 'uid-victim-aaaa', username: 'maria.soto', fullName: FULL_NAME, area: AREA, role: 'user' },
    { id: 'uid-lookalike-bbbb', username: 'maria.soto\u200B', fullName: FULL_NAME, area: AREA, role: 'user' },
  ];
  let html;
  try {
    html = await renderShareDialog(members);
  } catch (error) {
    fail(name, error.stack || error.message);
    return;
  }
  const rows = buttonBodies(html).filter((button) => visibleText(button.body).includes(FULL_NAME));
  if (rows.length !== members.length) {
    fail(name, `expected ${members.length} candidate rows, found ${rows.length}`);
    return;
  }
  for (const member of members) {
    const row = rows.find((button) => visibleText(button.body).includes(member.id));
    if (!row) {
      const labels = rows.map((button) => JSON.stringify(visibleText(button.body)));
      fail(name, `row for ${member.id} does not show that member id. Visible labels: ${labels.join(' | ')}`);
      return;
    }
    const label = visibleText(row.body);
    if (!roleIsVisible(label, member.role)) {
      fail(name, `row for ${member.id} does not show the role`);
      return;
    }
  }
  const labels = rows.map((button) => visibleText(button.body));
  if (new Set(labels).size !== labels.length) {
    fail(name, 'two candidates still look the same once format, control, and zero-width characters are ignored');
    return;
  }
  pass(name);
}

async function testPlainRegistration(register, auth) {
  const created = await register('alice', { fullName: 'Alice Alvarez', area: 'Sistemas' });
  if (!created.ok) {
    fail('ordinary username registers', created.error?.message || 'no result');
    return;
  }
  pass('ordinary username registers');

  const duplicate = await register('alice', { fullName: 'Alice Alvarez', area: 'Sistemas' });
  const emails = (await auth.listUsers()).users.map((user) => user.email);
  const aliceEmail = usernameToEmail('alice');
  if (duplicate.ok || emails.filter((email) => email === aliceEmail).length !== 1) {
    fail('exact duplicate username is rejected', 'a second account was created');
    return;
  }
  pass('exact duplicate username is rejected');

  const other = await register('alice.other', { fullName: 'Alice Alvarez', area: 'Sistemas' });
  if (!other.ok || other.result.uid === created.result.uid) {
    fail('distinct ordinary username registers', other.error?.message || 'same account');
    return;
  }
  pass('distinct ordinary username registers');
}

async function testHiddenUsernames(label, base, register, auth, db) {
  const canonical = await register(base);
  if (!canonical.ok) {
    fail(`${label} canonical username`, canonical.error?.message || 'no result');
    return;
  }
  const canonicalEmail = usernameToEmail(base);

  for (const [sampleName, disguise] of HIDDEN_SAMPLES) {
    const raw = disguise(base);
    const title = `${label} rejects ${sampleName}`;
    const before = new Set((await auth.listUsers()).users.map((user) => user.uid));
    const outcome = await register(raw);
    const users = (await auth.listUsers()).users;
    const created = users.filter((user) => !before.has(user.uid));
    const rawEmail = usernameToEmail(raw);

    if (outcome.ok || created.some((user) => user.email === rawEmail && rawEmail !== canonicalEmail)) {
      fail(title, 'the disguised username was accepted as a second account');
      continue;
    }
    if (created.length !== 0) {
      fail(title, 'registration was refused after an auth user had already been created');
      continue;
    }
    const memberSnap = await db.collection('bacarpass_members').where('username', '==', raw).get();
    if (!memberSnap.empty) {
      fail(title, 'registration was refused after a member document had already been written');
      continue;
    }
    pass(title);
  }
}

async function testFreshDisguisedUsername(register, auth, db) {
  const raw = 'nora.soto\u200B';
  const title = 'fresh username with a hidden character is not stored disguised';
  const before = new Set((await auth.listUsers()).users.map((user) => user.uid));
  const outcome = await register(raw, { fullName: 'Nora Soto', area: 'Legal' });
  const created = (await auth.listUsers()).users.filter((user) => !before.has(user.uid));
  if (!outcome.ok) {
    if (created.length !== 0) {
      fail(title, 'registration was refused after an auth user had already been created');
      return;
    }
    pass(title);
    return;
  }
  if (created.length !== 1) {
    fail(title, 'accepted registration did not create exactly one auth user');
    return;
  }
  const member = (await db.collection('bacarpass_members').doc(outcome.result.uid).get()).data();
  if (!member || hasHiddenCharacter(member.username) || hasHiddenCharacter(member.usernameLower)) {
    fail(title, 'the stored username still contains a format, control, or zero-width character');
    return;
  }
  if (created[0].email !== usernameToEmail(member.username)) {
    fail(title, 'the auth identity does not match the username that was stored');
    return;
  }
  const again = await register(member.username, { fullName: 'Nora Soto', area: 'Legal' });
  const variant = await register('nora.soto\u200C', { fullName: 'Nora Soto', area: 'Legal' });
  const after = (await auth.listUsers()).users;
  if (again.ok || variant.ok || after.length !== before.size + 1) {
    fail(title, 'a later lookalike was accepted as another account');
    return;
  }
  pass(title);
}

async function testAdminCreate(fns, auth, db) {
  const adminReg = await call(fns.bacarpassRegister, {
    username: 'admin.ops',
    pin: PIN,
    fullName: 'Admin Ops',
    area: 'Sistemas',
  });
  if (!adminReg.ok) {
    fail('admin fixture registers', adminReg.error?.message || 'no result');
    return;
  }
  await db.collection('bacarpass_members').doc(adminReg.result.uid).update({ role: 'admin' });
  const adminAuth = { uid: adminReg.result.uid, token: { uid: adminReg.result.uid } };

  const createUser = (username) =>
    call(
      fns.bacarpassAdmin,
      { action: 'createUser', username, pin: PIN, fullName: FULL_NAME, area: AREA, role: 'user' },
      adminAuth,
    );

  const stranger = await call(
    fns.bacarpassAdmin,
    { action: 'createUser', username: 'not-allowed', pin: PIN, fullName: FULL_NAME, area: AREA, role: 'user' },
    { uid: 'uid-not-admin', token: { uid: 'uid-not-admin' } },
  );
  if (stranger.ok) {
    fail('non-admin cannot create users', 'bacarpassAdmin created a user');
  } else {
    pass('non-admin cannot create users');
  }

  await testHiddenUsernames('admin createUser', 'lucia.soto', createUser, auth, db);
}

async function testNoHiddenMembersRemain(db) {
  const snap = await db.collection('bacarpass_members').get();
  const hidden = snap.docs.filter((doc) => {
    const data = doc.data();
    return hasHiddenCharacter(data.username || '') || hasHiddenCharacter(data.usernameLower || '');
  });
  if (hidden.length) {
    fail('no stored username keeps hidden characters', `${hidden.length} member document(s)`);
    return;
  }
  pass('no stored username keeps hidden characters');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
