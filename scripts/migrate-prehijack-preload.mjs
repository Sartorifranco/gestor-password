// Installed before scripts/migrate.mjs. Replaces fetch with the Identity Toolkit
// stand-in and reserves the legacy username the migration is about to import.
import { writeFileSync } from 'node:fs';
import { createProject, publishedClientEmail } from './identity-toolkit-standin.mjs';

const project = createProject();
project.loadFunctions();
const username = 'José Peña';
const email = await publishedClientEmail(username);
const attack = await project.clientSignUp({
  key: project.webApiKey,
  email,
  password: 'attacker-chosen-password',
  returnSecureToken: true,
});

globalThis.fetch = (url, options) => project.handleFetch(url, options);

const attackerSignIn = project.signInWithPassword({
  key: project.webApiKey,
  email,
  password: 'attacker-chosen-password',
});

process.on('exit', () => {
  const user = project.userByEmail(email);
  const issuedSignIn = user
    ? project.signInWithPassword({ key: project.webApiKey, email, password: 'bacarpass:4321' })
    : { ok: false };
  writeFileSync(process.env.PREHIJACK_RESULT, JSON.stringify({
    attackStatus: attack.status,
    attackerCanSignIn: attackerSignIn.ok === true,
    issuedPinCanSignIn: issuedSignIn.ok === true,
    user: user ? { uid: user.uid, email: user.email } : null,
    members: project.migrationMembers(),
    items: project.migrationItems(),
  }));
});
