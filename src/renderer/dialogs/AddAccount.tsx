import { useEffect, useRef, useState, type ReactNode } from 'react';
import { APP_NAME, DOCS_URL } from '../../shared/brand.ts';
import type { AccountConfig, Detected, ServerConfig } from '../../shared/types.ts';
import { isValid } from '../compose/addresses.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, openDialog, toast, useStore } from '../lib/store.ts';
import { Button, Field } from '../lib/ui.tsx';
import { onlyHere } from './Accounts.tsx';
import { Dialog } from './Frame.tsx';

const NAMES = { microsoft: 'Microsoft', google: 'Google' };
// Sign-in buttons carry each company's own mark, in its own colours, as their guidelines ask.
const Mark = ({ who }: { who: 'microsoft' | 'google' }) => who === 'microsoft'
  ? <svg width="20" height="20" viewBox="0 0 21 21" aria-hidden="true"><path fill="#f25022" d="M0 0h10v10H0z" /><path fill="#7fba00" d="M11 0h10v10H11z" /><path fill="#00a4ef" d="M0 11h10v10H0z" /><path fill="#ffb900" d="M11 11h10v10H11z" /></svg>
  : <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.7 1.2 9.2 3.6l6.9-6.9C35.9 2.4 30.5 0 24 0 14.6 0 6.5 5.4 2.6 13.2l8 6.2C12.4 13.7 17.7 9.5 24 9.5z" /><path fill="#4285F4" d="M47 24.6c0-1.6-.2-3.1-.4-4.6H24v9h12.9c-.6 3-2.3 5.5-4.8 7.2l7.7 6C44.4 38 47 31.9 47 24.6z" /><path fill="#FBBC05" d="M10.5 28.6a14.5 14.5 0 0 1 0-9.2l-8-6.2a24 24 0 0 0 0 21.6l8-6.2z" /><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.7-6c-2.2 1.5-4.9 2.3-8.2 2.3-6.3 0-11.6-4.2-13.5-9.9l-8 6.2C6.5 42.6 14.6 48 24 48z" /></svg>;

/** The big sign-in button and the wait while someone is in their browser. */
export function BrowserSignIn({ who, run, onDone }: { who: 'microsoft' | 'google'; run: () => Promise<unknown>; onDone: () => void }) {
  const [state, setState] = useState<'idle' | 'waiting'>('idle'), [error, setError] = useState('');
  const turn = useRef(0), waiting = useRef(false);
  // Finishing in the browser later must not add an account nobody is waiting for any more.
  const giveUp = () => { turn.current++; if (waiting.current) void call('accounts.cancelSignIn').catch(() => {}); waiting.current = false; };
  useEffect(() => giveUp, []);
  const start = () => {
    const mine = ++turn.current; setState('waiting'); setError(''); waiting.current = true;
    run().then(() => { if (turn.current === mine) { waiting.current = false; onDone(); } }, e => { if (turn.current === mine) { waiting.current = false; setState('idle'); setError((e as Error).message); } });
  };
  if (state === 'waiting') return <div className="wait" role="status"><span className="spinner" /><div><b>Finish signing in in your browser</b><p>{NAMES[who]} has opened there. This window carries on by itself once you’re done.</p></div>
    <Button onClick={() => { giveUp(); setState('idle'); }}>Cancel</Button></div>;
  return <><button type="button" className="sign-in" onClick={start} autoFocus><Mark who={who} />Sign in with {NAMES[who]}</button>
    <p className="muted">You sign in on {NAMES[who]}’s own page. {APP_NAME} never sees your password.</p>
    {error && <p className="field-error" role="alert">{error}</p>}</>;
}

const HOW = `${DOCS_URL}MICROSOFT-365.md`;
/** Until Outlookout comes with its own ID: what to ask for and whom, and a place to put it. */
function MicrosoftId({ onSaved }: { onSaved: () => void }) {
  const [id, setId] = useState(''), [error, setError] = useState('');
  const save = async () => {
    const value = id.trim().toLowerCase();
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)) { setError('That isn’t a complete ID. It has 36 characters: groups of letters and numbers with dashes in between.'); return; }
    if (await attempt(call('settings.set', { microsoftClientId: value }).then(() => true))) onSaved();
  };
  return <><div className="note warn"><Icon name="info" /><div><b>Signing in with Microsoft needs an ID first</b>
      <p>Microsoft only lets people sign in to apps that are registered with it, and this copy of {APP_NAME} isn’t yet.</p>
      <p>Ask whoever looks after your computers for “the application ID for {APP_NAME}”, and send them the instructions. It’s free and takes about ten minutes.</p>
      <div className="bar"><Button icon="open" onClick={() => void attempt(call('host.openLink', HOW))}>Open the instructions</Button><Button icon="copy" onClick={() => void attempt(call('host.copyText', HOW).then(() => toast('Link copied. Paste it into a message.')))}>Copy the link</Button></div></div></div>
    <form id="ms-id" noValidate onSubmit={e => { e.preventDefault(); void save(); }}><Field label="Application ID" hint="For administrators, or once you have been given it. It’s needed once on this computer." error={error}><input autoFocus value={id} onChange={e => { setId(e.target.value); setError(''); }} placeholder="00000000-0000-0000-0000-000000000000" spellCheck={false} aria-invalid={!!error} /></Field></form>
    <p className="muted">Addresses that aren’t with Microsoft work without it.</p></>;
}

