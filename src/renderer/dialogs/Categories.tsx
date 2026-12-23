import { useState } from 'react';
import type { Category } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { attempt, get, set } from '../lib/store.ts';
import { Button } from '../lib/ui.tsx';
import { Dialog } from './Frame.tsx';

export const SWATCHES = ['#E74856', '#FF8C00', '#E8C500', '#5FBE7D', '#00B7C3', '#3A96DD', '#8764B8', '#E3008C', '#A4262C', '#8F6B00', '#0B6A0B', '#004E8C', '#5C2E91', '#69797E'];

export function Categories({ onClose }: { onClose: () => void }) {
  const [list, setList] = useState<(Category & { key: number })[]>(() => get().categories.map((c, key) => ({ ...c, key })));
  const [error, setError] = useState('');
  const edit = (key: number, patch: Partial<Category>) => { setError(''); setList(l => l.map(c => c.key === key ? { ...c, ...patch } : c)); };
  const save = async () => {
    const out = list.map(c => ({ name: c.name.trim(), color: c.color }));
    if (out.some(c => !c.name)) { setError('Every category needs a name.'); return; }
    const twice = out.find((c, i) => out.findIndex(x => x.name.toLowerCase() === c.name.toLowerCase()) !== i);
    if (twice) { setError(`There are two categories called “${twice.name}”. Give one of them another name.`); return; }
    if (await attempt(call('categories.save', out).then(() => true))) { set({ categories: out }); onClose(); }
  };
  return <Dialog title="Colour categories" width={480} onClose={onClose} footer={<>{error && <span className="field-error foot-note" role="alert">{error}</span>}<Button onClick={onClose}>Cancel</Button><Button primary onClick={() => void save()}>Save</Button></>}>
    <p className="lead">Use categories to colour-code messages, appointments and tasks.</p>
    <ul className="cat-list">{list.map(c => <li key={c.key}>
      <input type="color" value={c.color} list="swatches" aria-label={`Colour for ${c.name || 'new category'}`} onChange={e => edit(c.key, { color: e.target.value.toUpperCase() })} />
      <input value={c.name} aria-label="Category name" autoFocus={!c.name} maxLength={60} onChange={e => edit(c.key, { name: e.target.value })} />
      <Button icon="delete" aria-label={`Delete ${c.name}`} onClick={() => setList(l => l.filter(x => x !== c))} />
    </li>)}</ul>
    <datalist id="swatches">{SWATCHES.map(c => <option key={c} value={c} />)}</datalist>
    <Button icon="add" onClick={() => setList(l => [...l, { name: '', color: SWATCHES.find(s => !l.some(c => c.color === s)) ?? SWATCHES[0]!, key: Math.max(0, ...l.map(c => c.key)) + 1 }])}>New category</Button>
    <p className="muted">Renaming or deleting a category here doesn’t change messages that already use it.</p>
  </Dialog>;
}
