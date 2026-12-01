import { useWorkerLanguage } from './WorkerLanguage';
import { useState } from 'react';
import { FlaskConical, LocateFixed, X } from 'lucide-react';
import { getPosition, locationErrorCode, post } from './api';
import { PrimaryButton, useDialogFocus } from './components';
import { isActiveCallStatus } from '../shared/callStatus';
import type { useWorkerApp } from './useWorkerApp';
import { recordActivity } from './activity';

type Scenario = 'already_here' | 'travel' | 'gps';

export function DemoScenarios({ app }: { app: ReturnType<typeof useWorkerApp> }) {
  const { t: translate } = useWorkerLanguage();
  const t = app.session?.role === 'presenter' ? (text: string) => text : translate;
 
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Scenario>('already_here');
  const [confirmed, setConfirmed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const busy = app.pending === 'scenario';
  const close = () => { if (!busy) setOpen(false); };
  const dialogRef = useDialogFocus(open, close);
  if (!app.state) return null;
  const { job, capabilities, calls } = app.state;
  const simulation = job.arrivalTest?.mode === 'simulation';
  if (!capabilities.demoScenarios && !job.arrivalTest) return null;
  const activeCall = calls.some(call => isActiveCallStatus(call.status));
  const start = async () => {
    setSaveError(null);
    let saved = false;
    await app.perform('scenario', async () => {
      let body: unknown = { confirm: true, mode: 'simulation', scenario: selected };
      if (selected === 'gps') {
        const track = (outcome: 'requested' | 'response_received' | 'failed', error?: unknown) => { if (app.session?.role === 'worker') recordActivity({ action: 'location', outcome, ...(outcome === 'failed' ? { errorCode: locationErrorCode(error) } : {}) }, job.assignedAt); };
        track('requested');
        let position: GeolocationPosition;
        try { position = await getPosition(); track('response_received'); }
        catch (error) { track('failed', error); throw error; }
        body = { confirm: true, mode: 'gps', destination: { latitude: position.coords.latitude, longitude: position.coords.longitude, accuracy: position.coords.accuracy, capturedAt: new Date(position.timestamp).toISOString() } };
      }
      const result = await post('/api/demo/scenario', body, { assignment: job.assignedAt });
      saved = true;
      return result;
    });
    if (saved) setOpen(false);
    else setSaveError('Couldn’t confirm the new run. Refresh your connection before retrying.');
  };
  return <>
    <div className="demo-mode-bar" aria-label="Arrival test mode"><span><FlaskConical size={15} />{simulation ? t('Seated demo · no GPS') : t('Real GPS · 150 m radius')}</span>{capabilities.demoScenarios && <button type="button" onClick={event => { event.currentTarget.focus(); setSelected(job.arrivalTest?.mode === 'simulation' ? job.arrivalTest.scenario : 'already_here'); setConfirmed(false); setSaveError(null); setOpen(true); }}>{t('Demo scenarios')}</button>}</div>
    {open && <div className="sheet-backdrop" onClick={close}><section ref={dialogRef} className="support-sheet scenario-sheet" data-saathi-overlay="demo" role="dialog" aria-modal="true" aria-label={t('Demo scenarios')} onClick={event => event.stopPropagation()}>
      <div className="sheet-heading"><h2>{t('Try an arrival journey.')}</h2><button type="button" className="icon-button" aria-label={t('Close demo scenarios')} disabled={busy} onClick={close}><X size={22} /></button></div>
      <p className="muted">{t('Stay seated for the first two tests. Each choice starts a fresh job with all checks pending.')}</p>
      <fieldset className="scenario-choices" disabled={Boolean(app.pending) || activeCall}><legend className="visually-hidden">{t('Choose an arrival scenario')}</legend>
        <label className={selected === 'already_here' ? 'selected' : ''}><input type="radio" name="arrival-scenario" value="already_here" checked={selected === 'already_here'} onChange={() => setSelected('already_here')} /><span><strong>{t('Already at home')}</strong><small>{t('Tap I’ve reached. Simulated arrival is accepted, then complete the usual checks.')}</small></span></label>
        <label className={selected === 'travel' ? 'selected' : ''}><input type="radio" name="arrival-scenario" value="travel" checked={selected === 'travel'} onChange={() => setSelected('travel')} /><span><strong>{t('Travelling to home')}</strong><small>{t('Try I’ve reached while away. Then simulate reaching home and try again.')}</small></span></label>
        <label className={selected === 'gps' ? 'selected' : ''}><input type="radio" name="arrival-scenario" value="gps" checked={selected === 'gps'} onChange={() => setSelected('gps')} /><span><strong>{t('Real GPS test')}</strong><small>{t('Save your current place as the test home. Walk away, then return within 150 m with a clear location reading.')}</small></span></label>
      </fieldset>
      {selected === 'gps' && <p className="support-note"><LocateFixed size={17} />{t('Allow location on the next tap. Your phone’s real coordinates become this run’s destination. GPS accuracy can affect the result.')}</p>}
      <label className="scenario-confirm"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} disabled={Boolean(app.pending) || activeCall} /><span>{t('Start a fresh run and clear this job’s progress. Keep earlier calls and recordings.')}</span></label>
      {activeCall && <p className="inline-error" role="status">{t('Finish the current call before starting a new run.')}</p>}
      {saveError && <p className="inline-error" role="alert">{app.error || saveError}</p>}
      <PrimaryButton disabled={!confirmed || Boolean(app.pending) || activeCall} busy={busy} onClick={() => void start()}>{selected === 'gps' ? t('Use this place as GPS test home') : t('Start seated demo')}</PrimaryButton>
      <p className="action-hint">{t('Setup does not call you. An accepted I’ve reached tap requests a real guidance call.')}</p>
    </section></div>}
  </>;
}
