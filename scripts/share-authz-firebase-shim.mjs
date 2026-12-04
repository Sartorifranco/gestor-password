// Test stand-in for src/lib/firebase.ts. The real module points at the hosted
// project; tests call useFirestore() with an emulator client before invoking
// the vault writers. Field names match src/lib/firebase.ts.
export let db = null;
export const auth = { currentUser: null };
export const authReady = Promise.resolve();
export const functions = {};
export const app = null;
export const MEMBERS = 'bacarpass_members';
export const ITEMS = 'bacarpass_items';

export function useFirestore(next) {
  db = next;
}
