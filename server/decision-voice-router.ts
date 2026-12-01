import { Router, type Response } from 'express';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { classifyWorkerIntent, DecisionsError, recordAiUsage, type AiUsageEvent } from './decisions.js';
import { configuredVoiceModel, DEFAULT_VOICE_MODEL } from './voice-model.js';

export const DECISIONS_VOICE_MODEL = DEFAULT_VOICE_MODEL;
export const VOICE_STATE_FAILURE = 'अभी ऐप की जानकारी की पुष्टि नहीं हो पा रही है। कृपया ऐप में सहायता माँगिए।';
type Message = Record<string, any> & { role: string; content?: unknown };
type IntentResult = {
  intent: 'screen' | 'arrival_status' | 'photo_status' | 'next_step' | 'service_code_request' | 'payment_status' | 'goodbye' | 'other';
  confidence: number; photoStep: 'before' | 'sweeping' | 'mopping' | 'unspecified'; latencyMs: number;
};
type Classifier = (input: { apiKey: string; utterance: string; recentMessages?: Array<{ role: 'user' | 'assistant'; content: string }>; callId?: string }) => Promise<IntentResult>;
export interface DecisionVoiceOptions {
  enabled: boolean; apiKey: string; bearerKey: string;
  model?: string;
  classify?: Classifier; fetch?: typeof globalThis.fetch;
  recordUsage?: (event: AiUsageEvent) => Promise<void>;
}

const record = (value: unknown): value is Record<string, any> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
function textContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.filter(item => record(item) && ['text', 'input_text'].includes(item.type) && typeof item.text === 'string').map(item => item.text).join('\n');
  return '';
}
function toolName(tool: any): string | undefined { return tool?.type === 'function' ? tool.function?.name : undefined; }
function canonicalToolName(tool: any): string | undefined {
  const name = toolName(tool);
  // Bolna namespaces custom tools before sending their schemas to an LLM.
  // Normalize exactly that known prefix; do not accept arbitrary namespaces.
  return typeof name === 'string' && name.startsWith('custom_task_') ? name.slice('custom_task_'.length) : name;
}
function stateReadToolName(body: Record<string, any>): string | undefined {
  if (body.tool_choice === 'none' || !Array.isArray(body.tools)) return undefined;
  const candidates = body.tools.filter(tool => canonicalToolName(tool) === 'get_job_context'
    && tool.function?.parameters?.properties?.execution_id?.type === 'string');
  if (record(body.tool_choice)) {
    if (body.tool_choice.type !== 'function') return undefined;
    const matches = candidates.filter(tool => toolName(tool) === body.tool_choice.function?.name);
    return matches.length === 1 ? toolName(matches[0]) : undefined;
  }
  return candidates.length === 1 ? toolName(candidates[0]) : undefined;
}
function authorized(actual: string | undefined, expected: string): boolean {
  const left = Buffer.from(actual || ''), right = Buffer.from(`Bearer ${expected}`);
  return expected.length >= 32 && left.length === right.length && timingSafeEqual(left, right);
}
function safeHindi(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 700 && /[\u0900-\u097f]/.test(value)
    && !/[A-Za-z]|https?:|[{}]/.test(value);
}

/** Only a matching tool result after the current user turn is eligible.
 * The custom-LLM endpoint never uses a caller/model-supplied ID for a DB read.
 * Bolna has already overwritten execution_id and invoked our scoped business API.
 */
export function currentStateResult(messages: Message[], now = Date.now()): { kind: 'none' | 'invalid' | 'error' } | { kind: 'state'; state: Record<string, any> } {
  let userIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) if (messages[index].role === 'user') { userIndex = index; break; }
  const last = messages.at(-1);
  if (userIndex < 0 || last?.role !== 'tool') return { kind: 'none' };
  let matched: any;
  for (let index = messages.length - 2; index > userIndex; index--) {
    const message = messages[index];
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      matched = message.tool_calls.find((tool: any) => tool.id === last.tool_call_id);
      if (matched) break;
    }
  }
  if (!matched) return { kind: 'invalid' };
  if (canonicalToolName(matched) !== 'get_job_context') return { kind: 'none' };
  let state: unknown;
  try { state = JSON.parse(textContent(last.content)); } catch { return { kind: 'invalid' }; }
  if (!record(state)) return { kind: 'invalid' };
  if (state.ok === false || state.error) return { kind: 'error' };
  const observedAt = typeof state.observedAt === 'string' ? Date.parse(state.observedAt) : NaN;
  if (!Number.isFinite(observedAt) || observedAt > now + 5000 || now - observedAt > 30_000
    || !record(state.job) || !record(state.screen) || !record(state.facts) || !record(state.nextStep)
    || !Array.isArray(state.doNotRepeat)) return { kind: 'invalid' };
  return { kind: 'state', state };
}

