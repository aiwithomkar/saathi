import { useSyncExternalStore } from 'react';
import type { WorkerActivityInput } from '../shared/activity';

type Activity = Omit<WorkerActivityInput, 'id' | 'occurredAt'>;
type Status = 'live' | 'syncing' | 'paused';
type Pending = { body: WorkerActivityInput; assignment: string; attempts: number; created: number };

/** Best-effort observations only. A dropped observation stays visibly unconfirmed. */
export function createActivityTracker(fetcher: typeof fetch = (...args) => fetch(...args)) {
  let assignment: string | null = null;
  let generation = 0;
  let queue: Pending[] = [];
  let running = false;
  let gap = false;
  let status: Status = 'live';
  let retry: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  const listeners = new Set<() => void>();
  const update = (next: Status) => { if (next !== status) { status = next; listeners.forEach(listener => listener()); } };
  const publish = () => update(gap || retry ? 'paused' : queue.length ? 'syncing' : 'live');
  const drain = async () => {
    if (running || retry || !queue.length) return;
    const currentGeneration = generation;
    const entry = queue[0];
    if (Date.now() - entry.created > 120_000) { queue.shift(); gap = true; publish(); void drain(); return; }
    running = true;
    controller = new AbortController();
    const thisController = controller;
    const timeout = setTimeout(() => thisController.abort(), 6000);
    let shouldRetry = false;
    try {
      const response = await fetcher('/api/activity', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Saathi-Assignment': entry.assignment },
        body: JSON.stringify(entry.body), signal: thisController.signal,
      });
      if (currentGeneration !== generation) return;
      if (response.ok) queue.shift();
      else if (response.status === 429 || response.status >= 500) shouldRetry = true;
      else { queue.shift(); gap = true; }
    } catch { if (currentGeneration === generation) shouldRetry = true; }
    finally {
      clearTimeout(timeout);
      if (currentGeneration === generation) {
        running = false;
        if (shouldRetry && ++entry.attempts < 3) {
          update('paused');
          retry = setTimeout(() => { retry = undefined; publish(); void drain(); }, entry.attempts * 1000);
        } else {
          if (shouldRetry) { queue.shift(); gap = true; }
          publish(); void drain();
        }
      }
    }
  };
  return {
    setAssignment(next: string | null) {
      if (assignment === next) return;
      generation++; assignment = next; queue = []; running = false; gap = false;
      if (retry) clearTimeout(retry); retry = undefined; controller?.abort(); publish();
    },
    record(input: Activity, currentAssignment: string) {
      if (!assignment || assignment !== currentAssignment) return;
      if (queue.length >= 64) { gap = true; publish(); return; }
      // Whitelist fields even when a JavaScript caller supplies extra data.
      const body: WorkerActivityInput = { id: crypto.randomUUID(), occurredAt: new Date().toISOString(), action: input.action, outcome: input.outcome,
        ...(input.screen ? { screen: input.screen } : {}), ...(input.step ? { step: input.step } : {}), ...(input.errorCode ? { errorCode: input.errorCode } : {}) };
      queue.push({ body, assignment: currentAssignment, attempts: 0, created: Date.now() }); publish(); void drain();
    },
    getStatus: () => status,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

const tracker = createActivityTracker();
export const recordActivity = tracker.record;
export const setActivityAssignment = tracker.setAssignment;
export const useActivityStatus = () => useSyncExternalStore(tracker.subscribe, tracker.getStatus, tracker.getStatus);
