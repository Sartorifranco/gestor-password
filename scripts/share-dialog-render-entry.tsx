import { renderToStaticMarkup } from 'react-dom/server';
import { ShareDialog } from '../src/components/dialogs';
import { ToastProvider } from '../src/components/ui';
import type { Credential, Member } from '../src/types';

export function renderShareDialog(members: Member[]): string {
  const item = {
    id: 'item-under-test',
    title: 'Mailbox',
    username: 'mailbox',
    passwordValue: '',
    url: '',
    tag: 'Mail',
    createdBy: 'coworker',
    ownerUid: 'uid-coworker',
    sharedAccess: [],
    sharedWithUids: [],
  } as Credential;
  return renderToStaticMarkup(
    <ToastProvider>
      <ShareDialog item={item} members={members} onClose={() => {}} />
    </ToastProvider>,
  );
}
