import { createAdminClient, type InsForgeClient } from '@insforge/sdk';
import { createHash, randomUUID } from 'node:crypto';
import type { CallPurpose, CallRecord, Earning, Job, Role, ScreenCommand, ScreenName, ScreenState } from '../shared/types.js';
import type { Config } from './config.js';
import type { WorkerActivityInput } from '../shared/activity.js';
import type { WorkerViewReport } from '../shared/view.js';
import type { VoiceSnapshot } from './voice-snapshot.js';
import { AppError, createDemoJob, JOB_ID, WORKER } from './domain.js';

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export interface Session { role: Role; workerId: string; persistentWorker?: boolean; expiresAt?: string; renewed?: boolean }
export interface BootstrapRecord { role: Role; worker_id: string; expires_at: string | null; used_at: string | null; reusable?: boolean }
export interface PhotoRecord { id: string; job_id: string; step: string; object_key: string; provider_url: string; mime_type: string }
export interface SavedPhoto { id: string; step: string; key: string; url: string; mimeType: string }
export interface WorkerActivityObservation {
  id: string; source: 'device' | 'server'; action: string; outcome: string; recordedAt: string;
  occurredAt?: string; screen?: ScreenName; step?: string; errorCode?: string;
}
export interface CallRow {
  id: string; job_id: string; worker_id: string; purpose: CallPurpose; idempotency_key: string;
  context_hash: string; execution_id: string | null; status: string; created_at: string;
  duration_seconds: number | null; recording_status: CallRecord['recordingStatus'];
  transcript: string | null; summary: string | null; error: string | null;
}

function result<T>(response: { data: unknown; error: unknown }): T {
  if (response.error) {
    const error = response.error as { message?: string; code?: string };
    const message = error.message || '';
    if (message.includes('VERSION_CONFLICT')) throw new AppError('version_conflict', 'The job changed. Please retry.', 409);
    if (message.includes('IDEMPOTENCY_CONFLICT')) throw new AppError('idempotency_conflict', 'This request key was already used for another action.', 409);
    if (message.includes('ACTIVITY_STALE')) throw new AppError('activity_stale', 'This activity observation is out of date.', 422);
    if (message.includes('INVALID_ACTIVITY')) throw new AppError('invalid_activity', 'This activity observation is not accepted.', 400);
    if (message.includes('VIEW_REPORT_STALE')) throw new AppError('view_report_stale', 'This screen observation is out of date.', 422);
    if (message.includes('VIEW_AMBIGUOUS')) throw new AppError('view_ambiguous', 'More than one app page is visible. Keep only the worker page in front.', 409);
    if (message.includes('VIEW_UNAVAILABLE')) throw new AppError('view_unavailable', 'Open the worker app in Safari before requesting a screen change.', 409);
    if (message.includes('COMMAND_NOT_DISPLAYED')) throw new AppError('command_not_displayed', 'This screen is not currently displayed uncovered in the targeted page.', 409);
    if (message.includes('ASSIGNMENT_CHANGED')) throw new AppError('assignment_changed', 'A fresh demo job is ready. Refresh before trying this action again.', 409);
    if (message.includes('CALL_SCOPE_EXPIRED')) throw new AppError('call_scope_expired', 'This call could not be verified for the current worker assignment.', 403);
    if (message.includes('ACTIVE_CALL_PREVENTS_RESET')) throw new AppError('active_call', 'Finish or resolve the active call before resetting the demo.', 409);
    if (message.includes('INVALID_BOOTSTRAP')) throw new AppError('invalid_link', 'This sign-in link has expired or has already been used.', 401);
    if (message.includes('INVALID_WORKER_ACCESS')) throw new AppError('invalid_link', 'This worker access link is no longer available. Your saved work is safe.', 401);
    if (message.includes('COMMAND_EXPIRED_OR_INVALID')) throw new AppError('command_expired', 'The screen request expired or does not match this screen.', 409);
    if (message.includes('JOB_NOT_FOUND') || message.includes('CALL_NOT_FOUND')) throw new AppError('not_found', 'The requested record was not found.', 404);
    console.error('InsForge operation failed', { code: error.code || 'unknown' });
    throw new AppError('database_unavailable', 'Saved data is temporarily unavailable. Please retry.', 503);
  }
  return response.data as T;
}

