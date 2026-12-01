import { useWorkerLanguage } from './WorkerLanguage';
import { useRef, useState } from 'react';
import { ChevronDown, FileText, Headphones, Phone, RefreshCw } from 'lucide-react';
import { api, post } from './api';
import { recordActivity } from './activity';
import { EmptyState, Spinner } from './components';
import type { AppState, CallRecord, Purpose } from './types';

const labels: Record<Purpose, string> = { assignment: 'Job briefing', arrival: 'Arrival help', help: 'A little help', payment: 'Payment & finish' };
const duration = (seconds: number | null) => seconds === null ? '' : seconds < 60 ? `${seconds} sec` : `${Math.floor(seconds / 60)} min ${seconds % 60} sec`;
const date = (value: string) => new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
const friendlyStatus = (value: string) => ({ 'dispatch_unknown': 'Checking call status', 'submitting': 'Requesting call', 'queued': 'Call queued', 'initiated': 'Calling you', 'ringing': 'Your phone is ringing', 'in-progress': 'Call in progress', 'in_progress': 'Call in progress', 'call-disconnected': 'Call ended · processing', 'completed': 'Call completed', 'no-answer': 'Call missed', 'busy': 'Line was busy', 'failed': 'Call could not connect', 'balance-low': 'Calling unavailable' })[value] || value.replaceAll('-', ' ').replaceAll('_', ' ');

function CallItem({ call, assignedAt, earlierDemo, onRefresh, onError }: { assignedAt: string; call: CallRecord; earlierDemo: boolean; onRefresh: () => Promise<void>; onError: (message: string) => void }) {
  const { t } = useWorkerLanguage();
 
  const audio = useRef<HTMLAudioElement>(null);
  const [transcript, setTranscript] = useState<string | null>(null); const [transcriptOpen, setTranscriptOpen] = useState(false); const [loading, setLoading] = useState(false); const [refreshing, setRefreshing] = useState(false); const [audioFailed, setAudioFailed] = useState(false);
  const readTranscript = async () => {
    if (transcriptOpen) { setTranscriptOpen(false); return; }
    setTranscriptOpen(true);
    if (transcript !== null) return;
    setLoading(true);
    try {
      const result = await api<{ transcript: string | null }>(`/api/calls/${encodeURIComponent(call.id)}/transcript`);
      setTranscript(result.transcript || 'The transcript is not available yet. Check again after the call finishes processing.');
    } catch (error) { setTranscriptOpen(false); onError(error instanceof Error ? error.message : 'Could not load the transcript.'); } finally { setLoading(false); }
  };
  const refreshCall = async () => { setRefreshing(true); setAudioFailed(false); try { await post(`/api/calls/${encodeURIComponent(call.id)}/refresh`); await onRefresh(); setTranscript(null); audio.current?.load(); } catch (error) { onError(error instanceof Error ? error.message : 'Could not refresh the call.'); } finally { setRefreshing(false); } };
  return <article className={`call-item ${call.recordingStatus === 'available' ? 'recorded' : ''}`}>
    <div className="call-heading"><span className="call-icon"><Headphones size={24} /></span><div><h2>{labels[call.purpose] || t('Voice guidance')}</h2><p>{date(call.createdAt)}{duration(call.durationSeconds) && ` · ${duration(call.durationSeconds)}`}</p></div><button type="button" className="icon-button" onClick={() => void refreshCall()} disabled={refreshing} aria-label={`Refresh ${labels[call.purpose] || 'call'}`}>{refreshing ? <Spinner /> : <RefreshCw size={17} />}</button></div>
    {earlierDemo && <p className="earlier-call">{t('Earlier demo run')}</p>}
    <p className="call-state">{call.error && call.status === 'completed' ? t('Call interrupted') : t(friendlyStatus(call.status))}</p>
    {call.error && <p className="form-error" role="status">{call.error}</p>}
    {call.recordingStatus === 'available' ? <div className="recording-player"><audio ref={audio} controls preload="none" src={call.recordingUrl || `/api/calls/${encodeURIComponent(call.id)}/recording`} aria-label={`${labels[call.purpose]} recording`} onPlaying={() => recordActivity({ action: 'recording_playback', outcome: 'started', screen: 'calls' }, assignedAt)} onPause={() => recordActivity({ action: 'recording_playback', outcome: 'paused', screen: 'calls' }, assignedAt)} onEnded={() => recordActivity({ action: 'recording_playback', outcome: 'ended', screen: 'calls' }, assignedAt)} onError={() => { setAudioFailed(true); recordActivity({ action: 'recording_playback', outcome: 'failed', errorCode: 'media_error', screen: 'calls' }, assignedAt); }} />{audioFailed && <p className="form-error">The recording could not load. Refresh this call and tap play again.</p>}</div> : <div className="recording-status">{call.recordingStatus === 'processing' ? <><span className="processing-dot" />{t('Recording processing')}</> : t('No recording available')}</div>}
    <button type="button" className="transcript-toggle" onClick={() => void readTranscript()} aria-expanded={transcriptOpen}><FileText size={19} /><span>{t('Read transcript')}</span><ChevronDown size={18} className={transcriptOpen ? 'rotated' : ''} /></button>
    {transcriptOpen && <div className="transcript">{loading ? <Spinner /> : transcript}</div>}
  </article>;
}

export function CallsScreen({ state, refresh, onError }: { state: AppState; refresh: () => Promise<void>; onError: (message: string) => void }) {
  const { t } = useWorkerLanguage();
 
  return <div className="calls-screen"><div className="screen-intro"><h1>{t('Your conversations')}</h1><p className="subtitle">{t('Guidance you can listen to again.')}</p></div><p className="section-label">Job {state.job.id}</p>{state.calls.length ? <div className="calls-list">{state.calls.map(call => <CallItem key={call.id} call={call} assignedAt={state.job.assignedAt} earlierDemo={Date.parse(call.createdAt) < Date.parse(state.job.assignedAt)} onRefresh={refresh} onError={onError} />)}</div> : <EmptyState icon={<Headphones size={35} strokeWidth={1.5} />} title={t('Your first conversation starts here')}>{t('Tap Help—call me when you need a hand. Your calls and available recordings will appear here.')}</EmptyState>}<p className="privacy-note"><Phone size={16} />{t('Recordings are private to your account. They may take a little time to appear after a call.')}</p></div>;
}
