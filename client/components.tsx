import { useWorkerLanguage } from './WorkerLanguage';
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Camera, Check, CheckCircle2, ChevronRight, ImagePlus, Loader2, Phone, Upload, X } from 'lucide-react';
import { api, ApiError } from './api';
import { preparePhoto } from './photo';
import { recordActivity } from './activity';
import { STAGES } from './types';
import type { Job, JobScreenName, StepId } from './types';

export function Brand() { return <div className="brand" aria-label="Saathi"><span className="brand-mark" aria-hidden="true"><i /><i /></span><span>saathi</span></div>; }
export function Spinner({ label = 'Loading' }: { label?: string }) { return <Loader2 className="spin" size={20} aria-label={label} />; }
export function Progress({ current, onSelect }: { current: JobScreenName; onSelect: (screen: JobScreenName) => void }) {
  const { t } = useWorkerLanguage();
 
  const index = STAGES.findIndex(stage => stage.id === current);
  return <nav className="job-progress" aria-label={t('Job stages')}>{STAGES.map((stage, i) => <button type="button" key={stage.id} disabled={i > Math.max(1, index)} className={`progress-step ${i === index ? 'current' : ''} ${i < index ? 'past' : ''}`} onClick={() => onSelect(stage.id)} aria-current={i === index ? 'step' : undefined}><span className="progress-dot">{i < index && <Check size={12} />}</span><span>{t(stage.label)}</span></button>)}</nav>;
}
export function PrimaryButton({ children, onClick, busy, disabled, type = 'button', className = '' }: { children: React.ReactNode; onClick?: () => void; busy?: boolean; disabled?: boolean; type?: 'button' | 'submit'; className?: string }) { return <button type={type} className={`button primary ${className}`} onClick={onClick} disabled={disabled || busy}>{busy ? <Spinner /> : children}</button>; }
export function EmptyState({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) { return <div className="empty-state"><div className="empty-icon">{icon}</div><h2>{title}</h2><p>{children}</p></div>; }
export function HelpButton({ onClick, disabled, busy }: { onClick: () => void; disabled?: boolean; busy?: boolean }) {
  const { t } = useWorkerLanguage();
  return <button type="button" className="button help-button" onClick={onClick} disabled={disabled || busy}>{busy ? <Spinner /> : <Phone size={20} />}<span>{busy ? t('Requesting your call…') : t('Help — call me')}</span></button>; }
export function CheckRow({ icon, title, detail, complete = false, children, highlighted = false }: { icon: React.ReactNode; title: string; detail: string; complete?: boolean; children?: React.ReactNode; highlighted?: boolean }) { return <div className={`check-row ${complete ? 'complete' : ''} ${highlighted ? 'agent-highlight' : ''}`}><div className="check-icon">{complete ? <Check size={23} /> : icon}</div><div className="check-copy"><h3>{title}</h3><p>{detail}</p></div>{children || (complete && <CheckCircle2 size={21} className="success-icon" />)}</div>; }

export function useDialogFocus(open: boolean, close: () => void) {
  const ref = useRef<HTMLElement>(null);
  const onClose = useRef(close); onClose.current = close;
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const oldOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const selectors = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]';
    const first = ref.current?.querySelector<HTMLElement>(selectors); first?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose.current(); }
      if (event.key !== 'Tab') return;
      const elements = Array.from(ref.current?.querySelectorAll<HTMLElement>(selectors) || []).filter(element => element.offsetParent !== null);
      if (!elements.length) return;
      const a = elements[0]; const b = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === a) { event.preventDefault(); b.focus(); }
      else if (!event.shiftKey && document.activeElement === b) { event.preventDefault(); a.focus(); }
    };
    document.addEventListener('keydown', keydown);
    return () => { document.removeEventListener('keydown', keydown); document.body.style.overflow = oldOverflow; previous?.focus(); };
  }, [open]);
  return ref;
}

