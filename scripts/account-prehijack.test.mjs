// Security properties for vault-username provisioning.
// These tests fail while a public Identity Toolkit sign-up can reserve the
// sign-in email of a username the company has not issued yet.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, beforeEach } from 'node:test';
import {
  createProject,
  publishedClientEmail,
  serverEmail,
  issuedPassword,
  shippedBundleMentionsSignUp,
} from './identity-toolkit-standin.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ATTACKER_PASSWORD = 'attacker-chosen-password';
const project = createProject();
let functionsModule;

before(() => {
  functionsModule = project.loadFunctions();
});

beforeEach(() => {
  project.reset();
});

function signUpRequest(email, password, key = project.webApiKey) {
  return {
    method: 'POST',
    path: '/v1/accounts:signUp',
    query: { key },
    headers: { 'Content-Type': 'application/json' },
    body: { email, password, returnSecureToken: true },
  };
}

async function publicSignUp(username, password = ATTACKER_PASSWORD) {
  const email = await publishedClientEmail(username);
  const request = signUpRequest(email, password);
  if (request.headers.Authorization || request.query.key !== project.webApiKey) {
    throw new Error('sign-up request was not authenticated solely by the project web API key');
  }
  if (request.body.returnSecureToken !== true || request.body.password !== password || request.body.email !== email) {
    throw new Error('sign-up body did not match the Identity Toolkit sign-up contract');
  }
  const response = await project.clientSignUp({ key: request.query.key, email, password });
  return { email, response };
}

async function expectIssued(username, pin, { role }) {
  const email = await publishedClientEmail(username.trim());
  const user = project.userByEmail(email);
  assert.ok(user, `no sign-in account for ${username}`);
  assert.equal(user.password, issuedPassword(pin));
  assert.notEqual(user.password, ATTACKER_PASSWORD);
  const member = project.member(user.uid);
  assert.ok(member, `no member profile for ${username}`);
  assert.equal(member.role, role);
  assert.equal(member.usernameLower, username.trim().normalize('NFC').toLowerCase());
  const attacker = project.signInWithPassword({ key: project.webApiKey, email, password: ATTACKER_PASSWORD });
  const owner = project.signInWithPassword({ key: project.webApiKey, email, password: issuedPassword(pin) });
  assert.equal(attacker.ok, false);
  assert.equal(owner.ok, true);
  assert.equal(project.member(user.uid).username.trim().normalize('NFC').toLowerCase(), member.usernameLower);
}

describe('published sign-in email', () => {
  it('matches between the client algorithm and the cloud functions', async () => {
    for (const username of ['admin', 'josé.peña', 'Nombre Apellido', 'usuario.largo@empresa-ejemplo.com.ar']) {
      assert.equal(await publishedClientEmail(username), serverEmail(username));
    }
  });

  it('is shipped in the client bundle next to the sign-up endpoint', () => {
    const bundle = shippedBundleMentionsSignUp();
    assert.equal(bundle.hasDomain, true);
    assert.equal(bundle.hasSignUpEndpoint, true);
  });
});

describe('public sign-up cannot reserve an unissued vault username', () => {
  it('rejects a sign-up that does not present the project web API key and writes no user', async () => {
    const email = await publishedClientEmail('nobody');
    const response = await project.clientSignUp({
      key: 'placeholder-wrong-key',
      email,
      password: ATTACKER_PASSWORD,
    });
    assert.equal(response.ok, false);
    assert.equal(project.userByEmail(email), undefined);
  });

  it('still lets self-service registration issue the username', async () => {
    const username = '  José Peña';
    const pin = '9876';
    await publicSignUp('José Peña');
    try {
      await functionsModule.bacarpassRegister.run({
        data: { username, pin, fullName: 'José Peña', area: 'Operaciones' },
        auth: null,
      });
    } catch (err) {
      throw new Error(`Self-service registration did not issue "${username.trim()}" (${err.code || ''} ${err.message})`);
    }
    await expectIssued(username, pin, { role: 'user' });
  });

  it('still lets an administrator issue the username, including an administrator role', async () => {
    project.seedMember('operator-1', {
      email: 'operator@example.invalid',
      password: 'operator-placeholder-password',
      profile: { username: 'ops', usernameLower: 'ops', fullName: 'Ops', area: '', role: 'admin' },
    });
    const username = 'Recovery Admin';
    const pin = '654321';
    await publicSignUp(username);
    try {
      await functionsModule.bacarpassAdmin.run({
        data: { action: 'createUser', username, pin, fullName: 'Recovery Admin', area: 'Seguridad', role: 'admin' },
        auth: { uid: 'operator-1' },
      });
    } catch (err) {
      throw new Error(`Staff provisioning did not issue "${username}" (${err.code || ''} ${err.message})`);
    }
    await expectIssued(username, pin, { role: 'admin' });
  });

  it('still issues the username when the public sign-up lands on the create itself', async () => {
    const username = 'usuario.largo@empresa-ejemplo.com.ar';
    const pin = '2468';
    const email = await publishedClientEmail(username);
    project.armClientSignUp({ key: project.webApiKey, email, password: ATTACKER_PASSWORD });
    try {
      await functionsModule.bacarpassRegister.run({
        data: { username, pin, fullName: 'Usuario Largo', area: 'Altas' },
        auth: null,
      });
    } catch (err) {
      throw new Error(`Registration lost a raced public sign-up of "${username}" (${err.code || ''} ${err.message})`);
    }
    await expectIssued(username, pin, { role: 'user' });
  });
});

describe('legacy migration cannot adopt a publicly reserved login', () => {
  it('imports the legacy member onto a login that accepts only the migrated PIN', () => {
    const home = mkdtempSync(join(tmpdir(), 'bacarpass-prehijack-'));
    mkdirSync(join(home, '.config', 'configstore'), { recursive: true });
    writeFileSync(join(home, '.config', 'configstore', 'firebase-tools.json'), JSON.stringify({
      tokens: { access_token: 'placeholder-owner-token', expires_at: Date.now() + 60 * 60 * 1000 },
    }));
    const resultPath = join(home, 'result.json');
    const run = spawnSync(process.execPath, ['--import', join(root, 'scripts/migrate-prehijack-preload.mjs'), join(root, 'scripts/migrate.mjs')], {
      cwd: root,
      env: { ...process.env, HOME: home, PREHIJACK_RESULT: resultPath },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const result = JSON.parse(readFileSync(resultPath, 'utf8'));
    assert.equal(result.attackerCanSignIn, false);
    assert.equal(result.issuedPinCanSignIn, true);
    assert.equal(result.members.length, 1);
    assert.equal(result.members[0].username, 'José Peña');
    assert.equal(result.members[0].uid, result.user.uid);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].ownerUid, result.user.uid);
  });
});
