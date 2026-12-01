import type { ScreenName, StepId } from './types';

export const WORKER_ACTIONS = ['directions', 'location', 'arrival', 'photo_picker', 'photo_selection', 'photo_upload', 'code_verification', 'start_cleaning', 'payment_help', 'show_bill', 'finish_job', 'issue_report', 'navigation', 'visibility', 'scenario_setup', 'simulated_journey', 'call_request', 'recording_playback'] as const;
export const WORKER_OUTCOMES = ['requested', 'selected', 'cancelled', 'response_received', 'failed', 'visible', 'hidden', 'returned', 'started', 'paused', 'ended'] as const;
export const WORKER_ACTIVITY_ERRORS = ['permission_denied', 'timeout', 'position_unavailable', 'upload_failed', 'request_failed', 'invalid_code', 'media_error', 'unknown'] as const;
export interface WorkerActivityInput {
  id: string;
  action: typeof WORKER_ACTIONS[number];
  outcome: typeof WORKER_OUTCOMES[number];
  occurredAt: string;
  screen?: ScreenName;
  step?: StepId;
  errorCode?: typeof WORKER_ACTIVITY_ERRORS[number];
}
