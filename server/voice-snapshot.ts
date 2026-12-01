import type { CallPurpose, Job, ScreenState } from '../shared/types.js';
import type { WorkerActivityObservation } from './store.js';

/** Trusted server-only input to the voice decision builder; never model supplied. */
export interface VoiceSnapshot {
  call: { id: string; jobId: string; workerId: string; createdAt: string; status: string; purpose: CallPurpose };
  job: Job;
  screen: ScreenState;
  events: WorkerActivityObservation[];
  observedAt: string;
}