export function publicCall(row: CallRow): CallRecord {
  return {
    id: row.id, purpose: row.purpose, status: row.status, executionId: row.execution_id,
    createdAt: row.created_at, durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
    recordingStatus: row.recording_status, recordingUrl: row.recording_status === 'available' ? `/api/calls/${row.id}/recording` : null,
    summary: row.summary, error: row.error,
  };
}

export class InsForgeStore {
  private readonly client: InsForgeClient;
  constructor(private readonly config: Config) {
    if (!config.insforgeUrl || !config.insforgeApiKey) throw new AppError('database_not_configured', 'InsForge project access is not configured.', 503);
    this.client = createAdminClient({ baseUrl: config.insforgeUrl, apiKey: config.insforgeApiKey });
  }

  async initialize(): Promise<void> {
    const existing = result<{ id: string } | null>(await this.client.database.from('saathi_jobs').select('id').eq('id', JOB_ID).maybeSingle());
    if (!existing) {
      const job = createDemoJob();
      result(await this.client.database.from('saathi_jobs').insert([{ id: job.id, worker_id: job.workerId, state: job, version: job.version }]));
    }
  }

  async getJob(id = JOB_ID): Promise<Job> {
    const row = result<{ state: Job } | null>(await this.client.database.from('saathi_jobs').select('state').eq('id', id).maybeSingle());
    if (!row) throw new AppError('job_not_found', 'This job was not found.', 404);
    return row.state;
  }

  async commitJob(previous: Job, next: Job, action: string, photo: SavedPhoto | null = null): Promise<Job> {
    return result<Job>(await this.client.database.rpc('saathi_commit_job', {
      p_job_id: previous.id, p_expected_version: previous.version, p_state: next, p_action: action, p_photo: photo,
    }));
  }

  async listCalls(jobId = JOB_ID): Promise<CallRecord[]> {
    const rows = result<CallRow[]>(await this.client.database.from('saathi_calls')
      .select('id,purpose,status,execution_id,created_at,duration_seconds,recording_status,summary,error')
      .eq('job_id', jobId).order('created_at', { ascending: false }).limit(50));
    return rows.map(publicCall);
  }

  async getCall(id: string): Promise<CallRow> {
    const row = result<CallRow | null>(await this.client.database.from('saathi_calls').select('*').eq('id', id).maybeSingle());
    if (!row) throw new AppError('call_not_found', 'This call was not found.', 404);
    return row;
  }

  async findCallByContext(token: string): Promise<CallRow | null> {
    return result<CallRow | null>(await this.client.database.from('saathi_calls').select('*').eq('context_hash', hashToken(token)).maybeSingle());
  }

  async findCallByExecution(executionId: string): Promise<CallRow | null> {
    return result<CallRow | null>(await this.client.database.from('saathi_calls').select('*').eq('execution_id', executionId).maybeSingle());
  }

  async readVoiceSnapshot(token: string, tool: 'get_job_context' | 'get_worker_screen' | 'get_worker_activity'): Promise<VoiceSnapshot> {
    return result<VoiceSnapshot>(await this.client.database.rpc('saathi_read_voice_snapshot', { p_context_hash: hashToken(token), p_tool: tool }));
  }

  async readVoiceSnapshotByExecution(executionId: string, tool: 'get_job_context' | 'get_worker_screen' | 'get_worker_activity'): Promise<VoiceSnapshot> {
    return result<VoiceSnapshot>(await this.client.database.rpc('saathi_read_voice_snapshot_by_execution', { p_execution_id: executionId, p_tool: tool }));
  }

  async reserveCall(purpose: CallPurpose, key: string, contextToken: string, job: Job): Promise<{ created: boolean; call: CallRow }> {
    return result(await this.client.database.rpc('saathi_reserve_call_for_assignment', {
      p_id: randomUUID(), p_job_id: job.id, p_worker_id: job.workerId, p_purpose: purpose, p_key: key, p_context_hash: hashToken(contextToken), p_assigned_at: job.assignedAt,
    }));
  }

  async updateCall(id: string, patch: Record<string, unknown>): Promise<CallRow> {
    return result<CallRow>(await this.client.database.rpc('saathi_update_call', { p_id: id, p_update: patch }));
  }

  async recordToolEvent(jobId: string, callId: string, tool: string, outcome: { ok: boolean; errorCode?: string }): Promise<void> {
    result(await this.client.database.from('saathi_events').insert([{
      job_id: jobId, type: 'voice_tool', details: { callId, tool, ...outcome },
    }]));
  }

