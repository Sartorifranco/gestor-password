// Stand-in for src/lib/api.ts so the share-dialog render test can load the
// real component without initializing the production Firebase app.
export function errorMessage() {
  return 'error';
}
export async function shareCredential() {
  throw new Error('shareCredential is not used while rendering');
}
export async function changeOwnPin() {}
export async function createCredential() {}
export async function updateCredential() {}
