import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { z, ZodError } from 'zod';
import type { AppState, CallPurpose, Job, Role, ScreenName, StepId } from '../shared/types.js';
import { WORKER_ACTIONS, WORKER_OUTCOMES, WORKER_ACTIVITY_ERRORS } from '../shared/activity.js';
import { VIEW_OVERLAYS } from '../shared/view.js';
import { buildWorkerState } from './worker-decision.js';
import type { Config } from './config.js';
import { AppError, applyJobAction, arrivalMissing, evaluateArrival, hasSavedPhoto, JOB_ID, MAX_PHOTO_BYTES, validateImage, validateFreshLocation, WORKER, type JobAction } from './domain.js';
import { InsForgeStore, publicCall, type Session, type CallRow, type SavedPhoto } from './store.js';
import { BolnaClient, BOLNA_TERMINAL_STATUSES, ProviderError } from './bolna.js';
import { createWorkerMcp, isWorkerToolName, type WorkerScope, type WorkerToolName } from './mcp.js';
import { FileCallJournal, type CallJournal, type AcceptedCall } from './call-journal.js';
import { signInPage } from './sign-in.js';
import { createDecisionVoiceRouter } from './decision-voice-router.js';

declare global { namespace Express { interface Request { saathiSession?: Session } } }

const COOKIE = 'saathi_session';
const screenSchema = z.enum(['job', 'arrival', 'cleaning', 'payment', 'calls', 'earnings']);
const callSchema = z.object({ purpose: z.enum(['assignment', 'arrival', 'help', 'payment']), idempotencyKey: z.string().min(8).max(150) });
const idSchema = z.string().uuid();
const codeSchema = z.object({ code: z.string().regex(/^\d{4,8}$/) });
const issueSchema = z.strictObject({ type: z.enum(['customer_unavailable', 'missing_equipment', 'unsafe', 'technical', 'other']), description: z.string().trim().min(1).max(500) });
const bootstrapTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{32,200}$/);
const gpsSampleSchema = z.strictObject({ latitude: z.number(), longitude: z.number(), accuracy: z.number(), capturedAt: z.string() });
const demoScenarioSchema = z.discriminatedUnion('mode', [
  z.strictObject({ confirm: z.literal(true), mode: z.literal('simulation'), scenario: z.enum(['already_here', 'travel']) }),
  z.strictObject({ confirm: z.literal(true), mode: z.literal('gps'), destination: gpsSampleSchema }),
]);
const workerActivitySchema = z.strictObject({
  id: z.string().uuid(), action: z.enum(WORKER_ACTIONS), outcome: z.enum(WORKER_OUTCOMES), occurredAt: z.iso.datetime({ offset: true }),
  screen: screenSchema.optional(), step: z.enum(['before', 'sweeping', 'mopping']).optional(), errorCode: z.enum(WORKER_ACTIVITY_ERRORS).optional(),
});
const viewReportSchema = z.strictObject({ name: screenSchema, visible: z.boolean(), viewId: z.string().uuid(), sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), renderedAt: z.iso.datetime({ offset: true }), overlay: z.enum(VIEW_OVERLAYS).nullable() });
const snapshotRead = (name: string): name is 'get_job_context' | 'get_worker_screen' | 'get_worker_activity' => ['get_job_context', 'get_worker_screen', 'get_worker_activity'].includes(name);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PHOTO_BYTES, files: 1, fields: 2 } });

const guidance: Record<string, string> = {
  scope: 'The booking covers sweeping and mopping one accessible room. Ask the job-context tool for duration, address, bill and earnings. Extra rooms, moving heavy furniture and deep scrubbing are not included.',
  arrival: 'Ask the worker to tap Reached, share location and save a before photo. The customer supplies the service code. Verify it with the backend; never reveal or guess the expected code. Start only after the app says checks are complete.',
  sweeping: 'Use the provided broom and dustpan to collect loose dust from accessible floor areas. Do not move heavy objects. Report unsafe conditions. Save the sweeping photo before progressing to mopping.',
  mopping: 'Use the customer-approved product according to its label and a mop suitable for the floor. Do not mix cleaning products or leave excess water. Ask if the surface or product is unclear. Save a clear after-mopping photo.',
  photos: 'The worker taps the camera button. A selected photo is not saved until upload succeeds. Retry a failed upload without restarting completed steps. Photos support progress review; they do not prove hygiene.',
  payment: 'Show the demo bill and QR after the work checkpoints pass. No real payment should be made. Only the protected presenter confirms simulated payment. Then the worker taps Finish job. Recorded earnings do not mean a bank transfer.',
  help: 'Inspect the current job and screen. Request an allowed app screen and confirm its displayed acknowledgment. If Safari is hidden, ask the worker to return manually. Camera, permission prompts and Maps need the worker’s tap. Record unresolved problems rather than inventing a dispatcher response.',
};

