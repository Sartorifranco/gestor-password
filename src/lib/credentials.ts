// Must stay in sync with functions/credentials.js and scripts/migrate.mjs.
// Usernames may contain spaces, "@" or accents, so the Auth email is a hash of the
// normalized username. Firebase Auth requires passwords of 6+ chars, hence the prefix.

export const AUTH_EMAIL_DOMAIN = 'bacarpass.local';

// Characters that render as nothing or as a blank indistinguishable from another
// (same set the Cloud Functions reject in new usernames).
const HIDDEN_USERNAME_CHARS = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|[^\P{Zs} ]/gu;

// Makes hidden characters (and repeated spaces) in a stored username visible,
// so a lookalike account created before they were rejected can't pass as another.
export const revealHiddenCharacters = (username: string) =>
  username.replace(HIDDEN_USERNAME_CHARS, '\uFFFD').replace(/ {2,}/g, (spaces) => '\u2423'.repeat(spaces.length));

export const normalizeUsername = (username: string) =>
  username.trim().normalize('NFC').toLowerCase();

export async function usernameToEmail(username: string): Promise<string> {
  const data = new TextEncoder().encode(normalizeUsername(username));
  const digest = await crypto.subtle.digest('SHA-256', data);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `u${hex.slice(0, 40)}@${AUTH_EMAIL_DOMAIN}`;
}

export const pinToPassword = (pin: string) => `bacarpass:${pin}`;

export const MIN_PIN_LENGTH = 4;
