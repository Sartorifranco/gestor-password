import { useEffect, useMemo, useState } from 'react';
import { collection, onSnapshot, query, where, type Query } from 'firebase/firestore';
import { db, ITEMS, MEMBERS } from '../lib/firebase';
import { listSharedWithMe } from '../lib/api';
import type { Credential, Member } from '../types';

const SHARED_REFRESH_MS = 60_000;

export function useVault(member: Member) {
  const [members, setMembers] = useState<Member[]>([]);
  const [owned, setOwned] = useState<Credential[]>([]);
  const [shared, setShared] = useState<Credential[]>([]);
  const [ownedLoading, setOwnedLoading] = useState(true);
  const [sharedLoading, setSharedLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const isAdmin = member.role === 'admin';

  useEffect(() => {
    return onSnapshot(
      collection(db, MEMBERS),
      (snap) => setMembers(snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Member)),
      () => setError('No se pudo cargar la lista de usuarios.'),
    );
  }, []);

  useEffect(() => {
    const itemsRef = collection(db, ITEMS);
    const q: Query = isAdmin ? itemsRef : query(itemsRef, where('ownerUid', '==', member.id));
    setOwnedLoading(true);
    return onSnapshot(
      q,
      (snap) => {
        setOwned(snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Credential));
        setOwnedLoading(false);
      },
      () => {
        setError('No se pudieron cargar las credenciales.');
        setOwnedLoading(false);
      },
    );
  }, [member.id, isAdmin]);

  // Shared entries come from the bacarpassShared Cloud Function without secrets;
  // Firestore rules do not let recipients read the shared documents.
  useEffect(() => {
    setShared([]);
    if (isAdmin) {
      setSharedLoading(false);
      return;
    }
    let cancelled = false;
    setSharedLoading(true);
    const refresh = () =>
      listSharedWithMe(member.id)
        .then((list) => !cancelled && setShared(list))
        .catch(() => !cancelled && setError('No se pudieron cargar las credenciales compartidas.'))
        .finally(() => !cancelled && setSharedLoading(false));
    refresh();
    const timer = setInterval(refresh, SHARED_REFRESH_MS);
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [member.id, isAdmin]);

  const items = useMemo(() => {
    const ownedIds = new Set(owned.map((i) => i.id));
    return [...owned, ...shared.filter((i) => !ownedIds.has(i.id))];
  }, [owned, shared]);

  return { members, items, loading: ownedLoading || sharedLoading, error };
}