function secureEqual(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function arrivalGuidance(job: Job): string {
  if (job.arrivalTest?.mode === 'simulation') {
    const position = job.arrivalTest.position === 'away'
      ? 'The simulated worker is still away. Ask them to tap Simulate reaching home, then explicitly tap I’ve reached.'
      : 'The simulated worker is at the home. Ask them to explicitly tap I’ve reached if arrival has not been saved.';
    return `This is a seated simulation, not a real GPS check. ${position} Do not ask the worker to physically travel or open Maps. After simulated arrival is saved, ask for a before photo and the customer-provided service code. Verify the code with the backend; never reveal or guess it. Start only after the app says checks are complete.`;
  }
  return 'This is a real GPS proximity test with a 150 metre demo radius around the saved destination. Ask the worker to tap I’ve reached and allow a fresh precise location reading. An outside, stale, inaccurate or uncertain reading does not confirm arrival. Maps and permissions require a worker tap. Once the backend accepts arrival, save a before photo and verify the customer-provided code; never reveal or guess the code. Start only after the app says checks are complete. GPS proximity is approximate and does not prove identity.';
}

export function createApp(store: InsForgeStore, config: Config, journal: CallJournal = new FileCallJournal()) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=()');
    next();
  });
  app.use(express.json({ limit: '128kb' }));
  app.use(cookieParser());
  app.get('/health', (_req, res) => res.json({ ok: true, service: 'saathi', database: true }));
  app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  // Provider-to-provider endpoint authenticates its own bearer token before the
  // browser's cookie/CSRF middleware; it cannot read the store directly.
  app.use('/api/voice/v1', createDecisionVoiceRouter({
    enabled: process.env.SAATHI_DECISIONS_ENABLED === 'true',
    apiKey: process.env.OPENAI_API_KEY || '', bearerKey: process.env.SAATHI_VOICE_LLM_KEY || '',
  }));

  const capabilities = () => ({
    database: true, storage: true,
    calling: Boolean(config.bolnaApiKey && config.bolnaAgentId && config.testPhoneNumber && config.bolnaToolSecret),
    recording: Boolean(config.bolnaApiKey && config.bolnaAgentId),
    demoScenarios: config.demoControls === true,
  });
  const bolna = () => new BolnaClient({ apiKey: config.bolnaApiKey, agentId: config.bolnaAgentId, testPhoneNumber: config.testPhoneNumber, fromPhoneNumber: config.fromPhoneNumber });
  const rate = new Map<string, number[]>();
  const lastProviderRefresh = new Map<string, number>();
  const providerRefreshes = new Map<string, Promise<void>>();
  const callRefreshes = new Map<string, Promise<ReturnType<typeof publicCall>>>();
  const acceptedInMemory = new Map<string, AcceptedCall>();
  const pendingAcceptance = (id: string) => acceptedInMemory.get(id) || journal.get(id);
  async function clearAcceptance(id: string) {
    acceptedInMemory.delete(id);
    try { await journal.remove(id); } catch { console.error('Call recovery log cleanup pending', { callId: id }); }
  }
  function throttle(key: string, max: number, windowMs = 60_000) {
    const now = Date.now();
    const hits = (rate.get(key) || []).filter((time) => time > now - windowMs);
    if (hits.length >= max) throw new AppError('try_later', 'Too many attempts. Please wait a minute before retrying.', 429);
    hits.push(now); rate.set(key, hits);
  }

  const auth: RequestHandler = async (req, _res, next) => {
    const token = req.cookies[COOKIE];
    if (typeof token !== 'string' || token.length > 200) throw new AppError('unauthenticated', 'Open your personal demo sign-in link to continue.', 401);
    const session = await store.getSession(token);
    if (!session) throw new AppError('unauthenticated', 'Open your saved worker link to sign in again.', 401);
    req.saathiSession = session;
    next();
  };
  const role = (expected: Role): RequestHandler => (req, _res, next) => {
    if (req.saathiSession?.role !== expected) throw new AppError('forbidden', 'This action is not available for your role.', 403);
    next();
  };
  const ownedJob = async (req: Request): Promise<Job> => {
    const id = req.params.id || JOB_ID;
    if (typeof id !== 'string' || id !== JOB_ID) throw new AppError('job_not_found', 'This job was not found.', 404);
    const job = await store.getJob(id);
    if (job.workerId !== req.saathiSession?.workerId) throw new AppError('forbidden', 'This job is not assigned to you.', 403);
    const assignment = req.get('X-Saathi-Assignment');
    if (req.method !== 'GET' && assignment && assignment !== job.assignedAt) throw new AppError('assignment_changed', 'A fresh demo job is ready. Refresh before trying this action again.', 409);
    return job;
  };
  const demoJob = async (req: Request): Promise<Job> => {
    if (!config.demoControls) throw new AppError('demo_disabled', 'Demo scenario controls are disabled.', 403);
    const job = await ownedJob(req);
    if (req.get('X-Saathi-Assignment') !== job.assignedAt) throw new AppError('assignment_changed', 'Refresh the app before starting or moving this demo.', 409);
    return job;
  };
  const ownedCall = async (req: Request): Promise<CallRow> => {
    const id = idSchema.parse(req.params.id);
    const call = await store.getCall(id);
    if (call.worker_id !== req.saathiSession?.workerId) throw new AppError('forbidden', 'This call is not available to you.', 403);
    return call;
  };
  async function mutate(expected: Pick<Job, 'id' | 'assignedAt'>, action: JobAction, photo: SavedPhoto | null = null): Promise<Job> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await store.getJob(expected.id);
      // A reset is a new assignment, not a retryable version of the old work.
      if (current.assignedAt !== expected.assignedAt) throw new AppError('assignment_changed', 'A fresh demo job is ready. Refresh before trying this action again.', 409);
      const next = applyJobAction(current, action);
      if (JSON.stringify(current) === JSON.stringify(next)) return current;
      try { return await store.commitJob(current, next, action.type, photo); }
      catch (error) { if (!(error instanceof AppError && error.code === 'version_conflict' && attempt < 2)) throw error; }
    }
    throw new AppError('version_conflict', 'Please retry the action.', 409);
  }
  async function verifyCode(job: Job, code: string) {
    throttle(`code:${job.id}`, 8);
    if (!secureEqual(code, config.serviceCode)) throw new AppError('incorrect_code', 'That code was not accepted. Please ask the customer and try again.', 422);
    return mutate(job, { type: 'verify_code' });
  }
  async function createCall(purpose: CallPurpose, key: string, job: Job) {
    if (!capabilities().calling) throw new AppError('calling_unavailable', 'The voice assistant is still being connected. Your job progress is saved.', 503);
    const provider = bolna();
    // Refresh an earlier call before reserving the next stage's callback. A stale
    // queued row must not block arrival after the assignment call has ended.
    const earlier = (await store.listCalls(job.id)).find((call) => !BOLNA_TERMINAL_STATUSES.has(call.status));
    if (earlier) await refreshCall(await store.getCall(earlier.id));
    const contextToken = randomBytes(32).toString('base64url');
    const reservation = await store.reserveCall(purpose, key, contextToken, job);
    if (!reservation.created) {
      if (reservation.call.idempotency_key !== key) throw new AppError('call_already_active', 'A call is already active or awaiting confirmation. Finish that call before requesting another.', 409);
      return publicCall(reservation.call);
    }
    let sent: Awaited<ReturnType<BolnaClient['createCall']>>;
    try {
      sent = await provider.createCall({ purpose, contextToken, requestId: reservation.call.id, jobContext: job as unknown as Record<string, unknown> });
    } catch (error) {
      const ambiguous = !(error instanceof ProviderError) || error.ambiguous;
      const safeMessage = error instanceof ProviderError ? error.message : 'The call could not be submitted.';
      await store.updateCall(reservation.call.id, { status: ambiguous ? 'dispatch_unknown' : 'failed', error: safeMessage, recording_status: ambiguous ? 'processing' : 'unavailable' }).catch(() => {});
      throw error;
    }
    // Provider acceptance is final. A later storage error must never turn it
    // into a failed call or release the durable no-duplicate reservation.
    const accepted: AcceptedCall = { callId: reservation.call.id, executionId: sent.executionId, agentId: config.bolnaAgentId, jobId: job.id, workerId: job.workerId, acceptedAt: new Date().toISOString() };
    acceptedInMemory.set(accepted.callId, accepted);
    try { await journal.save(accepted); } catch { console.error('Call recovery log write failed', { callId: accepted.callId }); }
    try {
      const saved = await store.updateCall(accepted.callId, { execution_id: accepted.executionId, status: sent.status || 'queued' });
      await clearAcceptance(accepted.callId);
      return publicCall(saved);
    } catch {
      await store.updateCall(accepted.callId, { execution_id: accepted.executionId, status: 'dispatch_unknown', error: 'Call accepted; execution save is being reconciled.' }).catch(() => {});
      throw new AppError('call_save_pending', 'The call was accepted and may ring now. Its status is being recovered; do not request another call.', 503, { ambiguous: true });
    }
  }
  function refreshCall(call: CallRow): Promise<ReturnType<typeof publicCall>> {
    const existing = callRefreshes.get(call.id);
    if (existing) return existing;
    const pending = refreshCallOnce(call).finally(() => { callRefreshes.delete(call.id); });
    callRefreshes.set(call.id, pending);
    return pending;
  }
  async function refreshCallOnce(call: CallRow) {
    const accepted = pendingAcceptance(call.id) || (!call.execution_id && !BOLNA_TERMINAL_STATUSES.has(call.status) && journal.recover ? await journal.recover(call.id) : null);
    if (accepted && (accepted.agentId !== config.bolnaAgentId || accepted.jobId !== call.job_id || accepted.workerId !== call.worker_id)) throw new AppError('call_mismatch', 'The recovery record does not match this worker call.', 409);
    const executionId = call.execution_id || accepted?.executionId;
    if (!executionId) return publicCall(call);
    const execution = await bolna().getExecution(executionId);
    if (execution.agentId !== config.bolnaAgentId || (execution.requestId && execution.requestId !== call.id) || (execution.recipientPhone && execution.recipientPhone !== config.testPhoneNumber)) {
      throw new AppError('call_mismatch', 'This execution does not match the saved worker call.', 409);
    }
    const saved = await store.updateCall(call.id, {
      execution_id: executionId,
      status: execution.status, duration_seconds: execution.duration, transcript: execution.transcript,
      summary: execution.summary,
      recording_status: execution.status === 'completed' && execution.recordingAvailable ? 'available' : BOLNA_TERMINAL_STATUSES.has(execution.status) && execution.status !== 'completed' ? 'unavailable' : 'processing',
      error: ['agent_llm_error', 'agent_error'].includes(execution.terminationReason || '') ? 'The voice assistant stopped unexpectedly. Your saved progress is safe. Return to the app and request help when ready.' : null,
    });
    await clearAcceptance(call.id);
    return publicCall(saved);
  }
  async function currentCalls(jobId: string) {
    const calls = await store.listCalls(jobId);
    const now = Date.now();
    const due = calls.filter((call) => (call.executionId || pendingAcceptance(call.id) || !BOLNA_TERMINAL_STATUSES.has(call.status)) &&
      (!BOLNA_TERMINAL_STATUSES.has(call.status) || call.recordingStatus === 'processing') &&
      now - Date.parse(call.createdAt) < 2 * 60 * 60 * 1000 &&
      now - (lastProviderRefresh.get(call.id) || 0) > 15_000).slice(0, 3);
    for (const call of due) lastProviderRefresh.set(call.id, now);
    for (const call of due) {
      if (providerRefreshes.has(call.id)) continue;
      const pending = (async () => { try { await refreshCall(await store.getCall(call.id)); } catch { /* Persisted state remains truthful until reconciliation succeeds. */ } finally { providerRefreshes.delete(call.id); } })();
      providerRefreshes.set(call.id, pending);
    }
    return calls;
  }

  function checkOrigin(req: Request) {
    const origin = req.get('origin');
    const host = req.get('host');
    const allowed = new Set([config.publicUrl, `http://${host}`, `https://${host}`]);
    if (config.nodeEnv !== 'production') { allowed.add('http://127.0.0.1:5173'); allowed.add('http://localhost:5173'); }
    if (origin && !allowed.has(origin)) throw new AppError('origin_rejected', 'This request must come from the worker app.', 403);
  }
  async function bootstrapContext(req: Request, token: string) {
    const sessionToken = req.cookies[COOKIE];
    const [link, session] = await Promise.all([store.getBootstrap(token), typeof sessionToken === 'string' ? store.getSession(sessionToken) : null]);
    return { link, session, sameSession: Boolean(link && session && link.role === session.role && link.worker_id === session.workerId) };
  }
  const activeLink = (link: Awaited<ReturnType<InsForgeStore['getBootstrap']>>) => Boolean(link && (link.reusable || (!link.used_at && link.expires_at && Date.parse(link.expires_at) > Date.now())));
  function setSessionCookie(req: Request, res: Response, token: string, session: Session) {
    const persistent = session.role === 'worker' && session.persistentWorker;
    const maxAge = persistent && session.expiresAt ? Math.max(0, Date.parse(session.expiresAt) - Date.now()) : 24 * 60 * 60 * 1000;
    res.cookie(COOKIE, token, { httpOnly: true, secure: req.secure || config.publicUrl.startsWith('https://'), sameSite: 'lax', maxAge, path: '/' });
  }
  // GET only displays a form: browser previews/prefetch cannot consume access.
  // Native form navigation under no-referrer emits Origin: null. strict-origin
  // keeps the sign-in token out of Referer while preserving same-origin POST.
  app.use('/api/auth/bootstrap', (_req, res, next) => { res.setHeader('Referrer-Policy', 'strict-origin'); next(); });
  app.get('/api/auth/bootstrap', async (req, res) => {
    const parsed = bootstrapTokenSchema.safeParse(req.query.token);
    if (!parsed.success) { res.status(400).type('html').send(signInPage({ error: 'This private sign-in link is incomplete. Please use the full link shared with you.' })); return; }
    const { link, session, sameSession } = await bootstrapContext(req, parsed.data);
    if (sameSession) { res.redirect(session!.role === 'presenter' ? '/presenter' : '/'); return; }
    if (!activeLink(link)) {
      res.status(401).type('html').send(signInPage({ error: 'This sign-in link has expired or has already been used. Your saved work is safe.' })); return;
    }
    res.type('html').send(signInPage({ token: parsed.data, presenter: link!.role === 'presenter', reusable: link!.reusable }));
  });
  app.post('/api/auth/bootstrap', express.urlencoded({ extended: false, limit: '2kb' }), async (req, res) => {
    try { checkOrigin(req); }
    catch (error) {
      if (error instanceof AppError && error.code === 'origin_rejected' && req.get('accept')?.includes('text/html')) {
        res.status(403).type('html').send(signInPage({ error: 'Please reopen the private sign-in link from your chat, then tap Open my work app. Your saved work is safe.' })); return;
      }
      throw error;
    }
    throttle(`bootstrap:${req.ip}`, 20);
    const token = bootstrapTokenSchema.parse(req.body.token);
    const { link, session: existingSession, sameSession } = await bootstrapContext(req, token);
    if (sameSession) { res.redirect(existingSession!.role === 'presenter' ? '/presenter' : '/'); return; }
    if (!activeLink(link)) {
      res.status(401).type('html').send(signInPage({ error: 'This sign-in link has expired or has already been used. Your saved work is safe.' })); return;
    }
    const sessionToken = randomBytes(32).toString('base64url');
    const session = await store.claimBootstrap(token, sessionToken);
    setSessionCookie(req, res, sessionToken, session);
    res.redirect(session.role === 'presenter' ? '/presenter' : '/');
  });
  app.get('/api/session', async (req, res) => {
    const token = req.cookies[COOKIE];
    const session = typeof token === 'string' && token.length <= 200 ? await store.getSession(token, true) : null;
    if (session?.role === 'worker' && session.persistentWorker && session.renewed) setSessionCookie(req, res, token, session);
    res.json({ authenticated: Boolean(session), ...(session ? { role: session.role, worker: WORKER } : {}), capabilities: capabilities() });
  });

  // A secret header plus a scoped per-call token protects the live voice bridge.
  const mcp = createWorkerMcp({ invoke: async (name: WorkerToolName, args: Record<string, unknown>, scope: WorkerScope) => {
    if (snapshotRead(name) && scope.snapshot) {
      const state = buildWorkerState(scope.snapshot);
      return name === 'get_worker_screen' ? state.screen : name === 'get_worker_activity' ? { ...state, events: state.recentActions, visibilityLimits: state.instruction } : state;
    }
    const job = await store.getJob(scope.jobId);
    if (job.workerId !== scope.workerId) throw new AppError('forbidden', 'This call cannot access that worker.', 403);
    const scopedCall = await store.getCall(scope.callId);
    if (Date.parse(scopedCall.created_at) < Date.parse(job.assignedAt)) throw new AppError('call_scope_expired', 'This call could not be verified for the current worker assignment.', 403);
    switch (name) {
      case 'get_job_context': return { job, missingArrivalChecks: arrivalMissing(job), arrivalGuidance: arrivalGuidance(job), evidenceIsNotHygieneProof: true };
      case 'get_worker_screen': {
        const screen = await store.getScreen(scope.workerId);
        const fresh = Boolean(screen.seenAt && Date.now() - Date.parse(screen.seenAt) < 20_000);
        return { ...screen, fresh, displayed: screen.visible && fresh };
      }
      case 'get_worker_activity': {
        const [events, screen] = await Promise.all([store.getWorkerActivity(job), store.getScreen(scope.workerId)]);
        // Events may include a commit made after the initial job read. Read the
        // summary last so a saved event cannot accompany an older pending state.
        const [latest, latestCall] = await Promise.all([store.getJob(scope.jobId), store.getCall(scope.callId)]);
        if (latest.assignedAt !== job.assignedAt || latest.workerId !== scope.workerId || latestCall.worker_id !== scope.workerId || latestCall.job_id !== scope.jobId || Date.parse(latestCall.created_at) < Date.parse(latest.assignedAt) || BOLNA_TERMINAL_STATUSES.has(latestCall.status)) {
          throw new AppError('call_scope_expired', 'This call could not be verified for the current worker assignment.', 403);
        }
        const fresh = Boolean(screen.seenAt && Date.now() - Date.parse(screen.seenAt) < 20_000);
        return {
          job: { status: latest.status, arrivalMode: latest.arrivalTest?.mode || 'gps', ...(latest.arrivalTest?.mode === 'simulation' ? { scenario: latest.arrivalTest.scenario, position: latest.arrivalTest.position } : {}), arrivalEvidence: latest.location?.status || null, codeVerified: latest.codeVerified, checkpoints: latest.steps.map(step => ({ step: step.id, saved: hasSavedPhoto(latest, step.id) })), paymentConfirmed: Boolean(latest.paymentConfirmedAt), completed: latest.status === 'completed', hasIssue: Boolean(latest.issue), missingArrivalChecks: arrivalMissing(latest) },
          screen: { ...screen, fresh, displayed: screen.visible && fresh }, events,
          observedAt: new Date().toISOString(),
          latestEventAgeSeconds: events[0] ? Math.max(0, Math.floor((Date.now() - Date.parse(events[0].recordedAt)) / 1000)) : null,
          visibilityLimits: 'Device events report app interactions only; only server events and saved job state confirm success. recordedAt is server receipt time; device occurredAt is the browser-reported action time and delivery may be delayed. No event is not proof of inactivity. External Maps, camera and OS permission screens cannot be directly observed. If the screen is stale or hidden, ask the worker to return to Safari.',
        };
      }
      case 'show_worker_screen': {
        const command = await store.requestScreen(args.screen as ScreenName, (args.highlight as string) || null, scope);
        return { ...command, commandId: command.id, displayed: false, message: 'Screen change requested. Check its display acknowledgment before announcing success.' };
      }
      case 'get_screen_command_status': {
        const [command, screen] = await Promise.all([store.getScreenCommand(args.commandId as string, scope.workerId), store.getScreen(scope.workerId)]);
        const fresh = Boolean(screen.seenAt && Date.now() - Date.parse(screen.seenAt) < 20_000);
        const renderingAcknowledged = command.status === 'displayed';
        return { ...command, commandId: command.id, renderingAcknowledged, displayed: renderingAcknowledged && fresh && screen.visible && screen.confidence === 'current' && screen.overlay === null && screen.viewId === command.viewId && screen.name === command.name && screen.commandId === command.id, screen: { ...screen, fresh } };
      }
      case 'verify_service_code': return { verified: true, job: await verifyCode(job, args.code as string) };
      case 'review_step_evidence': return { step: job.steps.find((entry) => entry.id === args.step), saved: hasSavedPhoto(job, args.step as StepId), reviewMethod: 'file_validation', hygieneVerified: false };
      case 'get_service_guidance': return { topic: args.topic, guidance: args.topic === 'arrival' ? arrivalGuidance(job) : args.topic === 'help' ? `${guidance.help} ${arrivalGuidance(job)}` : guidance[args.topic as string], policyVersion: '2026-11-21' };
      case 'report_issue': return { job: await mutate(job, { type: 'issue', issueType: args.type as string, description: args.description as string }) };
      case 'prepare_payment': return { job: await mutate(job, { type: 'prepare_payment' }), simulated: true };
      case 'get_payment_status': return { status: job.status, invoiceId: job.invoiceId, customerPaymentConfirmed: Boolean(job.paymentConfirmedAt), earningsRecorded: job.status === 'completed', payoutStatus: 'pending', simulated: true };
      case 'complete_job':
        if (job.status !== 'completed') throw new AppError('worker_confirmation_required', 'Ask Asha to tap Finish job after payment confirmation. The voice agent cannot finish on her behalf.', 409);
        return { completed: true, earnings: job.earnings, payoutStatus: 'pending' };
    }
  } });
  app.post('/api/voice/tool/:name', async (req, res) => {
    const secret = req.get('X-Bolna-Tool-Secret') || '';
    if (!config.bolnaToolSecret || !secureEqual(secret, config.bolnaToolSecret)) throw new AppError('forbidden', 'Invalid voice tool credentials.', 403);
    const name = String(req.params.name);
    if (!isWorkerToolName(name)) throw new AppError('unknown_tool', 'Unknown voice action.', 404);
    const hasExecution = req.body.executionId !== undefined;
    const hasToken = req.body.contextToken !== undefined;
    if (hasExecution === hasToken) throw new AppError('invalid_call_context', 'Provide exactly one call verification identifier.', 400);
    const executionId = hasExecution ? idSchema.parse(req.body.executionId) : undefined;
    const token = hasToken ? z.string().min(32).max(200).parse(req.body.contextToken) : undefined;
    if (snapshotRead(name)) {
      if (executionId) z.strictObject({ executionId: idSchema }).parse(req.body);
      else z.strictObject({ contextToken: z.string().min(32).max(200) }).parse(req.body);
      const started = performance.now();
      const snapshot = executionId ? await store.readVoiceSnapshotByExecution(executionId, name) : await store.readVoiceSnapshot(token!, name);
      const snapshotMs = Math.round(performance.now() - started);
      const response = await mcp.invoke(name, {}, { callId: snapshot.call.id, workerId: snapshot.call.workerId, jobId: snapshot.call.jobId, snapshot });
      console.info('Voice read timing', { tool: name, snapshotMs, totalMs: Math.round(performance.now() - started) });
      res.json(response); return;
    }
    const call = executionId ? await store.findCallByExecution(executionId) : await store.findCallByContext(token!);
    if (!call || Date.now() - Date.parse(call.created_at) > 2 * 60 * 60 * 1000 || BOLNA_TERMINAL_STATUSES.has(call.status)) throw new AppError('call_scope_expired', 'This call could not be verified for the current worker assignment.', 403);
    const { contextToken: _secret, executionId: _execution, ...args } = req.body;
    const response = await mcp.invoke(name, args, { callId: call.id, workerId: call.worker_id, jobId: call.job_id });
    const outcome = response as { ok?: boolean; error?: { code?: string } } | null;
    await store.recordToolEvent(call.job_id, call.id, name, { ok: outcome?.ok !== false, ...(outcome?.error?.code ? { errorCode: outcome.error.code } : {}) });
    res.json(response);
  });

  app.use('/api', (req, _res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      checkOrigin(req);
    }
    next();
  }, auth);

  app.post('/api/logout', async (req, res) => { await store.deleteSession(req.cookies[COOKIE]); res.clearCookie(COOKIE, { path: '/' }); res.json({ ok: true }); });
  app.post('/api/activity', role('worker'), async (req, res) => {
    const job = await ownedJob(req);
    if (req.get('X-Saathi-Assignment') !== job.assignedAt) throw new AppError('assignment_changed', 'Refresh the app before reporting activity for this job.', 409);
    if (Buffer.byteLength(JSON.stringify(req.body) || '') > 2_048) throw new AppError('invalid_activity', 'This activity observation is too large.', 413);
    const input = workerActivitySchema.parse(req.body);
    const age = Date.now() - Date.parse(input.occurredAt);
    if (age > 5 * 60_000 || age < -15_000) throw new AppError('activity_stale', 'This activity observation is out of date.', 422);
    throttle(`activity:${job.workerId}`, 120);
    await store.recordWorkerActivity(job, input);
    res.json({ ok: true });
  });
  app.get('/api/state', async (req, res) => {
    const job = await ownedJob(req);
    const [calls, screen, earnings] = await Promise.all([currentCalls(job.id), store.getScreen(job.workerId), store.earnings(job.id)]);
    const state: AppState = { worker: WORKER, job, calls, screen, earnings, capabilities: capabilities() };
    if (req.saathiSession?.role === 'presenter') state.presenter = { serviceCode: config.serviceCode };
    res.json(state);
  });
  app.post('/api/demo/scenario', async (req, res) => {
    const owned = await demoJob(req);
    const data = demoScenarioSchema.parse(req.body);
    const destination = data.mode === 'gps' ? validateFreshLocation(data.destination) : undefined;
    const arrivalTest = data.mode === 'simulation'
      ? { mode: 'simulation' as const, scenario: data.scenario, position: data.scenario === 'travel' ? 'away' as const : 'at_home' as const }
      : { mode: 'gps' as const, radiusMeters: 150 as const, destinationAccuracyMeters: destination!.accuracy };
    // Preserve the SQL reset transaction's active-call guard and evidence cleanup.
    const job = await mutate(owned, { type: 'reset', arrivalTest, destination });
    res.json({ ok: true, job });
  });
  app.post('/api/demo/position', async (req, res) => {
    const owned = await demoJob(req);
    const data = z.strictObject({ position: z.literal('at_home') }).parse(req.body);
    const job = await mutate(owned, { type: 'demo_position', position: data.position });
    res.json({ ok: true, job });
  });
  app.post('/api/jobs/:id/reached', role('worker'), async (req, res) => {
    const owned = await ownedJob(req);
    const input = owned.arrivalTest?.mode === 'simulation' ? z.strictObject({}).parse(req.body) : gpsSampleSchema.parse(req.body);
    const location = evaluateArrival(owned, input, config.demoControls === true);
    const job = await mutate(owned, { type: 'reached', location });
    try { res.json({ ok: true, job, arrival: job.location, call: await createCall('arrival', `arrival:${job.assignedAt}`, job) }); }
    catch (error) { res.json({ ok: true, job, arrival: job.location, callError: error instanceof Error ? error.message : 'Could not request a callback. Your arrival was saved.' }); }
  });
  app.post('/api/jobs/:id/verify-code', role('worker'), async (req, res) => { const job = await ownedJob(req); await verifyCode(job, codeSchema.parse(req.body).code); res.json({ ok: true }); });
  app.post('/api/jobs/:id/photos', role('worker'), upload.single('photo'), async (req, res) => {
    const job = await ownedJob(req);
    const step = z.enum(['before', 'sweeping', 'mopping']).parse(req.body.step);
    if (!req.file) throw new AppError('photo_required', 'Choose or take a photo first.');
    const image = validateImage(req.file.buffer, req.file.mimetype);
    const photoId = randomUUID();
    const action: JobAction = { type: 'photo', step, photoUrl: `/api/photos/${photoId}`, uploadedAt: new Date().toISOString() };
    applyJobAction(job, action); // Check the stage before storing a binary object.
    const photo = await store.uploadPhoto(photoId, step, req.file.buffer, image.mimeType, image.extension);
    let savedJob: Job;
    try { savedJob = await mutate(job, action, photo); }
    catch (error) {
      // A lost response may hide a committed transaction. Never delete the
      // object in that case: the saved job could already reference it.
      if (error instanceof AppError && error.code !== 'database_unavailable') await store.removePhotoObject(photo.key).catch(() => {});
      throw error;
    }
    res.json({ ok: true, job: savedJob, photoUrl: action.photoUrl, reviewMethod: 'file_validation' });
  });
  app.get('/api/photos/:id', async (req, res) => {
    const photo = await store.getPhoto(idSchema.parse(req.params.id));
    const job = await store.getJob(photo.job_id);
    if (job.workerId !== req.saathiSession?.workerId) throw new AppError('forbidden', 'This photo is not available to you.', 403);
    res.setHeader('Cache-Control', 'private, max-age=300'); res.type(photo.mime_type); res.send(await store.downloadPhoto(photo));
  });
  app.post('/api/jobs/:id/issue', role('worker'), async (req, res) => {
    const job = await ownedJob(req);
    const data = issueSchema.parse(req.body);
    throttle(`issues:${job.workerId}`, 8);
    const saved = await mutate(job, { type: 'issue', issueType: data.type, description: data.description });
    res.json({ ok: true, job: saved });
  });
  app.post('/api/jobs/:id/start', role('worker'), async (req, res) => { const job = await ownedJob(req); await mutate(job, { type: 'start' }); res.json({ ok: true }); });
  app.post('/api/jobs/:id/prepare-payment', role('worker'), async (req, res) => { const job = await ownedJob(req); const savedJob = await mutate(job, { type: 'prepare_payment' }); res.json({ ok: true, job: savedJob }); });
  app.post('/api/jobs/:id/finish', role('worker'), async (req, res) => { const job = await ownedJob(req); await mutate(job, { type: 'worker_finish' }); res.json({ ok: true }); });

  app.post('/api/calls', async (req, res) => { const data = callSchema.parse(req.body); const job = await ownedJob(req); throttle(`calls:${job.workerId}`, 8); res.json({ ok: true, call: await createCall(data.purpose, data.idempotencyKey, job) }); });
  app.post('/api/calls/:id/refresh', async (req, res) => { res.json({ ok: true, call: await refreshCall(await ownedCall(req)) }); });
  app.get('/api/calls/:id/transcript', async (req, res) => { const call = await ownedCall(req); res.json({ transcript: call.transcript, status: call.status, summary: call.summary }); });
  app.get('/api/calls/:id/recording', async (req, res) => {
    const call = await ownedCall(req);
    if (!call.execution_id || call.recording_status !== 'available') throw new AppError('recording_processing', 'The recording is still processing or unavailable.', 409);
    const audio = await bolna().fetchRecording(call.execution_id, req.get('range'));
    res.status(audio.status);
    for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges']) { const value = audio.headers.get(header); if (value) res.setHeader(header, value); }
    if (!audio.body) throw new AppError('recording_unavailable', 'No audio was returned for this recording.', 502);
    Readable.fromWeb(audio.body as Parameters<typeof Readable.fromWeb>[0]).on('error', () => res.destroy()).pipe(res);
  });
  app.post('/api/screen', role('worker'), async (req, res) => {
    const job = await ownedJob(req);
    if (req.get('X-Saathi-Assignment') !== job.assignedAt) throw new AppError('assignment_changed', 'Refresh the app before reporting its screen for this job.', 409);
    const data = viewReportSchema.parse(req.body);
    const age = Date.now() - Date.parse(data.renderedAt);
    if (age > 60_000 || age < -15_000) throw new AppError('view_report_stale', 'This screen observation is out of date.', 422);
    throttle(`screen:${job.workerId}`, 120);
    await store.reportScreen(data, job); res.json({ ok: true });
  });
  app.get('/api/screen/commands', role('worker'), async (req, res) => { res.json({ commands: await store.pendingScreenCommands(req.saathiSession!.workerId, z.string().uuid().parse(req.query.viewId)) }); });
  app.post('/api/screen/commands/:id/ack', role('worker'), async (req, res) => {
    const data = z.strictObject({ name: screenSchema, visible: z.literal(true), viewId: z.string().uuid(), sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).parse(req.body);
    const job = await ownedJob(req);
    if (req.get('X-Saathi-Assignment') !== job.assignedAt) throw new AppError('assignment_changed', 'Refresh the app before acknowledging this screen.', 409);
    const command = await store.acknowledgeScreen(idSchema.parse(req.params.id), data.name, job, data.viewId, data.sequence);
    res.json({ ok: true, command });
  });

  app.post('/api/presenter/assign', role('presenter'), async (req, res) => { const job = await ownedJob(req); res.json({ ok: true, call: await createCall('assignment', `assignment:${job.assignedAt}`, job) }); });
  app.post('/api/presenter/confirm-payment', role('presenter'), async (req, res) => { const job = await ownedJob(req); await mutate(job, { type: 'confirm_payment' }); res.json({ ok: true }); });
  app.post('/api/presenter/resolve-issue', role('presenter'), async (req, res) => { const job = await ownedJob(req); await mutate(job, { type: 'clear_issue' }); res.json({ ok: true }); });
  app.post('/api/presenter/calls/:id/reconcile', role('presenter'), async (req, res) => { res.json({ ok: true, call: await refreshCall(await ownedCall(req)) }); });
  app.post('/api/presenter/reset', role('presenter'), async (req, res) => { const job = await ownedJob(req); await mutate(job, { type: 'reset' }); res.json({ ok: true }); });
  app.use('/api', (_req, _res) => { throw new AppError('not_found', 'This API route does not exist.', 404); });

  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.headersSent) return;
    if (error instanceof AppError) { res.status(error.status).json({ error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } }); return; }
    if (error instanceof ProviderError) { res.status(error.statusCode).json({ error: { code: error.code, message: error.message, details: { ambiguous: error.ambiguous } } }); return; }
    if (error instanceof ZodError) { res.status(400).json({ error: { code: 'invalid_input', message: 'Please check the supplied information.', details: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) } }); return; }
    if (error instanceof multer.MulterError) { res.status(413).json({ error: { code: 'upload_rejected', message: 'Upload one photo smaller than 12 MB.' } }); return; }
    console.error('Request failed', { name: error instanceof Error ? error.name : 'unknown' });
    res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong. Your saved progress is safe; please retry.' } });
  };
  app.use(errors);
  return app;
}
