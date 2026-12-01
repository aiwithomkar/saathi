import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, post } from './api';
import { stageForJob } from './types';
import type { AppState, Job, Purpose, ScreenName, Session } from './types';
import { recordActivity, setActivityAssignment, useActivityStatus } from './activity';
import type { WorkerActivityInput } from '../shared/activity';
import { useWorkerView } from './useWorkerView';
import { isActiveCallStatus } from '../shared/callStatus';

const operationActions: Record<string, WorkerActivityInput['action']> = { location: 'arrival', code: 'code_verification', start: 'start_cleaning', payment: 'payment_help', 'show-bill': 'show_bill', finish: 'finish_job', issue: 'issue_report', scenario: 'scenario_setup', 'demo-position': 'simulated_journey', call: 'call_request' };

export function useWorkerApp() {
  const actionStatus = useActivityStatus();
  const [session, setSession] = useState<Session | null>(null);
  const [state, setState] = useState<AppState | null>(null);
  const [screen, setScreen] = useState<ScreenName>('job');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const previousStatus = useRef<string | null>(null);
  const previousAssignment = useRef<string | null>(null);
  const screenRef = useRef<ScreenName>('job'); screenRef.current = screen;
  const stateRef = useRef<AppState | null>(null);
  const fetching = useRef<Promise<void> | null>(null);
  const refreshQueued = useRef(false);
  const callKeys = useRef<Partial<Record<Purpose, string>>>({});
  const role = useRef<Session['role']>(undefined);

  const acceptState = useCallback((next: AppState) => {
      const newAssignment = previousAssignment.current !== null && previousAssignment.current !== next.job.assignedAt;
      if (newAssignment) {
        callKeys.current = {};
        setHighlight(null); setPending(null);
        setNotice('A fresh job is ready. Your old progress has been cleared.');
      }
      previousAssignment.current = next.job.assignedAt;
      setActivityAssignment(role.current === 'worker' ? next.job.assignedAt : null);
      stateRef.current = next; setState(next);
      if (newAssignment || previousStatus.current === null || previousStatus.current !== next.job.status) {
        const currentStage = stageForJob(next.job);
        screenRef.current = currentStage; setScreen(currentStage);
      }
      previousStatus.current = next.job.status;
      setError(null);
  }, []);

  const isCurrentAssignment = useCallback((assignment: string) => previousAssignment.current === assignment, []);
  const acceptSavedJob = useCallback((job: Job): boolean => {
    const current = stateRef.current;
    if (!current || job.id !== current.job.id || job.assignedAt !== previousAssignment.current || !Array.isArray(job.steps)) return false;
    if (job.version >= current.job.version) acceptState({ ...current, job });
    return true;
  }, [acceptState]);

  const refresh = useCallback((afterCurrent = true): Promise<void> => {
    if (fetching.current) { if (afterCurrent) refreshQueued.current = true; return fetching.current; }
    const run = async () => {
      do {
        refreshQueued.current = false;
        const requestedAssignment = previousAssignment.current;
        try {
          const next = await api<AppState>('/api/state');
          // A request started before a local reset cannot revive the old run.
          if (requestedAssignment !== previousAssignment.current && next.job.assignedAt !== previousAssignment.current) continue;
          const current = stateRef.current;
          if (current && current.job.assignedAt === next.job.assignedAt && current.job.version > next.job.version) acceptState({ ...next, job: current.job, earnings: current.earnings });
          else acceptState(next);
        } catch (caught) {
          if (caught instanceof ApiError && caught.status === 401) setSession(previous => previous ? { ...previous, authenticated: false } : null);
          setError(caught instanceof Error ? caught.message : 'Something went wrong. Please try again.');
        }
      } while (refreshQueued.current);
    };
    const promise = run().finally(() => { if (fetching.current === promise) fetching.current = null; });
    fetching.current = promise;
    return promise;
  }, [acceptState]);

  const connect = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api<Session>('/api/session');
      setSession(next); role.current = next.role;
      if (next.authenticated) await refresh(); else setError(null);
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'We couldn’t connect. Please try again.'); }
    finally { setLoading(false); }
  }, [refresh]);
  useEffect(() => { void connect(); }, [connect]);
  useEffect(() => { if (!session?.authenticated) setActivityAssignment(null); }, [session?.authenticated]);

  useEffect(() => {
    if (!session?.authenticated) return;
    const onReturn = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', onReturn); window.addEventListener('online', onReturn); window.addEventListener('pageshow', onReturn);
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void refresh(false); }, 4500);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', onReturn); window.removeEventListener('online', onReturn); window.removeEventListener('pageshow', onReturn); };
  }, [session?.authenticated, refresh]);

  useEffect(() => {
    const assignment = state?.job.assignedAt;
    if (loading || !session?.authenticated || session.role !== 'worker' || !assignment) return;
    if (document.visibilityState === 'visible') recordActivity({ action: 'navigation', outcome: 'visible', screen }, assignment);
  }, [loading, screen, state?.job.assignedAt, session?.authenticated, session?.role]);

  useEffect(() => {
    const assignment = state?.job.assignedAt;
    if (!session?.authenticated || session.role !== 'worker' || !assignment) return;
    let wasHidden = document.visibilityState === 'hidden';
    const reportVisibility = () => {
      const hidden = document.visibilityState === 'hidden';
      recordActivity({ action: 'visibility', outcome: hidden ? 'hidden' : wasHidden ? 'returned' : 'visible', screen: screenRef.current }, assignment);
      wasHidden = hidden;
    };
    reportVisibility(); document.addEventListener('visibilitychange', reportVisibility);
    return () => document.removeEventListener('visibilitychange', reportVisibility);
  }, [state?.job.assignedAt, session?.authenticated, session?.role]);

  const viewStatus = useWorkerView({ enabled: !loading && Boolean(session?.authenticated && session.role === 'worker' && state), assignment: state?.job.assignedAt, screen, urgent: Boolean(state?.calls.some(call => isActiveCallStatus(call.status)) || pending === 'call' || pending === 'location' || pending === 'payment'), isCurrentAssignment: assignment => previousAssignment.current === assignment, onNavigate: (next, assignment) => { if (previousAssignment.current === assignment) setScreen(next); }, onHighlight: (next, assignment) => { if (previousAssignment.current === assignment) setHighlight(next); }, onAcknowledged: assignment => { if (previousAssignment.current === assignment) setNotice('Saathi opened this step for you.'); } });
  const activityStatus = actionStatus === 'paused' || viewStatus === 'paused' ? 'paused' : actionStatus === 'syncing' || viewStatus === 'syncing' ? 'syncing' : 'live';
  useEffect(() => { if (!highlight) return; const timeout = window.setTimeout(() => setHighlight(null), 16000); return () => window.clearTimeout(timeout); }, [highlight]);
  useEffect(() => { if (!notice) return; const timeout = window.setTimeout(() => setNotice(null), 9000); return () => window.clearTimeout(timeout); }, [notice]);

  const perform = useCallback(async (name: string, operation: () => Promise<unknown>, message?: string): Promise<boolean> => {
    const assignment = previousAssignment.current;
    const action = operationActions[name];
    const observe = (outcome: 'requested' | 'response_received' | 'failed') => {
      if (assignment && role.current === 'worker' && action) recordActivity({ action, outcome, screen: screenRef.current, ...(outcome === 'failed' ? { errorCode: 'request_failed' as const } : {}) }, assignment);
    };
    observe('requested');
    setPending(name); setError(null);
    try {
      const result = await operation();
      observe('response_received');
      const job = result && typeof result === 'object' && 'job' in result ? result.job as Job : null;
      const current = stateRef.current;
      if (job && current && job.id === current.job.id && assignment === previousAssignment.current && Array.isArray(job.steps) && (job.assignedAt === assignment ? job.version >= current.job.version : name === 'scenario' || name === 'reset')) acceptState({ ...current, job, ...(job.assignedAt !== assignment ? { earnings: [] } : {}) });
      await refresh(); if (assignment !== previousAssignment.current) return false; if (message) setNotice(message); return true; }
    catch (caught) { observe('failed'); if (assignment === previousAssignment.current) setError(caught instanceof Error ? caught.message : 'Something went wrong. Please try again.'); return false; }
    finally { if (assignment === previousAssignment.current) setPending(null); }
  }, [refresh, acceptState]);

  const requestCall = useCallback(async (purpose: Purpose) => {
    const key = callKeys.current[purpose] || crypto.randomUUID(); callKeys.current[purpose] = key;
    const assignment = previousAssignment.current || undefined;
    return perform('call', async () => {
      try { await post('/api/calls', { purpose, idempotencyKey: key }, { assignment }); if (callKeys.current[purpose] === key) delete callKeys.current[purpose]; }
      catch (caught) {
        if (caught instanceof ApiError && caught.details && typeof caught.details === 'object' && 'ambiguous' in caught.details && caught.details.ambiguous === false && callKeys.current[purpose] === key) delete callKeys.current[purpose];
        throw caught;
      }
    }, 'Your call has been requested. Answer, turn on speakerphone, then return to Saathi.');
  }, [perform]);
  const navigate = (next: ScreenName) => {
    if (previousAssignment.current && role.current === 'worker') recordActivity({ action: 'navigation', outcome: 'requested', screen: next }, previousAssignment.current);
    setScreen(next);
  };
  return { session, state, screen, setScreen: navigate, loading, error, setError, notice, setNotice, pending, highlight, refresh, connect, perform, requestCall, activityStatus, acceptSavedJob, isCurrentAssignment };
}
