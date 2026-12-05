// Must stay in sync with src/lib/credentials.ts and scripts/migrate.mjs.
const crypto = require('crypto');

const AUTH_EMAIL_DOMAIN = 'bacarpass.local';
const MIN_PIN_LENGTH = 4;

// Characters that render as nothing or as a blank indistinguishable from another,
// so two usernames that differ only by them look identical on screen: control,
// format (zero-width, bidi, soft hyphen…), default-ignorable, private-use,
// surrogate, unassigned, line/paragraph separators, every space other than
// U+0020, and the braille blank.
const HIDDEN_USERNAME_CHARS = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|[^\P{Zs} ]/u;

const hasHiddenCharacters = (username) => HIDDEN_USERNAME_CHARS.test(username) || /  /.test(username);

const normalizeUsername = (username) => username.trim().normalize('NFC').toLowerCase();

const usernameToEmail = (username) => {
  const hex = crypto.createHash('sha256').update(normalizeUsername(username), 'utf8').digest('hex');
  return `u${hex.slice(0, 40)}@${AUTH_EMAIL_DOMAIN}`;
};

const pinToPassword = (pin) => `bacarpass:${pin}`;

module.exports = { MIN_PIN_LENGTH, hasHiddenCharacters, normalizeUsername, usernameToEmail, pinToPassword };