/** Usage attribution only. An older matched result may identify this call, but
 * must never authorize a database operation or supply facts for a new answer. */
export function usageCallId(messages: Message[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const result = messages[index];
    if (result.role !== 'tool' || typeof result.tool_call_id !== 'string') continue;
    const matched = messages.slice(0, index).reverse().find(message => message.role === 'assistant'
      && Array.isArray(message.tool_calls) && message.tool_calls.some((tool: any) => tool.id === result.tool_call_id && canonicalToolName(tool) === 'get_job_context'));
    if (!matched) continue;
    try {
      const state = JSON.parse(textContent(result.content));
      if (record(state) && state.ok !== false && !state.error && record(state.job) && record(state.screen)
        && typeof state.callId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(state.callId)) return state.callId;
    } catch { /* No safe call attribution was available in this message. */ }
  }
  return undefined;
}

const UI_NEXT_ACTIONS = new Set(['simulate_arrival', 'confirm_arrival', 'save_before_photo', 'verify_customer_code', 'start_cleaning',
  'save_sweeping_photo', 'save_mopping_photo', 'request_payment_help', 'worker_finish']);

export function deterministicVoiceReply(result: IntentResult, state: Record<string, any>): string | null {
  if (!Number.isFinite(result.confidence) || result.confidence < 0.85) return null;
  if (result.intent === 'screen') return safeHindi(state.screen.replyHi) ? state.screen.replyHi : null;
  if (result.intent === 'arrival_status') return safeHindi(state.facts.arrivalReplyHi) ? state.facts.arrivalReplyHi : null;
  if (result.intent === 'next_step') {
    if (UI_NEXT_ACTIONS.has(state.nextStep.action) && (state.screen.displayed !== true || state.screen.fresh !== true)) {
      return safeHindi(state.screen.replyHi) ? state.screen.replyHi : VOICE_STATE_FAILURE;
    }
    return safeHindi(state.nextStep.instructionHi) ? state.nextStep.instructionHi : null;
  }
  if (result.intent === 'service_code_request') return 'ग्राहक की संख्या मैं बता नहीं सकती। कृपया ग्राहक से संख्या लेकर ऐप में भरिए।';
  if (result.intent === 'photo_status') {
    if (result.photoStep === 'unspecified') return 'आप किस तस्वीर की बात कर रही हैं—काम शुरू होने से पहले की, झाड़ू की या पोछे की?';
    const label = { before: 'काम शुरू होने से पहले की', sweeping: 'झाड़ू की', mopping: 'पोछे की' }[result.photoStep];
    const saved = state.job.photosSaved?.[result.photoStep];
    if (typeof saved !== 'boolean') return null;
    return saved ? `${label} तस्वीर सुरक्षित है। दोबारा लेने की ज़रूरत नहीं है।` : `${label} तस्वीर अभी सुरक्षित नहीं हुई है।`;
  }
  if (result.intent === 'payment_status') {
    if (typeof state.job.paymentConfirmed !== 'boolean') return null;
    return state.job.paymentConfirmed
      ? 'डेमो भुगतान की पुष्टि हो गई है। इससे बैंक में पैसे जाने की पुष्टि नहीं होती।'
      : 'डेमो भुगतान की पुष्टि अभी बाकी है। इसमें असली पैसे मत भेजिए।';
  }
  // Goodbyes can be nuanced (brief thanks is not consent to end), and other
  // intents can require arguments/mutations. Preserve the proven model + tools.
  return null;
}