type Security = ServerConfig['security'];
function Server({ title, value, onChange }: { title: string; value: ServerConfig; onChange: (v: ServerConfig) => void }) {
  return <fieldset className="server"><legend>{title}</legend>
    <Field label="Server"><input value={value.host} onChange={e => onChange({ ...value, host: e.target.value.trim() })} spellCheck={false} required /></Field>
    <Field label="Port"><input type="number" min={1} max={65535} value={value.port} onChange={e => onChange({ ...value, port: Number(e.target.value) })} required /></Field>
    <Field label="Security" error={value.security === 'none' ? 'Anyone on the same network can read your password and your mail.' : undefined}><select value={value.security} onChange={e => onChange({ ...value, security: e.target.value as Security })}><option value="tls">Encrypted (SSL/TLS)</option><option value="starttls">Encrypted after connecting (STARTTLS)</option><option value="none">Not encrypted</option></select></Field>
    <Field label="User name"><input value={value.username} onChange={e => onChange({ ...value, username: e.target.value })} spellCheck={false} /></Field>
  </fieldset>;
}

export function AddAccount({ onClose }: { onClose: () => void }) {
  const accounts = useStore(s => s.accounts);
  const [first] = useState(() => accounts.every(onlyHere));
  const [email, setEmail] = useState(''), [name, setName] = useState(''), [password, setPassword] = useState('');
  const [found, setFound] = useState<Detected | null>(null), [config, setConfig] = useState<AccountConfig>({});
  const [step, setStep] = useState<'email' | 'signin' | 'done'>('email'), [busy, setBusy] = useState(false), [manual, setManual] = useState(false);
  const [errors, setErrors] = useState<{ email?: string; password?: string; server?: string }>({});
  const detect = async () => {
    const address = email.trim();
    if (!isValid(address)) { setErrors({ email: 'Enter your full email address, such as name@example.com.' }); return; }
    setBusy(true); setErrors({});
    const host = address.split('@')[1]!, guess = { port: 993, security: 'tls' as Security, username: address, host: `imap.${host}` };
    let d: Detected;
    try { d = await call('accounts.detect', address); } catch (e) { d = { kind: 'unknown', provider: '', config: {}, note: (e as Error).message }; }
    setConfig({ auth: 'password', ...d.config, imap: d.config.imap ?? guess, smtp: d.config.smtp ?? { ...guess, host: `smtp.${host}`, port: 465 } });
    // What was only guessed is shown.
    setFound(d); setManual(d.kind === 'unknown' || (d.kind === 'imap' && !d.config.smtp)); setBusy(false); setStep('signin');
  };
  const signIn = async () => {
    if (!password) { setErrors({ password: 'Enter your password.' }); return; }
    setBusy(true); setErrors({});
    try { await call('accounts.addImap', { email: email.trim(), name: name.trim() || email.trim().split('@')[0]!, config: { ...config, auth: 'password' }, password }); setStep('done'); }
    catch (e) {
      const m = (e as Error).message;
      if (/password|sign.?in|signed in|user ?name|credential|log ?in/i.test(m)) setErrors({ password: m }); else { setErrors({ server: m }); setManual(true); }
    } finally { setBusy(false); }
  };
  const back = () => { setStep('email'); setErrors({}); setPassword(''); };
  const oauth = found?.kind === 'microsoft' || found?.kind === 'google' ? found.kind : null;
  const title = step === 'done' ? 'Account added' : first ? `Welcome to ${APP_NAME}` : 'Add an email account';

  let body: ReactNode, footer: ReactNode;
  if (step === 'email') {
    body = <form id="add" className={first ? 'welcome' : ''} noValidate onSubmit={e => { e.preventDefault(); void detect(); }}>
      {first ? <><div className="welcome-mark" aria-hidden="true"><Icon name="mail" filled size={36} /></div><p className="lead">Your email, calendar and contacts in one place, kept safely on this computer. Let’s connect your first account.</p></>
        : <p className="lead">Outlook, Microsoft 365, Gmail, iCloud, Yahoo and any other email address will work.</p>}
      <Field label="Email address" error={errors.email}><input type="email" autoFocus value={email} onChange={e => { setEmail(e.target.value); setErrors({}); }} placeholder="name@example.com" autoComplete="email" spellCheck={false} aria-invalid={!!errors.email} /></Field>
      <button type="button" className="row-link" onClick={() => openDialog('import', { kind: 'pst' })}><Icon name="arrow_import" /><span><b>Import an Outlook data file</b><small>Bring in mail from a .pst or .ost file, even one Outlook can’t open any more</small></span><Icon name="chevron_right" size={16} /></button>
    </form>;
    footer = <><Button onClick={onClose}>{first ? 'Not now' : 'Cancel'}</Button><Button primary type="submit" form="add" disabled={busy}>{busy ? 'Looking up settings…' : 'Continue'}</Button></>;
  } else if (step === 'signin' && found?.needsId) {
    body = <><p className="who"><Icon name="mail" />{email}</p><MicrosoftId onSaved={() => setFound({ ...found, needsId: false })} /></>;
    footer = <><Button onClick={back}>Back</Button><Button primary type="submit" form="ms-id">Save and continue</Button></>;
  } else if (step === 'signin' && oauth) {
    body = <><p className="who"><Icon name="mail" />{email}</p>{found!.note && <p className="note">{found!.note}</p>}
      <BrowserSignIn who={oauth} run={() => call('accounts.addOAuth', { provider: oauth, email: email.trim(), name: name.trim() || undefined })} onDone={() => setStep('done')} />
      {oauth === 'google' && <p className="muted"><button type="button" className="link" onClick={() => { setFound({ ...found!, kind: 'imap', note: undefined }); setManual(true); }}>Use a password and server settings instead</button></p>}</>;
    footer = <Button onClick={back}>Back</Button>;
  } else if (step === 'signin') {
    body = <form id="add" noValidate onSubmit={e => { e.preventDefault(); void signIn(); }}>
      <p className="who"><Icon name="mail" />{email}{found?.provider && <span className="muted">{found.provider}</span>}</p>
      {found?.note && <p className="note">{found.note}</p>}
      <Field label="Password" error={errors.password}><input type="password" autoFocus value={password} onChange={e => { setPassword(e.target.value); setErrors({}); }} autoComplete="current-password" aria-invalid={!!errors.password} /></Field>
      <Field label="Your name" hint="People see this next to your address when you write to them."><input value={name} onChange={e => setName(e.target.value)} autoComplete="name" /></Field>
      {errors.server && <p className="field-error block" role="alert">{errors.server}</p>}
      <details className="servers" open={manual} onToggle={e => setManual(e.currentTarget.open)}><summary>Server settings</summary>
        <p className="muted">{found?.kind === 'unknown' ? 'We don’t know this email provider, so these are our best guess. Your provider’s help pages list the right ones.' : 'These are filled in for you. Change them only if your email provider gave you different ones.'}</p>
        <Server title="Incoming mail (IMAP)" value={config.imap!} onChange={imap => setConfig({ ...config, imap })} /><Server title="Outgoing mail (SMTP)" value={config.smtp!} onChange={smtp => setConfig({ ...config, smtp })} />
      </details>
    </form>;
    footer = <><Button onClick={back} disabled={busy}>Back</Button><Button primary type="submit" form="add" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</Button></>;
  } else {
    body = <div className="finished"><Icon name="checkmark_circle" filled size={44} /><p><b>{email}</b> is ready.</p><p className="muted">Your newest mail arrives first. Older mail keeps downloading in the background, so you can start straight away.</p></div>;
    footer = <><Button onClick={() => { setEmail(''); setName(''); setFound(null); back(); }}>Add another account</Button><Button primary autoFocus onClick={onClose}>Start reading</Button></>;
  }
  return <Dialog title={title} width={520} onClose={onClose} footer={footer}>{body}</Dialog>;
}

