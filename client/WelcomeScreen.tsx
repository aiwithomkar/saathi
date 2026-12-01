import { useState } from 'react';
import { ArrowRight, CheckCircle2, Headphones, RefreshCw, ShieldCheck, WifiOff } from 'lucide-react';
import { PrimaryButton } from './components';

function privateLinkPath(value: string): string | null {
  try {
    const url = new URL(value.trim());
    const token = url.searchParams.get('token');
    if (url.origin !== window.location.origin || !['http:', 'https:'].includes(url.protocol) || url.pathname !== '/api/auth/bootstrap' || url.username || url.password || url.hash || [...url.searchParams.keys()].length !== 1 || !token || !/^[A-Za-z0-9_-]{32,200}$/.test(token)) return null;
    return `/api/auth/bootstrap?token=${encodeURIComponent(token)}`;
  } catch { return null; }
}

export function WelcomeScreen({ connectionError, onRetry }: { connectionError: string | null; onRetry: () => void }) {
  const [link, setLink] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const path = privateLinkPath(link);
    if (!path) { setLinkError('Paste the complete private link shared with you for this Saathi website.'); return; }
    setLinkError(null); setOpening(true); setLink('');
    // GET opens the existing confirmation page; only its explicit form signs in.
    window.location.assign(path);
  };
  return <section className="welcome-screen">
    <div className="welcome-symbol"><Headphones size={42} strokeWidth={1.5} /></div>
    <h1>A little help.<br />Every step.</h1>
    <p>Your work, your progress, and a voice to guide you along the way.</p>
    <div className={`welcome-connection ${connectionError ? 'unavailable' : ''}`} role="status">{connectionError ? <WifiOff size={17} /> : <CheckCircle2 size={17} />}<span>{connectionError ? 'Connection needs attention' : 'Connected · sign-in needed'}</span></div>
    {connectionError && <div className="welcome-connection-error"><p role="alert">{connectionError}</p><button type="button" className="text-button" onClick={onRetry}><RefreshCw size={16} />Retry connection</button></div>}
    <form className="private-link-form" onSubmit={submit} noValidate>
      <label htmlFor="private-worker-link">Your private worker link</label>
      <p id="private-link-hint">Copy the full link shared with you, paste it below, then continue to sign in.</p>
      <input id="private-worker-link" type="url" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={2048} placeholder="Paste the full link here" value={link} onChange={event => { setLink(event.target.value); setLinkError(null); }} aria-describedby={linkError ? 'private-link-hint private-link-error' : 'private-link-hint'} aria-invalid={Boolean(linkError)} disabled={opening} />
      {linkError && <p id="private-link-error" className="form-error" role="alert">{linkError}</p>}
      <PrimaryButton type="submit" disabled={!link.trim()} busy={opening}>Continue to sign in<ArrowRight size={18} /></PrimaryButton>
    </form>
    <p className="private-link-guidance">Don’t have a link? Ask the person running your demo for a new private worker link.</p>
    <div className="secure-note"><ShieldCheck size={19} /><span>Your private link protects your job and call recordings. Keep it to yourself.</span></div>
  </section>;
}