function sendCompletion(res: Response, body: Record<string, any>, output: { text: string } | { tool: string; args: Record<string, unknown> }) {
  const id = `chatcmpl-saathi-${randomUUID()}`, created = Math.floor(Date.now() / 1000);
  const message = 'text' in output ? { role: 'assistant', content: output.text }
    : { role: 'assistant', content: null, tool_calls: [{ id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function', function: { name: output.tool, arguments: JSON.stringify(output.args) } }] };
  const finish_reason = 'text' in output ? 'stop' : 'tool_calls';
  if (body.stream !== true) return res.json({ id, object: 'chat.completion', created, model: body.model, choices: [{ index: 0, message, finish_reason }] });
  res.setHeader('Content-Type', 'text/event-stream'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Accel-Buffering', 'no');
  const delta = 'text' in output ? { role: 'assistant', content: output.text }
    : { role: 'assistant', tool_calls: message.tool_calls!.map((tool, index) => ({ index, ...tool })) };
  const chunk = (delta: unknown, reason: string | null) => ({ id, object: 'chat.completion.chunk', created, model: body.model, choices: [{ index: 0, delta, finish_reason: reason }] });
  res.write(`data: ${JSON.stringify(chunk(delta, null))}\n\n`);
  res.write(`data: ${JSON.stringify(chunk({}, finish_reason))}\n\n`);
  res.end('data: [DONE]\n\n');
}

export function createDecisionVoiceRouter(options: DecisionVoiceOptions) {
  const router = Router(), classify = options.classify ?? classifyWorkerIntent, fetcher = options.fetch ?? globalThis.fetch;
  const model = configuredVoiceModel(options.model);
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!authorized(req.get('authorization'), options.bearerKey)) return res.status(401).json({ error: { code: 'invalid_voice_endpoint_key' } });
    if (!options.enabled || !options.apiKey) return res.status(503).json({ error: { code: 'decisions_not_enabled' } });
    next();
  });
  router.get('/models', (_req, res) => res.json({ object: 'list', data: [{ id: model, object: 'model', owned_by: 'saathi' }] }));
  router.post('/chat/completions', async (req, res) => {
    const body: unknown = req.body;
    if (!record(body) || body.model !== model || !Array.isArray(body.messages) || body.messages.length < 1
      || body.messages.length > 100 || body.messages.some(message => !record(message) || !['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role))) {
      return res.status(400).json({ error: { code: 'invalid_chat_request' } });
    }
    const messages = body.messages as Message[];
    const controller = new AbortController();
    let callId = usageCallId(messages);
    let fallbackStarted: number | undefined;
    let fallbackStatus: number | null = null;
    let fallbackLogged = false;
    let fallbackObserved: Partial<AiUsageEvent> = {};
    const auditFallback = async (data: Partial<AiUsageEvent> & { ok: boolean }) => {
      if (fallbackLogged) return;
      fallbackLogged = true;
      try { await (options.recordUsage ?? recordAiUsage)({ kind: 'chat_fallback', at: new Date().toISOString(),
        ...(callId ? { callId } : {}), model: 'gpt-4.1-mini', latencyMs: Math.round(performance.now() - (fallbackStarted ?? performance.now())),
        httpStatus: fallbackStatus, estimatedUsd: null, pricingNote: 'Direct OpenAI fallback usage. No invoice estimate; actual provider billing applies.', ...data });
      } catch { console.error('AI usage audit could not be saved.'); }
    };
    res.once('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      const stateReadName = stateReadToolName(body);
      if (stateReadName) {
        if (messages.at(-1)?.role === 'user') {
          res.setHeader('X-Saathi-Voice-Path', 'state-read');
          return sendCompletion(res, body, { tool: stateReadName, args: { execution_id: '' } });
        }
        const checked = currentStateResult(messages);
        if (checked.kind === 'invalid' || checked.kind === 'error') {
          res.setHeader('X-Saathi-Voice-Path', 'state-unavailable');
          return sendCompletion(res, body, { text: VOICE_STATE_FAILURE });
        }
        if (checked.kind === 'state') {
          const user = [...messages].reverse().find(message => message.role === 'user')!;
          const recentMessages = messages.filter(message => ['user', 'assistant'].includes(message.role) && textContent(message.content))
            .slice(-4).map(message => ({ role: message.role as 'user' | 'assistant', content: textContent(message.content).slice(0, 1000) }));
          callId = typeof checked.state.callId === 'string' && /^[0-9a-f-]{36}$/i.test(checked.state.callId) ? checked.state.callId : undefined;
          try {
            const decision = await classify({ apiKey: options.apiKey, utterance: textContent(user.content).slice(0, 2000), recentMessages, callId });
            if (controller.signal.aborted) return;
            const reply = deterministicVoiceReply(decision, checked.state);
            if (reply) { res.setHeader('X-Saathi-Voice-Path', 'decisions'); return sendCompletion(res, body, { text: reply }); }
          } catch (error) {
            // Invalid credentials/model access must fail visibly. Transient
            // Decision failures may use the real, separately audited fallback.
            if (!(error instanceof DecisionsError) || [401, 403, 404].includes(error.httpStatus ?? 0)
              || ['decision_key_missing', 'expired_secret_key', 'invalid_api_key', 'model_not_found'].includes(error.code)) throw error;
          }
        }
      }
      // The fallback is a real billed OpenAI request, never a mocked success.
      // Preserve tool schemas and tool_choice, including provider-native end_call.
      const upstreamBody = Object.fromEntries(['messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'stop'].filter(key => body[key] !== undefined).map(key => [key, body[key]]));
      Object.assign(upstreamBody, { model: 'gpt-4.1-mini', stream: body.stream === true, temperature: 0.1,
        max_tokens: Math.min(1024, Math.max(1, Number(body.max_tokens) || 180)),
        ...(body.stream === true ? { stream_options: { include_usage: true } } : {}) });
      fallbackStarted = performance.now();
      res.setHeader('X-Saathi-Voice-Path', 'fallback');
      const upstream = await fetcher('https://api.openai.com/v1/chat/completions', {
        method: 'POST', headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(upstreamBody), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]), redirect: 'error',
      });
      fallbackStatus = upstream.status;
      if (!upstream.ok || !upstream.body) {
        await auditFallback({ ok: false, errorCode: 'voice_fallback_unavailable' });
        res.setHeader('X-Saathi-Voice-Path', 'upstream-error');
        return sendCompletion(res, body, { text: VOICE_STATE_FAILURE });
      }
      const usageEvent = (chunk: any): Partial<AiUsageEvent> => {
        const usage = chunk?.usage;
        const tokenCount = (value: unknown): number | null => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
        return { ...(typeof chunk?.id === 'string' ? { requestId: chunk.id.slice(0, 150) } : {}),
          ...(record(usage) ? { usage: { inputTokens: tokenCount(usage.prompt_tokens), outputTokens: tokenCount(usage.completion_tokens),
            cachedInputTokens: tokenCount(usage.prompt_tokens_details?.cached_tokens), cacheWriteTokens: tokenCount(usage.prompt_tokens_details?.cache_write_tokens) } } : {}) };
      };
      if (body.stream !== true) {
        const result = await upstream.json(); await auditFallback({ ok: true, ...usageEvent(result) }); return res.json(result);
      }
      res.setHeader('Content-Type', 'text/event-stream'); res.setHeader('X-Accel-Buffering', 'no');
      let pending = '', completed = false;
      const decoder = new TextDecoder();
      for await (const bytes of upstream.body) {
        if (controller.signal.aborted) return;
        pending += decoder.decode(bytes, { stream: true });
        const lines = pending.split('\n'); pending = lines.pop() || '';
        for (const line of lines) {
          if (line.trim() === 'data: [DONE]') completed = true;
          else if (line.startsWith('data: ')) {
            try { fallbackObserved = { ...fallbackObserved, ...usageEvent(JSON.parse(line.slice(6))) }; } catch { /* Upstream SSE is forwarded unchanged. */ }
          }
        }
        res.write(Buffer.from(bytes));
      }
      await auditFallback({ ok: completed, ...fallbackObserved, ...(!completed ? { errorCode: 'upstream_stream_incomplete' } : {}) });
      res.end();
    } catch {
      // Provider error bodies may include secrets or caller data; never echo/log.
      if (controller.signal.aborted) {
        return;
      }
      if (fallbackStarted !== undefined) await auditFallback({ ok: false, errorCode: 'fallback_connection_failed', ...fallbackObserved });
      if (res.headersSent) return res.end();
      res.setHeader('X-Saathi-Voice-Path', 'upstream-error');
      sendCompletion(res, body, { text: VOICE_STATE_FAILURE });
    } finally {
      if (fallbackStarted !== undefined && !fallbackLogged) await auditFallback({ ok: false, ...fallbackObserved,
        errorCode: controller.signal.aborted ? 'caller_stream_closed' : 'upstream_stream_incomplete' });
    }
  });
  return router;
}