export function SignInAgain({ accountId, onClose }: { accountId: string; onClose: () => void }) {
  // A shared mailbox is opened with somebody's own sign-in.
  const all = useStore(s => s.accounts), asked = all.find(a => a.id === accountId), account = all.find(a => a.id === asked?.config.sharedFrom) ?? asked;
  const [password, setPassword] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  if (!account) return null;
  const oauth = account.kind === 'graph' ? 'microsoft' : account.config.auth === 'google' || account.config.auth === 'microsoft' ? account.config.auth : null;
  const done = () => { toast(`${account.email} is connected again.`); onClose(); };
  const go = async () => { setBusy(true); setError(''); try { await call('accounts.reauth', accountId, password); done(); } catch (e) { setError((e as Error).message); setBusy(false); } };
  return <Dialog title="Sign in again" width={480} onClose={onClose} footer={<><Button onClick={onClose}>Not now</Button>{!oauth && <Button primary type="submit" form="again" disabled={busy || !password}>{busy ? 'Signing in…' : 'Sign in'}</Button>}</>}>
    <p className="who"><Icon name="mail" />{account.email}</p>
    <p className="lead">{account !== asked && account.status.state !== 'auth' ? asked!.status.message : 'Your sign-in has expired or your password has changed.'} Mail already on this computer is safe; new mail arrives once you sign in.</p>
    {oauth ? <BrowserSignIn who={oauth} run={() => call('accounts.reauth', account.status.state === 'auth' ? account.id : accountId)} onDone={done} />
      : <form id="again" onSubmit={e => { e.preventDefault(); void go(); }}><Field label="Password" error={error}><input type="password" autoFocus value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" /></Field></form>}
  </Dialog>;
}