export function PhotoCapture({ jobId, assignedAt, step, title, savedUrl, disabled, highlighted, onSaved, isCurrentAssignment }: { jobId: string; assignedAt: string; step: StepId; title: string; savedUrl: string | null; disabled?: boolean; highlighted?: boolean; onSaved: (job?: Job) => void; isCurrentAssignment: (assignment: string) => boolean }) {
  const { t, language } = useWorkerLanguage();
 
  const [draft, setDraft] = useState<{ file: File; url: string } | null>(null);
  const [phase, setPhase] = useState<'preparing' | 'saving' | 'checking' | null>(null);
  const [localError, setLocalError] = useState<string | null>(null); const [hint, setHint] = useState<string | null>(null); const [open, setOpen] = useState(false);
  const [receiptUrl, setReceiptUrl] = useState<string | null>(null); const [retry, setRetry] = useState(false); const [uncertain, setUncertain] = useState(false); const [previewFailed, setPreviewFailed] = useState(false);
  const operation = useRef(0); const alive = useRef(true); const busyRef = useRef(false); const uploadBaseline = useRef<string | null>(null); const reviewTrigger = useRef<HTMLButtonElement>(null);
  const busy = phase !== null; const confirmedUrl = savedUrl || receiptUrl;
  const valid = (id: number) => alive.current && operation.current === id && isCurrentAssignment(assignedAt);
  const close = () => { if (!busyRef.current) { setOpen(false); requestAnimationFrame(() => reviewTrigger.current?.focus()); } };
  const dialogRef = useDialogFocus(open, close);
  useEffect(() => { alive.current = true; return () => { alive.current = false; operation.current++; }; }, []);
  useEffect(() => () => { if (draft) URL.revokeObjectURL(draft.url); }, [draft]);
  const observe = (action: 'photo_picker' | 'photo_selection' | 'photo_upload', outcome: 'requested' | 'selected' | 'cancelled' | 'response_received' | 'failed') => recordActivity({ action, outcome, step, screen: step === 'before' ? 'arrival' : 'cleaning', ...(outcome === 'failed' ? { errorCode: action === 'photo_upload' ? 'upload_failed' as const : 'media_error' as const } : {}) }, assignedAt);
  const cancelled = () => { if (!isCurrentAssignment(assignedAt)) return; observe('photo_picker', 'cancelled'); setHint(draft || confirmedUrl ? 'No new photo selected. Your existing photo has not changed.' : 'No photo selected. Try the camera or choose from Photos.'); };
  const choose = async (file?: File) => {
    if (!file || busyRef.current || disabled || !isCurrentAssignment(assignedAt)) return;
    const id = ++operation.current; busyRef.current = true; observe('photo_selection', 'selected'); setOpen(true); setPhase('preparing'); setLocalError(null); setHint(null);
    try { const prepared = await preparePhoto(file); if (!valid(id)) return; setDraft({ file: prepared, url: URL.createObjectURL(prepared) }); setPreviewFailed(false); setRetry(false); setUncertain(false); }
    catch (error) { if (!valid(id)) return; observe('photo_selection', 'failed'); setLocalError(error instanceof Error ? error.message : 'We couldn’t open this photo. Try another.'); }
    finally { if (valid(id)) { busyRef.current = false; setPhase(null); } }
  };
  const finish = (job: Job | undefined, url: string) => {
    setReceiptUrl(url); setDraft(null); setRetry(false); setUncertain(false); setPreviewFailed(false); setLocalError(null); setHint('Photo saved for this job. फ़ोटो सहेज दी गई है।');
    onSaved(job); setOpen(false);
  };
  const checkSaved = async () => {
    if (busyRef.current) return; const id = ++operation.current; busyRef.current = true; setPhase('checking'); setLocalError(null);
    try {
      const state = await api<{ job: Job }>('/api/state'); if (!valid(id)) return;
      if (state.job.id !== jobId || state.job.assignedAt !== assignedAt) throw new Error('This job changed. Close this photo and refresh the app.');
      const saved = state.job.steps.find(item => item.id === step && item.status !== 'pending' && item.photoUrl);
      if (saved?.photoUrl && saved.photoUrl !== uploadBaseline.current) finish(state.job, saved.photoUrl);
      else { setUncertain(false); setRetry(true); setHint('The new photo is not confirmed as saved. Your prepared photo is ready to retry.'); }
    } catch { if (valid(id)) setLocalError('We could not check the saved photo. Keep this tab open, reconnect, then check again before retrying.'); }
    finally { if (valid(id)) { busyRef.current = false; setPhase(null); } }
  };
  const save = async () => {
    if (!draft || busyRef.current || disabled || previewFailed || uncertain || !isCurrentAssignment(assignedAt)) return;
    const id = ++operation.current; uploadBaseline.current = confirmedUrl; busyRef.current = true; observe('photo_upload', 'requested'); setPhase('saving'); setLocalError(null); setHint(null);
    try {
      const data = new FormData(); data.append('step', step); data.append('photo', draft.file);
      const result = await api<{ ok: boolean; job?: Job; photoUrl?: string }>(`/api/jobs/${encodeURIComponent(jobId)}/photos`, { method: 'POST', body: data, headers: { 'X-Saathi-Assignment': assignedAt } }, 60000);
      if (!valid(id)) return;
      const saved = result.job?.steps?.find(item => item.id === step && item.status !== 'pending' && item.photoUrl);
      if (result.ok && result.job?.id === jobId && result.job.assignedAt === assignedAt && saved?.photoUrl && saved.photoUrl === result.photoUrl) { observe('photo_upload', 'response_received'); finish(result.job, saved.photoUrl); }
      else throw new ApiError('The upload response did not confirm a saved photo. Check saved status before retrying.', 0, 'unconfirmed_upload');
    } catch (error) {
      if (!valid(id)) return; observe('photo_upload', 'failed'); setRetry(true);
      const unknown = error instanceof ApiError && (['timeout', 'network_error', 'database_unavailable', 'unconfirmed_upload'].includes(error.code) || (error.status >= 500 && error.code !== 'photo_storage_unavailable'));
      setUncertain(unknown); setLocalError(unknown ? 'We could not confirm whether this photo saved. Keep this tab open and check saved status before retrying.' : error instanceof Error ? error.message : 'Upload failed. Your photo is ready to retry.');
    } finally { if (valid(id)) { busyRef.current = false; setPhase(null); } }
  };
  const nativeControl = (source: 'camera' | 'gallery', caption: string, inputLabel: string, accessibleName: string, className: string) => <label className={`${className} native-photo-control`} role="button" aria-label={language === 'hi' ? caption + ' · ' + title : accessibleName} aria-disabled={Boolean(disabled || busy || uncertain)}>
    {source === 'camera' ? <Camera size={20} /> : <ImagePlus size={19} />}<span>{caption}</span>
    <input ref={input => { if (!input) return; input.addEventListener('cancel', cancelled); return () => input.removeEventListener('cancel', cancelled); }} type="file" accept="image/*" capture={source === 'camera' ? 'environment' : undefined} className="photo-native-input" aria-label={language === 'hi' ? caption + ' · ' + title : inputLabel} disabled={disabled || busy || uncertain} onClick={event => { event.currentTarget.value = ''; setHint(null); observe('photo_picker', 'requested'); }} onChange={event => { void choose(event.currentTarget.files?.[0]); }} />
  </label>;
  const openReview = () => { setPreviewFailed(false); if (previewFailed) setLocalError(null); setOpen(true); };
  return <>
    <div className={`photo-controls ${highlighted ? 'agent-highlight' : ''}`}>
      {confirmedUrl || draft ? <button ref={reviewTrigger} type="button" className="photo-trigger" onClick={openReview} disabled={disabled && !confirmedUrl} aria-label={language === 'hi' ? t('View saved photo') + ' · ' + title : confirmedUrl ? `Review ${title.toLowerCase()}` : `Add ${title.toLowerCase()}`}><CheckCircle2 size={21} /><span>{confirmedUrl ? t('View saved photo') : t('Photo ready to save')}</span><ChevronRight size={17} /></button> : nativeControl('camera', t('Take photo'), `Take ${title.toLowerCase()}`, `Add ${title.toLowerCase()}`, 'photo-trigger')}
      {!confirmedUrl && !draft && <>{nativeControl('gallery', t('Choose from photos'), `Choose ${title.toLowerCase()} from library`, t('Choose from photos'), 'photo-library-trigger')}<p className="photo-hint" lang="hi">कैमरा न खुले तो Photos से फ़ोटो चुनें।</p></>}
    </div>
    {open && <div className="sheet-backdrop" onClick={close}><section ref={dialogRef} className="photo-sheet" data-saathi-overlay={`${step}_photo`} role="dialog" aria-modal="true" aria-label={title} onClick={event => event.stopPropagation()}>
      <div className="sheet-heading"><h2>{title}</h2><button type="button" className="icon-button" aria-label={t('Close photo')} onClick={close} disabled={busy}><X size={22} /></button></div>
      <p className="muted">{t('Include the floor clearly. Avoid people and personal belongings in the photo.')}</p>
      <p className="photo-hindi" lang="hi">फ़ोटो लें, जाँचें और सहेजें।</p>
      {(draft?.url || confirmedUrl) && !previewFailed ? <div className="photo-preview"><img src={draft?.url || confirmedUrl || ''} alt={draft ? 'Photo ready to upload' : 'Saved job evidence'} onError={() => { setPreviewFailed(true); setLocalError(draft ? 'This preview could not be opened. Choose another photo before saving.' : 'Your photo is saved, but its preview could not load. Check your connection and reopen this photo.'); }} /><span>{draft ? t('Not uploaded yet') : t('Photo saved')}</span></div> : <div className="photo-placeholder"><Camera size={42} strokeWidth={1.4} /><span>{previewFailed ? t('Photo preview unavailable') : t('A clear view of your work')}</span></div>}
      {busy && <p className="photo-progress" role="status"><Spinner /><span>{phase === 'preparing' ? t('Preparing photo…') : phase === 'checking' ? t('Checking saved photo…') : t('Saving photo…')}<small lang="hi">{phase === 'preparing' ? 'फ़ोटो तैयार हो रही है। Safari खुला रखें।' : phase === 'checking' ? 'सहेजी हुई फ़ोटो देख रहे हैं।' : 'फ़ोटो सहेजने तक Safari खुला रखें।'}</small></span></p>}
      {localError && <div className="inline-error" role="alert">{localError}<small lang="hi">{uncertain ? 'फ़ोटो सहेजी गई या नहीं, पहले जाँचें।' : 'नीचे दिए विकल्प से फिर कोशिश करें।'}</small></div>}
      {hint && <p className="photo-hint" role="status">{t(hint)}</p>}
      {disabled ? <PrimaryButton onClick={close}>{t('Done')}</PrimaryButton> : <>
        {draft && <button type="button" className="button primary" disabled={busy || (!uncertain && previewFailed)} onClick={() => void (uncertain ? checkSaved() : save())}><Upload size={19} />{uncertain ? t('Check saved status') : retry ? t('Retry saving photo') : t('Save photo')}</button>}
        {nativeControl('camera', draft ? t('Take another photo') : confirmedUrl ? t('Retake photo') : t('Open camera'), `Take another ${title.toLowerCase()}`, draft ? t('Take another photo') : confirmedUrl ? t('Retake photo') : t('Open camera'), `button ${draft ? 'secondary' : 'primary'}`)}
        {nativeControl('gallery', t('Choose from photos'), `Choose another ${title.toLowerCase()} from library`, t('Choose from photos'), 'button secondary')}
        <p className="photo-hint" lang="hi">कैमरा न खुले तो Photos से फ़ोटो चुनें।</p>
        {draft && <p className="photo-draft-note">{t('Keep this photo step open until it is saved. You can retry here.')}</p>}
      </>}
    </section></div>}
  </>;
}
export function NextArrow() { return <ArrowRight size={20} />; }
