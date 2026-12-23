import { useState } from 'react';
import { FolderPicker } from '../dialogs/Folders.tsx';
import { Dialog } from '../dialogs/Frame.tsx';
import { Button } from '../lib/ui.tsx';
import { setUi, useUi } from './ui-state.ts';

/** The folder picker behind Move, Copy, Move folder and "Always move messages from…". */
export function MailDialogs() {
  const picker = useUi(s => s.picker), [to, setTo] = useState<number | null>(null);
  if (!picker) return null;
  const close = () => { setUi({ picker: null }); setTo(null); };
  const choose = () => { if (to !== null) { close(); picker.pick(to); } };
  return <Dialog title={picker.title} width={440} onClose={close} footer={<><Button onClick={close}>Cancel</Button><Button primary disabled={to === null} onClick={choose}>{picker.ok}</Button></>}>
    <FolderPicker value={to} onChange={setTo} onChoose={choose} accountId={picker.accountId} exclude={picker.exclude} top={picker.top} />
  </Dialog>;
}
