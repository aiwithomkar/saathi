import { z } from 'zod';

export { BOLNA_TERMINAL_STATUSES } from '../shared/callStatus.js';
const uuid = z.string().uuid();
const e164 = /^\+[1-9]\d{7,14}$/;
const purposeSchema = z.enum(['assignment', 'arrival', 'help', 'payment']);
export type CallPurpose = z.infer<typeof purposeSchema>;

export class ProviderError extends Error {
  readonly name = 'ProviderError';
  constructor(message: string, public readonly code = 'provider_error', public readonly statusCode = 502, public readonly ambiguous = false) { super(message); }
}

export interface BolnaConfig {
  apiKey: string;
  agentId: string;
  testPhoneNumber: string;
  fromPhoneNumber?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}
export interface CreateCallInput {
  purpose: CallPurpose;
  contextToken: string;
  requestId: string;
  jobContext: Record<string, unknown>;
}
export interface BolnaExecution {
  id: string;
  agentId: string;
  status: string;
  duration: number;
  transcript: string;
  summary: string | null;
  recordingAvailable: boolean;
  requestId: string | null;
  recipientPhone: string | null;
  terminationReason: string | null;
}

const welcome: Record<CallPurpose, string> = {
  assignment: 'नमस्ते आशा जी, मैं साथी, आपका एआई काम सहायक बोल रही हूँ। यह डेमो कॉल रिकॉर्ड होगी। आपके नए सफाई के काम के बारे में बात कर सकती हूँ?',
  arrival: 'नमस्ते आशा जी, मैं साथी बोल रही हूँ। यह डेमो कॉल रिकॉर्ड होगी। आप पहुँच गई हैं? चलिए ऐप में शुरू करने से पहले की जाँच कर लेते हैं।',
  help: 'नमस्ते आशा जी, मैं साथी बोल रही हूँ। यह डेमो कॉल रिकॉर्ड होगी। मैं आपका काम देख कर मदद करती हूँ। बताइए, कहाँ अटक गई हैं?',
  payment: 'नमस्ते आशा जी, मैं साथी बोल रही हूँ। यह डेमो कॉल रिकॉर्ड होगी। चलिए आपके काम और डेमो पेमेंट की स्थिति देख लेते हैं।',
};

function callWelcome(input: CreateCallInput): string {
  const arrivalTest = object(input.jobContext.arrivalTest);
  if (arrivalTest.mode === 'simulation' && ['assignment', 'arrival', 'help'].includes(input.purpose)) {
    return 'नमस्ते आशा जी, मैं साथी, आपका एआई काम सहायक बोल रही हूँ। यह डेमो कॉल रिकॉर्ड होगी। यह बैठकर किया जा रहा सिमुलेशन है। मैं ऐप में आपकी स्थिति और अगला कदम देखती हूँ। कहाँ मदद चाहिए?';
  }
  return welcome[input.purpose];
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function optionalText(value: unknown): string | null { return typeof value === 'string' && value.trim() ? value : null; }
function transcriptText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map((entry) => {
    const item = object(entry);
    const content = optionalText(item.content) ?? optionalText(item.text) ?? optionalText(item.message);
    return content ? `${optionalText(item.role) ?? optionalText(item.speaker) ?? 'Speaker'}: ${content}` : '';
  }).filter(Boolean).join('\n');
}

