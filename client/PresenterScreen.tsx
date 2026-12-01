import { AlertCircle, CheckCircle2, Phone, RotateCcw, ShieldCheck } from 'lucide-react';
import { post } from './api';
import { PrimaryButton } from './components';
import { money } from './types';
import { DemoScenarios } from './DemoScenarios';
import type { useWorkerApp } from './useWorkerApp';

export function PresenterScreen({ app }: { app: ReturnType<typeof useWorkerApp> }) {
  if (!app.state) return null;
  const { job, calls, presenter } = app.state;
  return <div className="presenter-screen"><div className="screen-intro"><p className="greeting"><ShieldCheck size={17} />Presenter controls</p><h1>Run the demo.</h1><p className="subtitle">These controls are separate from Asha’s worker account.</p></div><div className="presenter-facts"><div><span>Job</span><strong>{job.id}</strong></div><div><span>Current stage</span><strong>{job.status.replaceAll('_', ' ')}</strong></div><div><span>Customer bill</span><strong>{money(job.bill)}</strong></div><div><span>Worker earnings</span><strong>{money(job.earnings)}</strong></div><div><span>Calls recorded</span><strong>{calls.filter(call => call.recordingStatus === 'available').length} / {calls.length}</strong></div></div>
    <DemoScenarios key={`scenarios:${job.assignedAt}`} app={app} />
    {presenter?.serviceCode && <div className="presenter-code"><span>Customer service code</span><strong>{presenter.serviceCode}</strong><p>Supply this as the customer during the arrival test.</p></div>}
    {job.issue && <div className="presenter-issue"><p><strong>Reported issue:</strong> {job.issue.description}</p><button type="button" className="button secondary" disabled={Boolean(app.pending)} onClick={() => void app.perform('resolve-issue', () => post('/api/presenter/resolve-issue'), 'Issue resolved. The worker can resume the saved job.')}><CheckCircle2 size={19} />Simulate issue resolved</button></div>}
    <div className="presenter-actions"><PrimaryButton busy={app.pending === 'assign'} disabled={Boolean(app.pending) || !app.state.capabilities.calling} onClick={() => void app.perform('assign', () => post('/api/presenter/assign'), 'Assignment call requested.')}><Phone size={19} />Assign job & call Asha</PrimaryButton><button type="button" className="button secondary" disabled={Boolean(app.pending) || job.status !== 'awaiting_payment'} onClick={() => void app.perform('confirm-payment', () => post('/api/presenter/confirm-payment'), 'Demo payment confirmed. Asha can now finish.')}><CheckCircle2 size={20} />Confirm demo payment</button><p className="action-hint">Confirmation is enabled after the worker prepares the bill.</p></div>
    <div className="reset-area"><p><AlertCircle size={17} />Reset clears this demo job’s progress. Existing call history remains a record of real calls.</p><button type="button" className="text-button danger" disabled={Boolean(app.pending)} onClick={() => { if (window.confirm('Reset the demo job and its progress? Only continue when the worker is ready for a new run.')) void app.perform('reset', () => post('/api/presenter/reset', { confirm: true }), 'Demo job reset.'); }}><RotateCcw size={16} />Reset demo job</button></div></div>;
}