  async recordWorkerActivity(job: Job, input: WorkerActivityInput): Promise<void> {
    result(await this.client.database.rpc('saathi_record_worker_activity', {
      p_job_id: job.id, p_worker_id: job.workerId, p_assigned_at: job.assignedAt, p_event: input,
    }));
  }

  async getWorkerActivity(job: Job): Promise<WorkerActivityObservation[]> {
    const [deviceResponse, serverResponse] = await Promise.all([
      this.client.database.from('saathi_worker_activity').select('id,action,outcome,screen,step,error_code,occurred_at,recorded_at')
        .eq('job_id', job.id).eq('worker_id', job.workerId).eq('assigned_at', job.assignedAt).order('recorded_at', { ascending: false }).limit(30),
      this.client.database.from('saathi_events').select('id,type,details,created_at')
        .eq('job_id', job.id).eq('details->>assignment', job.assignedAt).order('created_at', { ascending: false }).limit(30),
    ]);
    const device = result<Array<{ id: string; action: string; outcome: string; screen: ScreenName | null; step: string | null; error_code: string | null; occurred_at: string; recorded_at: string }>>(deviceResponse);
    const canonical = result<Array<{ id: number; type: string; details: { step?: string }; created_at: string }>>(serverResponse);
    const savedActions: Record<string, [string, string]> = {
      reset: ['scenario_setup', 'reset'], demo_position: ['simulated_journey', 'position_updated'], reached: ['arrival', 'saved'],
      verify_code: ['code_verification', 'verified'], photo: ['photo_upload', 'saved'], start: ['start_cleaning', 'started'],
      prepare_payment: ['payment', 'prepared'], confirm_payment: ['payment', 'confirmed'], worker_finish: ['finish_job', 'completed'],
      issue: ['issue_report', 'saved'], clear_issue: ['issue_report', 'resolved'],
    };
    return [
      ...device.map((row): WorkerActivityObservation => ({ id: row.id, source: 'device', action: row.action, outcome: row.outcome, occurredAt: row.occurred_at, recordedAt: row.recorded_at, ...(row.screen ? { screen: row.screen } : {}), ...(row.step ? { step: row.step } : {}), ...(row.error_code ? { errorCode: row.error_code } : {}) })),
      ...canonical.filter(row => savedActions[row.type]).map((row): WorkerActivityObservation => ({ id: `server:${row.id}`, source: 'server', action: savedActions[row.type][0], outcome: savedActions[row.type][1], recordedAt: row.created_at, ...(['before', 'sweeping', 'mopping'].includes(row.details.step || '') ? { step: row.details.step } : {}) })),
    ].sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt)).slice(0, 30);
  }

  async earnings(jobId = JOB_ID): Promise<Earning[]> {
    const rows = result<Array<{ id: string; job_id: string; amount: number; recorded_at: string; payout_status: 'pending' }>>(
      await this.client.database.from('saathi_earnings').select('id,job_id,amount,recorded_at,payout_status').eq('job_id', jobId).limit(10),
    );
    return rows.map((row) => ({ id: row.id, jobId: row.job_id, amount: Number(row.amount), recordedAt: row.recorded_at, payoutStatus: row.payout_status }));
  }

  async addBootstrap(token: string, role: Role): Promise<void> {
    result(await this.client.database.from('saathi_bootstrap_tokens').insert([{
      token_hash: hashToken(token), role, worker_id: WORKER.id, expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    }]));
  }

  async claimBootstrap(token: string, sessionToken: string): Promise<Session> {
    return result<Session>(await this.client.database.rpc('saathi_claim_access', { p_token_hash: hashToken(token), p_session_hash: hashToken(sessionToken) }));
  }

  async ensureWorkerAccess(token: string, workerId = WORKER.id): Promise<void> {
    result(await this.client.database.rpc('saathi_ensure_worker_access', { p_token_hash: hashToken(token), p_worker_id: workerId }));
  }

  async getBootstrap(token: string): Promise<BootstrapRecord | null> {
    return result<BootstrapRecord | null>(await this.client.database.rpc('saathi_read_signin_link', { p_token_hash: hashToken(token) }));
  }

  async getSession(token: string, renew = false): Promise<Session | null> {
    return result<Session | null>(await this.client.database.rpc('saathi_resolve_session', { p_session_hash: hashToken(token), p_renew: renew }));
  }

  async deleteSession(token: string): Promise<void> {
    result(await this.client.database.from('saathi_sessions').delete().eq('token_hash', hashToken(token)));
  }

  async getScreen(workerId = WORKER.id, jobId = JOB_ID): Promise<ScreenState> {
    const screen = result<ScreenState | null>(await this.client.database.rpc('saathi_read_screen', { p_worker_id: workerId, p_job_id: jobId }));
    return screen || { name: 'job', visible: false, seenAt: null, commandId: null, highlight: null, viewId: null, confidence: 'unreported', overlay: null };
  }

  async reportScreen(view: WorkerViewReport, job: Job): Promise<void> {
    result(await this.client.database.rpc('saathi_report_view_for_assignment', {
      p_job_id: job.id, p_worker_id: job.workerId, p_assigned_at: job.assignedAt, p_view: view,
    }));
  }

  async requestScreen(name: ScreenName, highlight: string | null, call: { callId: string; workerId: string; jobId: string }): Promise<ScreenCommand> {
    // Serialize against reset and validate the current call inside the transaction.
    return this.screenCommand(result(await this.client.database.rpc('saathi_request_screen', {
      p_id: randomUUID(), p_job_id: call.jobId, p_worker_id: call.workerId,
      p_call_id: call.callId, p_name: name, p_highlight: highlight,
    })));
  }

  private screenCommand(row: Record<string, unknown>): ScreenCommand {
    const expired = row.status === 'requested' && new Date(row.expires_at as string).getTime() <= Date.now();
    return {
      id: row.id as string, name: row.name as ScreenName, highlight: row.highlight as string | null,
      viewId: row.target_view_id as string | null,
      status: expired ? 'expired' : row.status as ScreenCommand['status'], createdAt: row.created_at as string,
      expiresAt: row.expires_at as string, displayedAt: row.displayed_at as string | null,
    };
  }

  async getScreenCommand(id: string, workerId = WORKER.id): Promise<ScreenCommand> {
    const row = result<Record<string, unknown> | null>(await this.client.database.from('saathi_screen_commands').select('*').eq('id', id).eq('worker_id', workerId).maybeSingle());
    if (!row) throw new AppError('command_not_found', 'This screen request was not found.', 404);
    return this.screenCommand(row);
  }

  async pendingScreenCommands(workerId: string, viewId: string): Promise<ScreenCommand[]> {
    const rows = result<Record<string, unknown>[]>(await this.client.database.from('saathi_screen_commands').select('*').eq('worker_id', workerId).eq('target_view_id', viewId).eq('status', 'requested').gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false }).limit(1));
    return rows.map((row) => this.screenCommand(row));
  }

  async acknowledgeScreen(id: string, name: ScreenName, job: Job, viewId: string, sequence: number): Promise<ScreenCommand> {
    return this.screenCommand(result(await this.client.database.rpc('saathi_ack_view_screen', { p_id: id, p_job_id: job.id, p_worker_id: job.workerId, p_assigned_at: job.assignedAt, p_view_id: viewId, p_sequence: sequence, p_name: name })));
  }

  async uploadPhoto(id: string, step: string, buffer: Buffer, mimeType: string, extension: string): Promise<SavedPhoto> {
    const key = `${WORKER.id}/${JOB_ID}/${step}/${id}.${extension}`;
    const file = new File([new Uint8Array(buffer)], `${id}.${extension}`, { type: mimeType });
    try {
      const { data, error } = await this.client.storage.from(this.config.photoBucket).upload(key, file);
      if (error || !data?.key || !data.url) throw new Error('Storage did not confirm the photo.');
      return { id, step, key: data.key, url: data.url, mimeType };
    } catch {
      // Never expose provider details or mislabel an object upload as a DB fault.
      console.error('Photo storage did not confirm an upload.');
      throw new AppError('photo_storage_unavailable', 'The photo could not be saved to storage. Your earlier progress is safe. Keep this photo and try saving again.', 503);
    }
  }

  async removePhotoObject(key: string): Promise<void> {
    result(await this.client.storage.from(this.config.photoBucket).remove(key));
  }

  async getPhoto(id: string): Promise<PhotoRecord> {
    const record = result<PhotoRecord | null>(await this.client.database.from('saathi_photos').select('*').eq('id', id).maybeSingle());
    if (!record) throw new AppError('photo_not_found', 'This photo was not found.', 404);
    return record;
  }

  async downloadPhoto(record: PhotoRecord): Promise<Buffer> {
    const blob = result<Blob>(await this.client.storage.from(this.config.photoBucket).download(record.object_key));
    return Buffer.from(await blob.arrayBuffer());
  }
}