export class BolnaClient {
  private readonly fetcher: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  constructor(private readonly config: BolnaConfig) {
    if (!config.apiKey.trim()) throw new ProviderError('Bolna API key is not configured.', 'provider_not_configured', 503);
    if (!uuid.safeParse(config.agentId).success) throw new ProviderError('Worker voice agent is not configured.', 'agent_not_configured', 503);
    if (!e164.test(config.testPhoneNumber)) throw new ProviderError('A valid test phone number is required.', 'phone_not_configured', 503);
    if (config.fromPhoneNumber && !e164.test(config.fromPhoneNumber)) throw new ProviderError('Configured caller number is invalid.', 'caller_not_configured', 503);
    const base = new URL(config.baseUrl ?? 'https://api.bolna.ai');
    if (base.username || base.password || base.search || base.hash || (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname)))) throw new ProviderError('Invalid provider API origin.', 'invalid_configuration', 503);
    this.baseUrl = base.toString().replace(/\/$/, '');
    this.timeoutMs = config.timeoutMs ?? 20000;
    this.fetcher = config.fetch ?? fetch;
  }

  private async request(path: string, init: RequestInit = {}, mayDial = false): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}${path}`, {
        ...init, redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs),
        headers: { Authorization: `Bearer ${this.config.apiKey}`, Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
      });
    } catch {
      throw new ProviderError(mayDial ? 'Call submission is uncertain. Check this call before requesting another.' : 'Bolna could not be reached.', 'provider_unavailable', 502, mayDial);
    }
    if (!response.ok) {
      let code = 'provider_rejected';
      let message = 'Bolna rejected the request. Check the worker agent and account settings.';
      if (response.status === 401 || response.status === 403) { code = 'provider_authentication'; message = 'Bolna authentication failed. Check server configuration.'; }
      if (response.status === 404) { code = 'provider_not_found'; message = 'The voice agent or call was not found in Bolna.'; }
      if (response.status === 429) { code = 'provider_rate_limit'; message = 'Bolna is busy or the calling number is not ready. Try again after checking this call.'; }
      if (response.status === 400 && mayDial) {
        const rejected = await response.json().catch(() => ({})) as Record<string, unknown>;
        if (String(rejected.message ?? '').includes('verified phone numbers')) { code = 'phone_not_verified'; message = 'Verify your test number in the Bolna account before calling.'; }
        if (/balance|credit/i.test(String(rejected.message ?? ''))) { code = 'insufficient_calling_credit'; message = 'Bolna has insufficient calling credit.'; }
      }
      throw new ProviderError(message, code, response.status === 429 ? 503 : 502, mayDial && (response.status >= 500 || response.status === 408));
    }
    let data: unknown;
    try { data = await response.json(); } catch { throw new ProviderError('Bolna returned an invalid response.', 'invalid_provider_response', 502, mayDial); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ProviderError('Bolna returned an invalid response.', 'invalid_provider_response', 502, mayDial);
    return data as Record<string, unknown>;
  }

  async createCall(input: CreateCallInput): Promise<{ executionId: string; status: string }> {
    purposeSchema.parse(input.purpose);
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(input.contextToken) || !input.requestId || input.requestId.length > 100) throw new ProviderError('Call context is invalid.', 'invalid_call_context', 400);
    const payload = {
      agent_id: this.config.agentId,
      recipient_phone_number: this.config.testPhoneNumber,
      ...(this.config.fromPhoneNumber ? { from_phone_number: this.config.fromPhoneNumber } : {}),
      // Scope comes from Bolna's runtime-owned execution_id at tool dispatch.
      // Never ask a language model to reproduce a private authorization token.
      user_data: { request_id: input.requestId, call_purpose: input.purpose, job_context: JSON.stringify(input.jobContext), call_welcome_message: callWelcome(input) },
      retry_config: { enabled: false },
    };
    const result = await this.request('/call', { method: 'POST', body: JSON.stringify(payload) }, true);
    if (!uuid.safeParse(result.execution_id).success) throw new ProviderError('Call submission returned no valid execution ID. Check Bolna before retrying.', 'invalid_execution_id', 502, true);
    if (result.status !== 'queued') throw new ProviderError('Call submission returned an unexpected status. Check Bolna before retrying.', 'invalid_dispatch_status', 502, true);
    return { executionId: result.execution_id as string, status: result.status };
  }

  async getExecution(executionId: string): Promise<BolnaExecution> {
    uuid.parse(executionId);
    const data = await this.request(`/executions/${executionId}`);
    if (data.id !== executionId || data.agent_id !== this.config.agentId) throw new ProviderError('The execution does not belong to this worker voice agent.', 'execution_mismatch', 502);
    const telephony = object(data.telephony_data);
    const context = object(object(data.context_details).recipient_data);
    const extracted = object(object(object(data.extracted_data).General)['Call Summary']);
    const duration = Number(data.conversation_duration ?? telephony.duration ?? 0);
    const status = optionalText(data.status) ?? 'unknown';
    return {
      id: executionId, agentId: this.config.agentId, status,
      duration: Number.isFinite(duration) && duration >= 0 ? duration : 0,
      transcript: transcriptText(data.transcript),
      summary: optionalText(data.summary) ?? optionalText(extracted.subjective),
      recordingAvailable: status === 'completed' && Boolean(optionalText(telephony.recording_url)),
      requestId: optionalText(context.request_id),
      recipientPhone: optionalText(data.user_number) ?? optionalText(telephony.to_number),
      terminationReason: optionalText(data.termination_reason),
    };
  }

  /** Resolve/fetch fresh audio. Never cache the provider's expiring signed URL,
   * and never forward the Bolna bearer key to a recording object-store host. */
  async fetchRecording(executionId: string, range?: string): Promise<Response> {
    uuid.parse(executionId);
    if (range && !/^bytes=\d*-\d*$/.test(range)) throw new ProviderError('Invalid audio range.', 'invalid_range', 416);
    let url = `${this.baseUrl}/recordings/call/${executionId}`;
    const apiOrigin = new URL(this.baseUrl).origin;
    for (let hop = 0; hop < 5; hop++) {
      const parsed = new URL(url);
      const allowed = parsed.origin === apiOrigin || (parsed.protocol === 'https:' && (parsed.hostname.endsWith('.amazonaws.com') || parsed.hostname.endsWith('.cloudfront.net') || parsed.hostname.endsWith('.bolna.ai')));
      if (!allowed || parsed.username || parsed.password) throw new ProviderError('Unexpected recording host.', 'invalid_recording_location', 502);
      let response: Response;
      try {
        response = await this.fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs), headers: { ...(parsed.origin === apiOrigin ? { Authorization: `Bearer ${this.config.apiKey}` } : {}), ...(range ? { Range: range } : {}) } });
      } catch { throw new ProviderError('Recording could not be loaded. Try again shortly.', 'recording_unavailable', 502); }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) throw new ProviderError('Recording is not ready.', 'recording_processing', 409);
        url = new URL(location, url).toString();
        await response.body?.cancel();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 416) throw new ProviderError('The requested audio range is unavailable.', 'invalid_range', 416);
        throw new ProviderError(response.status === 404 ? 'Recording is still processing or unavailable.' : 'Recording could not be loaded.', response.status === 404 ? 'recording_processing' : 'recording_unavailable', response.status === 404 ? 409 : 502);
      }
      const type = response.headers.get('content-type') ?? '';
      if (/json/i.test(type)) {
        const body = object(await response.json());
        const location = optionalText(body.url) ?? optionalText(body.recording_url) ?? optionalText(body.signed_url);
        if (!location) throw new ProviderError('Recording is still processing.', 'recording_processing', 409);
        url = new URL(location, url).toString();
        continue;
      }
      if (!/^audio\//i.test(type) && !/octet-stream/i.test(type)) { await response.body?.cancel(); throw new ProviderError('Recording returned an unexpected media type.', 'invalid_recording_type', 502); }
      return response;
    }
    throw new ProviderError('Recording could not be resolved.', 'recording_unavailable', 502);
  }
}
