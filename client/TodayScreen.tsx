import { NextStepAudio } from './NextStepAudio';
import { useWorkerLanguage } from './WorkerLanguage';
import { useState } from 'react';
import { AlertCircle, ArrowRight, BrushCleaning, Camera, Check, CheckCircle2, ChevronDown, Clock3, Info, KeyRound, LocateFixed, MapPin, Navigation, Phone, QrCode, ShieldCheck } from 'lucide-react';
import { getPosition, locationErrorCode, post } from './api';
import { CheckRow, NextArrow, PhotoCapture, PrimaryButton, Progress, Spinner } from './components';
import { hasPhoto, locationSaved, money, stageForJob } from './types';
import type { Job, JobScreenName } from './types';
import type { useWorkerApp } from './useWorkerApp';
import { isActiveCallStatus } from '../shared/callStatus';
import { recordActivity } from './activity';

type Controller = ReturnType<typeof useWorkerApp>;

export function TodayScreen({ app }: { app: Controller }) {
  const { t, language } = useWorkerLanguage();
  const { state, screen, setScreen, pending, perform, refresh, setError, highlight, requestCall, setNotice } = app;
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const [scopeOpen, setScopeOpen] = useState(false);
  if (!state) return null;
  const { job } = state;
  const viewed = screen as JobScreenName;
  const assigned = job.status === 'assigned';
  const complete = job.status === 'completed';
  const paused = Boolean(job.issue);
  const mutationOptions = { assignment: job.assignedAt };
  const hasLocation = locationSaved(job);
  const simulation = job.arrivalTest?.mode === 'simulation' ? job.arrivalTest : null;
  const simulationUnavailable = Boolean(simulation && !state.capabilities.demoScenarios);
  const simulatedArrival = job.location?.status === 'simulated';
  const arrivalDetail = simulatedArrival ? t('Simulated arrival saved · no GPS used') : job.location?.status === 'captured' ? language === 'hi' ? `जगह दर्ज है · लगभग ${Math.round(job.location.accuracy)} मीटर की सटीकता` : `Location saved · accurate to about ${Math.round(job.location.accuracy)} m${job.location.distanceMeters !== undefined ? ` · about ${Math.round(job.location.distanceMeters)} m from test home` : ''}` : simulation ? t('Confirm your simulated position') : t('Confirm where you are');
  const before = job.steps.find(step => step.id === 'before');
  const arrivedReady = hasLocation && hasPhoto(job, 'before') && job.codeVerified;
  const workReady = hasPhoto(job, 'sweeping') && hasPhoto(job, 'mopping');
  const started = ['in_progress', 'awaiting_payment', 'payment_confirmed', 'completed'].includes(job.status);
  const paid = job.status === 'payment_confirmed' || complete;
  const invoiceReady = ['awaiting_payment', 'payment_confirmed', 'completed'].includes(job.status);
  const stage = stageForJob(job);
  const activeCall = state.calls.some(call => isActiveCallStatus(call.status));
  const greeting = new Date().getHours() < 12 ? t('Good morning') : new Date().getHours() < 17 ? t('Good afternoon') : t('Good evening');
  const mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${job.latitude},${job.longitude}`)}&travelmode=walking`;
  const highlightIs = (...values: string[]) => Boolean(highlight && values.includes(highlight));
  const photoSaved = (savedJob?: Job) => { if (savedJob && !app.acceptSavedJob(savedJob)) return; setNotice('Photo saved for this job. फ़ोटो सहेज दी गई है।'); void refresh(); };

  const reached = async () => {
    setScreen('arrival');
    let callError: string | undefined;
    const ok = await perform('location', async () => {
      let position: GeolocationPosition | null = null;
      if (!simulation) {
        recordActivity({ action: 'location', outcome: 'requested', screen: 'arrival' }, job.assignedAt);
        try { position = await getPosition(); recordActivity({ action: 'location', outcome: 'response_received', screen: 'arrival' }, job.assignedAt); }
        catch (error) { recordActivity({ action: 'location', outcome: 'failed', screen: 'arrival', errorCode: locationErrorCode(error) }, job.assignedAt); throw error; }
      }
      const evidence = position ? { latitude: position.coords.latitude, longitude: position.coords.longitude, accuracy: position.coords.accuracy, capturedAt: new Date(position.timestamp).toISOString() } : {};
      const result = await post<{ ok: boolean; job: typeof job; callError?: string }>(`/api/jobs/${job.id}/reached`, evidence, mutationOptions);
      callError = result.callError;
      return result;
    });
    if (ok) setNotice(`${t(simulation ? 'Simulated arrival saved. No GPS was used.' : 'Location saved.')} ${callError || t('Your arrival guidance call has been requested.')}`);
  };
  const verify = async (event: React.FormEvent) => {
    event.preventDefault(); setCodeError(null);
    const ok = await perform('code', () => post(`/api/jobs/${job.id}/verify-code`, { code }, mutationOptions));
    if (ok) { setCode(''); setNotice(t('Customer’s code verified.')); }
    else setCodeError(t('The code could not be verified. Check it with the customer and try again.'));
  };
  const showBill = async () => {
    const ready = await perform('show-bill', () => post<{ ok: boolean; job: Job }>(`/api/jobs/${job.id}/prepare-payment`, {}, mutationOptions));
    if (ready) setScreen('payment');
  };

  const guidance = <NextStepAudio key={viewed} job={job} callActive={activeCall || pending === 'call' || pending === 'location'} />;
  return <div className={`today-screen ${simulation ? 'simulation-today' : ''}`}>
    <div className="screen-intro">
      {viewed === 'job' && <p className="greeting">{greeting}, {t(state.worker.name.split(' ')[0])}</p>}
      <h1>{viewed === 'job' ? t('Let’s get to work.') : viewed === 'arrival' ? (hasLocation ? simulatedArrival ? t('Demo arrival saved.') : t('You’re here.') : t('Arrival checks.')) : viewed === 'cleaning' ? t('One step at a time.') : complete ? (language === 'hi' ? 'शाबाश, ' + t(state.worker.name.split(' ')[0]) + '।' : `Beautiful work, ${state.worker.name.split(' ')[0]}.`) : t('Let’s finish up.')}</h1>
      {viewed !== 'job' && <p className="subtitle">{viewed === 'arrival' ? (hasLocation ? simulatedArrival ? t('Simulated position accepted. Finish the checks below.') : t('Location saved. Finish the checks below.') : simulation ? t('Arrival is not saved yet. Try I’ve reached below.') : t('Arrival is not saved yet. Share your location first.')) : viewed === 'cleaning' ? t('Follow your checklist. Saathi is here to help.') : complete ? t('Your job is complete and your earnings are recorded.') : t('Show the bill, confirm payment, then finish.')}</p>}
    </div>
    <div className={`job-status-line ${paused ? 'paused' : ''}`} aria-label={t('Saved job status')}><span className="status-dot" /><strong>{paused ? t('Paused · problem recorded') : ({ assigned: t('Not started'), arrival_pending: t('Arrival checks pending'), in_progress: t('Cleaning in progress'), awaiting_payment: t('Waiting for demo payment'), payment_confirmed: t('Ready to finish'), completed: t('Job completed') })[job.status]}</strong></div>
    <Progress current={stage} onSelect={setScreen} />
    {viewed !== 'job' && guidance}
    {job.issue && <div className="feedback error" role="status"><AlertCircle size={20} /><div><strong>{t('Job paused')}</strong><p>{t(job.issue.description)}</p><p>{t('Your saved steps are safe. The demo presenter must resolve this problem before you continue.')}</p></div></div>}
    {simulation && (viewed === 'job' || viewed === 'arrival') && <section className="arrival-scenario" aria-label="Seated arrival scenario"><div><strong>{simulation.scenario === 'already_here' ? t('Case 1 · Already at home') : t('Case 2 · Travelling to home')}</strong><span>{hasLocation ? t('Simulated arrival accepted. Continue your checks.') : simulation.position === 'away' ? t('Position: away. I’ve reached should be rejected.') : t('Position: at home. I’ve reached should be accepted.')}</span></div>{viewed === 'arrival' && simulation.scenario === 'travel' && simulation.position === 'away' && assigned && <button type="button" className="small-button" disabled={Boolean(pending) || paused || simulationUnavailable} onClick={() => void perform('demo-position', () => post('/api/demo/position', { position: 'at_home' }, mutationOptions), t('Simulated position is now at home. Tap I’ve reached to save arrival.'))}>{pending === 'demo-position' ? <Spinner /> : t('Simulate reaching home')}</button>}{simulationUnavailable && <p>{t('Demo simulation is unavailable. Ask the presenter to enable a test run.')}</p>}</section>}

    {viewed === 'job' && <>
      <section className="service-summary" aria-label={t('Your assigned service')}>
        <div className="service-title"><BrushCleaning size={34} strokeWidth={1.6} /><div><h2>{t(job.title)}</h2><p>{t('One room')} · {job.durationMinutes} {t('minutes')}</p></div></div>
        <div className="service-earning"><span>{t('Expected earnings')}</span><strong>{money(job.earnings)}</strong></div>
      </section>
      {!simulation && <section className="address-block"><MapPin size={25} strokeWidth={1.8} /><div><h3>{t('Where you’re going')}</h3><p className="address">{job.address}</p><p className="muted">{job.landmark}</p></div></section>}
      <div className="primary-actions">
        {assigned ? <PrimaryButton onClick={() => void reached()} disabled={Boolean(pending) || paused || simulationUnavailable} busy={pending === 'location'} className={highlightIs('reached') ? 'agent-highlight' : ''}><LocateFixed size={19} />{t('I’ve reached')}</PrimaryButton> : <PrimaryButton onClick={() => setScreen(stage)}>{t('Resume this job')} <ArrowRight size={17} /></PrimaryButton>}
        {simulation?.scenario === 'travel' && simulation.position === 'away' && assigned && <button type="button" className="button secondary" disabled={Boolean(pending) || paused || simulationUnavailable} onClick={() => void perform('demo-position', () => post('/api/demo/position', { position: 'at_home' }, mutationOptions), t('Simulated position is now at home. Tap I’ve reached to save arrival.'))}>{pending === 'demo-position' ? <Spinner /> : t('Simulate reaching home')}</button>}
        {!simulation && <a className={`button secondary ${highlightIs('directions', 'open_maps') ? 'agent-highlight' : ''}`} href={mapsUrl} target="_blank" rel="noopener noreferrer" onClick={() => recordActivity({ action: 'directions', outcome: 'requested', screen: 'job' }, job.assignedAt)}><span>{t('Get directions')}</span><Navigation size={19} /></a>}
        <p className="action-hint">{simulation ? t('Stay seated. An accepted arrival requests a real guidance call.') : t('When you arrive, share your location to begin the checks.')}</p>
      </div>
      {guidance}
      {simulation && <details className="job-details"><summary>{t('Demo destination')} <ChevronDown size={18} /></summary><div><p>{job.address}</p><p>{job.landmark}</p><p>{t('This seated test does not use real navigation or GPS.')}</p></div></details>}
      <details className="job-details" open={scopeOpen} onToggle={event => setScopeOpen(event.currentTarget.open)}><summary>{t('What’s included')} <ChevronDown size={18} /></summary><div><p>{t('Sweeping and mopping the accessible floor in one room.')}</p><p>{t('Extra rooms, heavy furniture and deep scrubbing are outside this booking.')}</p></div></details>
      <details className="job-details preparation-details"><summary>{t('Before you begin')} <ChevronDown size={18} /></summary><div><ul><li>{t('Ask the customer for a broom, dustpan, mop and suitable cleaning product.')}</li><li>{t('Check that the room is accessible and the floor is safe.')}</li><li>{t('Keep the customer’s service code ready. Only the customer supplies it.')}</li></ul><p>{language === 'hi' ? 'सामान, घर में प्रवेश या सुरक्षा की दिक्कत हो तो नीचे समस्या बताएँ दबाएँ।' : <>If equipment, access or safety is a problem, use <strong>Report a problem</strong> below.</>}</p></div></details>
      <button className="quiet-action" type="button" onClick={() => void requestCall('assignment')} disabled={Boolean(pending) || activeCall || !state.capabilities.calling}><Phone size={17} />{t('Hear my job briefing')}</button>
    </>}

    {viewed === 'arrival' && <>
      <div className="checklist">
        <CheckRow icon={<LocateFixed size={25} />} title={simulation ? t('Simulated arrival') : t('Share location')} detail={arrivalDetail} complete={hasLocation} highlighted={highlightIs('share_location', 'reached')}>
          {!hasLocation && <button type="button" className="small-button" onClick={() => void reached()} disabled={Boolean(pending) || paused || simulationUnavailable}>{pending === 'location' ? <Spinner /> : simulation ? t('I’ve reached') : t('Share')}</button>}
        </CheckRow>
        <div className={`check-group ${highlightIs('take_before_photo', 'before_photo') ? 'agent-highlight' : ''}`}>
          <CheckRow icon={<Camera size={25} />} title={t('Before photo')} detail={hasPhoto(job, 'before') ? t('Photo saved for this job') : !hasLocation ? simulation ? t('Save simulated arrival to unlock this step') : t('Share your location to unlock this step') : t('Show the room before cleaning')} complete={hasPhoto(job, 'before')} />
          <PhotoCapture jobId={job.id} assignedAt={job.assignedAt} step="before" title={t('Before photo')} savedUrl={before?.photoUrl || null} disabled={Boolean(pending) || !state.capabilities.storage || started || paused || !hasLocation} onSaved={photoSaved} isCurrentAssignment={app.isCurrentAssignment} />
        </div>
        <div className={`check-group ${highlightIs('service_code', 'verify_code') ? 'agent-highlight' : ''}`}>
          <CheckRow icon={<KeyRound size={25} />} title={t('Customer’s code')} detail={job.codeVerified ? t('Code verified') : !hasLocation ? simulation ? t('Save simulated arrival to unlock this step') : t('Share your location to unlock this step') : t('Ask the customer for their code')} complete={job.codeVerified} />
          {!job.codeVerified && <form className="code-form" onSubmit={event => void verify(event)}><label className="visually-hidden" htmlFor="customer-code">{t('Customer’s service code')}</label><input id="customer-code" inputMode="numeric" autoComplete="one-time-code" placeholder={t('Enter code')} value={code} onChange={event => { setCode(event.target.value.replace(/\D/g, '').slice(0, 8)); setCodeError(null); }} maxLength={8} disabled={Boolean(pending) || paused || !hasLocation} /><button type="submit" className="small-button" disabled={code.length < 4 || Boolean(pending) || paused || !hasLocation}>{pending === 'code' ? <Spinner /> : t('Verify')}</button>{codeError && <p className="form-error" role="alert">{codeError}</p>}</form>}
        </div>
      </div>
      <div className="primary-actions"><PrimaryButton disabled={!arrivedReady || Boolean(pending) || Boolean(job.issue)} busy={pending === 'start'} onClick={() => { if (started) setScreen('cleaning'); else void perform('start', () => post(`/api/jobs/${job.id}/start`, {}, mutationOptions), t('You’re ready. Start with sweeping.')); }}>{started ? t('Continue cleaning') : t('Start cleaning')}<NextArrow /></PrimaryButton>{!arrivedReady && <p className="action-hint">{t('Complete all three checks to begin.')}</p>}</div>
    </>}

    {viewed === 'cleaning' && <>
      {!started && <div className="info-strip"><Info size={20} /><div>{t('Complete your arrival checks before starting.')}<button type="button" onClick={() => setScreen('arrival')}>{t('Go to arrival')} <ArrowRight size={15} /></button></div></div>}
      <div className="work-checklist">{(['sweeping', 'mopping'] as const).map((id, index) => {
        const step = job.steps.find(item => item.id === id);
        const saved = hasPhoto(job, id);
        const disabled = paused || job.status !== 'in_progress' || (id === 'mopping' && !hasPhoto(job, 'sweeping'));
        return <section className={`work-step ${saved ? 'saved' : ''} ${highlightIs(`take_${id}_photo`, `${id}_photo`, id === 'mopping' ? 'take_mop_photo' : 'take_sweep_photo') ? 'agent-highlight' : ''}`} key={id}>
          <div className="work-step-heading"><span className="step-number">{saved ? <Check size={18} /> : index + 1}</span><div><h2>{id === 'sweeping' ? t('Sweep the room') : t('Mop the floor')}</h2><p>{saved ? t('Photo saved · progress recorded') : id === 'sweeping' ? t('Gather loose dust and debris.') : t('Use the customer-approved materials.')}</p></div></div>
          <p className="step-instruction">{id === 'sweeping' ? t('Sweep the accessible floor, then take a clear photo. Leave heavy furniture where it is.') : t('Mop the accessible floor safely. Don’t mix cleaning products. Take a photo when you’re done.')}</p>
          <PhotoCapture jobId={job.id} assignedAt={job.assignedAt} step={id} title={id === 'sweeping' ? t('After sweeping') : t('After mopping')} savedUrl={step?.photoUrl || null} disabled={disabled || Boolean(pending) || !state.capabilities.storage} onSaved={photoSaved} isCurrentAssignment={app.isCurrentAssignment} />
          {id === 'mopping' && !hasPhoto(job, 'sweeping') && <p className="action-hint">{t('Save your sweeping photo first.')}</p>}
        </section>;
      })}</div>
      <div className="primary-actions"><PrimaryButton disabled={!workReady || job.status !== 'in_progress' || Boolean(pending) || paused} busy={pending === 'show-bill'} className={highlightIs('request_payment_help', 'show_bill', 'prepare_payment') ? 'agent-highlight' : ''} onClick={() => void showBill()}><QrCode size={19} />{t('Show bill')}</PrimaryButton><p className="action-hint" lang="hi">ग्राहक को बिल दिखाएँ। कॉल पर मदद के लिए नीचे फ़ोन वाला बटन दबाएँ।</p></div>
    </>}

    {viewed === 'payment' && <>
      {complete ? <section className="completion"><div className="completion-symbol"><CheckCircle2 size={46} strokeWidth={1.5} /></div><p>{language === 'hi' ? 'काम पूरा हुआ' : 'Job completed'} · {job.id}</p><strong>{money(job.earnings)}</strong><span>{t('Your earnings recorded')}</span><div className="pending-status"><Clock3 size={18} />{t('Payout pending')}</div><p className="muted">{t('No bank transfer is made in this demo.')}</p><button type="button" className="button secondary" onClick={() => setScreen('earnings')}>{t('View earnings')}<ArrowRight size={18} /></button></section> : <>
        {!invoiceReady && <div className="info-strip"><Info size={20} /><div>{t('Finish the cleaning checkpoints before collecting payment.')}<button type="button" onClick={() => setScreen(started ? 'cleaning' : 'arrival')}>{t('Return to your checklist')}<ArrowRight size={15} /></button></div></div>}
        {invoiceReady && <section className="payment-card"><div className="bill-row"><span>{t('Customer bill')}</span><strong>{money(job.bill)}</strong></div><div className="demo-qr"><QrCode size={104} strokeWidth={1.2} /><strong>{t('Demo QR')}</strong><span>{t('No real payment')}</span></div><div className={`payment-status ${paid ? 'confirmed' : ''}`}>{paid ? <CheckCircle2 size={22} /> : <Clock3 size={22} />}<div><strong>{paid ? t('Demo payment confirmed') : t('Waiting for payment')}</strong><p>{paid ? t('You can now finish your job.') : t('The presenter will confirm the demo payment.')}</p></div></div></section>}
        <div className="primary-actions"><PrimaryButton disabled={!paid || Boolean(pending) || Boolean(job.issue)} busy={pending === 'finish'} className={highlightIs('finish_job', 'finish') ? 'agent-highlight' : ''} onClick={() => void perform('finish', () => post(`/api/jobs/${job.id}/finish`, {}, mutationOptions), t('Job complete. Your earnings are recorded.'))}><Check size={21} />{t('Finish job')}</PrimaryButton><p className="action-hint">{t('Expected earnings')} · {money(job.earnings)}</p></div>
      </>}
    </>}
    <div className="job-reference"><ShieldCheck size={14} /><span>{job.id} · {language === 'hi' ? 'आपकी प्रगति खाते में दर्ज है' : 'Progress saved to your account'}</span></div>
  </div>;
}
