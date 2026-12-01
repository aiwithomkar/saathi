import { useEffect, useRef, useState } from 'react';
import { AlertCircle, BookOpen, Camera, MapPin, Phone, X } from 'lucide-react';
import { useWorkerLanguage } from './WorkerLanguage';
import type { Job } from './types';
import { post } from './api';
import { HelpButton, PrimaryButton, useDialogFocus } from './components';
import type { useWorkerApp } from './useWorkerApp';

const reasons = [
  { type: 'missing_equipment', label: 'Mop missing' },
  { type: 'customer_unavailable', label: 'Customer unavailable' },
  { type: 'unsafe', label: 'Unsafe work area' },
  { type: 'technical', label: 'App or phone problem' },
  { type: 'other', label: 'Something else' },
] as const;

export function WorkerSupport({ app, activeCall }: { app: ReturnType<typeof useWorkerApp>; activeCall: boolean }) {
  const { t } = useWorkerLanguage();
  const [panel, setPanel] = useState<'guide' | 'issue' | null>(null);
  const [reason, setReason] = useState<(typeof reasons)[number] | null>(null);
  const submitting = useRef(false);
  const [description, setDescription] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const busy = app.pending === 'issue';
  const close = () => { if (!busy) setPanel(null); };
  const dialogRef = useDialogFocus(Boolean(panel), close);
  const job = app.state!.job;
  useEffect(() => {
    if (job.issue && panel === 'issue' && !busy) {
      setPanel(null); setReason(null); setDescription(''); setSaveError(null);
    }
  }, [busy, job.issue, panel]);
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!reason || submitting.current || app.pending || job.issue) return;
    const note = description.trim();
    if (reason.type === 'other' && !note) return;
    const text = reason.type === 'other' ? note : [t(reason.label), note].filter(Boolean).join(' — ');
    if (text.length > 500) return;
    submitting.current = true;
    setSaveError(null);
    try {
      const ok = await app.perform('issue', async () => {
        const receipt = await post<{ ok: boolean; job?: Job }>(`/api/jobs/${job.id}/issue`, { type: reason.type, description: text }, { assignment: job.assignedAt });
        if (!receipt.ok || receipt.job?.assignedAt !== job.assignedAt || receipt.job.id !== job.id || receipt.job.issue?.description !== text || receipt.job.issue.type !== reason.type) {
          throw new Error(t('Could not confirm the saved report.'));
        }
        return receipt;
      }, t('Problem saved. Your job is paused and your progress is safe.'));
      if (ok) { setDescription(''); setReason(null); setPanel(null); }
      else setSaveError(t('Your problem was not confirmed as saved. Your note is still here; check the connection and retry.'));
    } finally { submitting.current = false; }
  };
  const noteLimit = reason && reason.type !== 'other' ? 500 - t(reason.label).length - 3 : 500;
  return <>
    <div className="worker-support" aria-label={t('Worker resources')}>
      <button type="button" onClick={event => { event.currentTarget.focus(); setPanel('guide'); }}><BookOpen size={19} /><span>{t('Using Saathi')}</span></button>
    </div>
    <div className="help-area"><div className="help-actions">
      <button className="button secondary problem-shortcut" type="button" disabled={Boolean(app.pending) || Boolean(job.issue) || job.status === 'completed'} onClick={event => { event.currentTarget.focus(); setSaveError(null); setPanel('issue'); }}><AlertCircle size={19} /><span>{t('Report a problem')}</span></button>
      <HelpButton onClick={() => void app.requestCall('help')} busy={app.pending === 'call'} disabled={Boolean(app.pending) || activeCall || !app.state!.capabilities.calling} />
    </div>{!app.state!.capabilities.calling && <p className="action-hint">{t('Voice calling is unavailable right now.')}</p>}</div>
    {panel && <div className="sheet-backdrop" onClick={close}><section ref={dialogRef} className="support-sheet" data-saathi-overlay={panel} role="dialog" aria-modal="true" aria-label={panel === 'guide' ? t('Using Saathi') : t('Report a problem')} onClick={event => event.stopPropagation()}>
      <div className="sheet-heading"><h2>{panel === 'guide' ? t('A little guidance.') : t('What’s getting in the way?')}</h2><button className="icon-button" type="button" aria-label={t('Close help')} disabled={busy} onClick={close}><X size={22} /></button></div>
      {panel === 'guide' ? <>
        <p className="muted">{t('Your saved steps stay with you when you switch apps.')}</p>
        <div className="guide-item"><Phone size={24} /><div><h3>{t('Talk and use the app')}</h3><p>{t('Tap Help — call me. Answer on speakerphone, then return to this Safari tab. The voice companion can guide you to a step while you keep the app open.')}</p></div></div>
        <div className="guide-item"><MapPin size={24} /><div><h3>{job.arrivalTest?.mode === 'simulation' ? t('Your seated demo') : t('Maps and location')}</h3><p>{job.arrivalTest?.mode === 'simulation' ? t('No GPS or walking is needed. In the travelling case, try I’ve reached while away, then tap Simulate reaching home and I’ve reached again. An accepted arrival requests a real guidance call.') : t('Tap Get directions, then return here. At the test home, tap I’ve reached and allow location. You need to be within 150 m with a clear GPS reading. If permission is denied, allow it for this site in Safari and try Share again.')}</p></div></div>
        <div className="guide-item"><Camera size={24} /><div><h3>{t('A photo is saved after upload')}</h3><p>{t('Tap Take photo to use the camera or photo library. Review it, then tap Save photo. Keep this tab open until it says Photo saved. You can retry an upload without losing earlier steps.')}</p></div></div>
        <p className="support-note">{t('The agent cannot open Safari, Maps, the camera or permission prompts for you. Those actions need your tap.')}</p>
        <PrimaryButton onClick={close}>{t('Got it')}</PrimaryButton>
      </> : <form className="issue-form" onSubmit={event => void save(event)}>
        <p className="muted">{t('Save the problem with this job. Work pauses until the demo presenter resolves it; this does not contact a human dispatcher.')}</p>
        <fieldset className="scenario-choices issue-choices" disabled={busy}>
          <legend>{t('What happened?')}</legend>
          {reasons.map(item => <label key={item.type} className={reason?.type === item.type ? 'selected' : ''}>
            <input type="radio" name="problem-reason" value={item.type} checked={reason?.type === item.type} onChange={() => setReason(item)} />
            <span>{t(item.label)}</span>
          </label>)}
        </fieldset>
        {reason?.type === 'unsafe' && <p className="support-note safety-note">{t('Stop the task and move away from the unsafe area before continuing.')}</p>}
        {reason?.type === 'other' ? <>
          <label htmlFor="issue-description">{t('Describe the problem')}</label>
          <textarea id="issue-description" rows={2} maxLength={500} value={description} onChange={event => setDescription(event.target.value)} disabled={busy} required />
        </> : reason && <details className="optional-note">
          <summary>{t('Add a short note (optional)')}</summary>
          <textarea aria-label={t('Add a short note (optional)')} rows={2} maxLength={noteLimit} value={description} onChange={event => setDescription(event.target.value)} disabled={busy} />
        </details>}
        {description.length > noteLimit && <p className="inline-error">{t('Please shorten the note.')}</p>}
        {saveError && <p className="inline-error" role="alert">{saveError}</p>}
        <PrimaryButton type="submit" busy={busy} disabled={!reason || (reason.type === 'other' && !description.trim()) || description.length > noteLimit || Boolean(app.pending) || Boolean(job.issue)}>{t('Save problem & pause')}</PrimaryButton>
        <button className="text-button" type="button" onClick={close} disabled={busy}>{t('Cancel')}</button>
      </form>}
    </section></div>}
  </>;
}
