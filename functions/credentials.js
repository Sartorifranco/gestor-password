// Must stay in sync with src/lib/credentials.ts and scripts/migrate.mjs.
const crypto = require('crypto');

const AUTH_EMAIL_DOMAIN = 'bacarpass.local';
const MIN_PIN_LENGTH = 4;

// Logins issued by the vault get a uid with this prefix. Auth-generated uids are
// alphanumeric, so only Admin credentials can create a uid that carries it.
const ISSUED_UID_PREFIX = 'bp-';

const normalizeUsername = (username) => username.trim().normalize('NFC').toLowerCase();

const usernameToEmail = (username) => {
  const hex = crypto.createHash('sha256').update(normalizeUsername(username), 'utf8').digest('hex');
  return `u${hex.slice(0, 40)}@${AUTH_EMAIL_DOMAIN}`;
};

const isVaultEmail = (email) =>
  typeof email === 'string' && email.trim().toLowerCase().endsWith(`@${AUTH_EMAIL_DOMAIN}`);

const newIssuedUid = () => `${ISSUED_UID_PREFIX}${crypto.randomBytes(16).toString('hex')}`;

const isIssuedUid = (uid) => typeof uid === 'string' && uid.startsWith(ISSUED_UID_PREFIX);

const pinToPassword = (pin) => `bacarpass:${pin}`;

module.exports = {
  AUTH_EMAIL_DOMAIN,
  MIN_PIN_LENGTH,
  normalizeUsername,
  usernameToEmail,
  isVaultEmail,
  newIssuedUid,
  isIssuedUid,
  pinToPassword,
};
