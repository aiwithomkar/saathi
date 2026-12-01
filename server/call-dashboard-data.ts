import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { CallRecord } from '../shared/types.js';
import type { CallDashboardResponse, DashboardCall, DirectAiUsage, LlmPurposeUsage } from '../shared/call-dashboard.js';
import type { Config } from './config.js';
import { BOLNA_TERMINAL_STATUSES } from '../shared/callStatus.js';
import { InsForgeStore } from './store.js';
import { createAiUsageLedger, type AiUsageReader } from './ai-usage.js';

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const identifier = (value: unknown): string | null => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9./:_-]{0,100}$/.test(value) ? value : null;
const numericSum = (values: Array<number | null>) => values.some(value => value !== null) ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null;
const completeSum = (values: Array<number | null>) => values.length && values.every(value => value !== null) ? numericSum(values) : null;
const UNIT = 'cents / Bolna credits';
const PURPOSES = ['conversation', 'summarization', 'disposition', 'extraction', 'analytics', 'hangup', 'routing', 'voicemail'] as const;
const CURRENCY_NOTE = 'Bolna reports cents (shown as credits). Currency denomination is not asserted; no INR/USD conversion is estimated.';

function parsedData(value: unknown): Json | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Json;
  if (typeof value !== 'string') return null;
  try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Json : null; } catch { return null; }
}
function logTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  // Provider raw logs omit a zone. Gaps within one execution use the same clock.
  const canonical = value.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  const time = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(canonical) ? canonical : `${canonical}Z`);
  return Number.isFinite(time) ? time : null;
}

export function normalizeDashboardCall(call: CallRecord, rawProvider?: unknown, rawDebug?: unknown): DashboardCall {
  const provider = object(rawProvider), debug = object(rawDebug), usage = object(provider.usage_breakdown), purposes = object(usage.llm_usage_breakdown), costs = object(provider.cost_breakdown);
  const terminal = BOLNA_TERMINAL_STATUSES.has(identifier(provider.status) || call.status);
  const availableNumber = (value: unknown) => { const n = number(value); return !terminal && n === 0 ? null : n; };
  const deduction = availableNumber(costs.total_cost_to_deduct), reportedTotal = availableNumber(provider.total_cost);
  const breakdown: LlmPurposeUsage[] = [];
  for (const purpose of PURPOSES) {
    const item = object(purposes[purpose]);
    if (!Object.keys(item).length) continue;
    breakdown.push({ purpose, provider: identifier(item.provider), model: identifier(item.model), inputTokens: availableNumber(item.input), outputTokens: availableNumber(item.output), cachedInputTokens: availableNumber(item.cached_tokens) });
  }
  let usageSource = 'Bolna usage_breakdown.llm_usage_breakdown (reported purposes only)';
  if (!breakdown.length) {
    for (const [model, raw] of Object.entries(object(usage.llmModel))) {
      const item = object(raw); if (!identifier(model) || (number(item.input) === null && number(item.output) === null)) continue;
      breakdown.push({ purpose: 'conversation', provider: null, model, inputTokens: availableNumber(item.input), outputTokens: availableNumber(item.output), cachedInputTokens: null });
    }
    usageSource = breakdown.length ? 'Bolna usage_breakdown.llmModel (fallback; not added to per-purpose counters)' : 'Unavailable';
  }
  const input = completeSum(breakdown.map(item => item.inputTokens)), output = completeSum(breakdown.map(item => item.outputTokens));
  const billingSource = object(usage.provider_source).llm;
  const connected = PURPOSES.some(purpose => object(purposes[purpose]).provider_connected === true);
  const billing = billingSource === 'bolna' ? connected ? 'mixed' : 'bolna' : connected ? 'connected_provider' : 'unknown';
  const models = [...new Set(breakdown.map(item => item.model).filter((value): value is string => Boolean(value)))];
  const providers = [...new Set(breakdown.map(item => item.provider).filter((value): value is string => Boolean(value)))];
  const logsAvailable = Array.isArray(debug.logs) && debug.unavailable !== true && !object(debug.unavailable).logs;
  const logs = logsAvailable ? (debug.logs as unknown[]).map(object).sort((a, b) => (logTime(a.created_at) ?? 0) - (logTime(b.created_at) ?? 0)) : [];
  let llmRequests = 0, customRequests = 0, customSuccesses = 0, nativeRequests = 0;
  const pendingKinds: Array<'custom' | 'native'> = [];
  let userEndedAt: number | null = null, modelResponded = false;
  const replyGaps: number[] = [];
  for (const log of logs) {
    if (log.component === 'llm' && log.type === 'request') llmRequests++;
    if (log.component === 'function_call' && log.type === 'request') {
      const data = parsedData(log.data);
      const native = Boolean(data && ['end_call', 'hangup', 'transfer_call', 'voicemail_detection'].includes(String(data.called_fun)));
      pendingKinds.push(native ? 'native' : 'custom');
      if (native) nativeRequests++; else customRequests++;
    }
    if (log.component === 'function_call' && log.type === 'response') {
      const kind = pendingKinds.shift(), data = parsedData(log.data);
      if (kind === 'custom' && data && data.error === undefined && data.ok !== false && data.status !== 'error' && data.status !== 'failed') customSuccesses++;
    }
    const time = logTime(log.created_at);
    if (log.component === 'transcriber' && log.type === 'response' && time !== null) { userEndedAt = time; modelResponded = false; }
    if (log.component === 'llm' && log.type === 'response' && userEndedAt !== null) modelResponded = true;
    if (log.component === 'synthesizer' && log.type === 'response' && modelResponded && time !== null && userEndedAt !== null && time >= userEndedAt) {
      replyGaps.push(time - userEndedAt); userEndedAt = null; modelResponded = false;
    }
  }
  const sortedGaps = [...replyGaps].sort((a, b) => a - b);
  const median = sortedGaps.length ? sortedGaps.length % 2 ? sortedGaps[Math.floor(sortedGaps.length / 2)] : (sortedGaps[sortedGaps.length / 2 - 1] + sortedGaps[sortedGaps.length / 2]) / 2 : null;
  const ragTurns = object(object(provider.latency_data).rag).turns;
  const knowledgeBaseRequests = Array.isArray(ragTurns) ? ragTurns.length : null;
  const amount = deduction ?? reportedTotal;
  return {
    id: call.id, purpose: call.purpose, status: identifier(provider.status) || call.status, createdAt: call.createdAt,
    durationSeconds: number(provider.conversation_duration) ?? call.durationSeconds, terminationReason: identifier(provider.termination_reason),
    providerCost: { amount, unit: amount === null ? null : UNIT, currency: null, source: deduction !== null ? 'Bolna cost_breakdown.total_cost_to_deduct' : reportedTotal !== null ? 'Bolna total_cost (wallet deduction unavailable)' : 'Unavailable', note: `${deduction !== null ? 'Reported wallet deduction; component costs are already included.' : 'Wallet deduction was not reported; any displayed amount is the provider call total.'} ${CURRENCY_NOTE}`, provisional: provider.billing_settled !== true },
    reportedTotalCost: { amount: reportedTotal, unit: reportedTotal === null ? null : UNIT, currency: null, source: 'Bolna total_cost', note: 'Alternative reported call total; do not add to wallet deduction.' },
    costBreakdown: ['platform', 'network', 'llm', 'synthesizer', 'transcriber', 'transfer_cost'].flatMap(label => { const value = availableNumber(costs[label]); return value === null ? [] : [{ label, amount: value, unit: UNIT, currency: null }]; }),
    llmUsage: { provider: providers.join(', ') || null, model: models.join(', ') || null, inputTokens: input, outputTokens: output, totalTokens: input !== null && output !== null ? input + output : null, cachedInputTokens: breakdown.length && breakdown.every(item => item.cachedInputTokens !== null) ? numericSum(breakdown.map(item => item.cachedInputTokens)) : null, billing, source: usageSource, note: `${billing === 'bolna' ? 'LLM is billed through Bolna; do not add a second OpenAI estimate.' : 'Separate connected-provider charges are not available here; no extra charge is estimated.'} Totals include each reported purpose once. Missing counters remain unknown; legacy llmTokens=0 is not used.`, breakdown },
    apiUsage: { llmRequests: logsAvailable ? llmRequests : null, toolRequests: logsAvailable ? customRequests : null, toolSuccesses: logsAvailable ? customSuccesses : null, nativeToolRequests: logsAvailable ? nativeRequests : null, knowledgeBaseRequests, source: logsAvailable ? 'Bolna raw debug log events; knowledge-base count from latency_data.rag.turns' : 'Debug logs unavailable; any knowledge-base count is reported retrieval timing samples', note: 'Counts are recorded request events, not inferred billable requests. Custom-tool successes require a structured non-error response. Native tools are separate. Missing telemetry is unknown.' },
    latency: { firstReplyMs: replyGaps[0] ?? null, medianReplyMs: median, replySamples: replyGaps.length, source: logsAvailable ? 'Observed debug timestamps: latest transcription response → next synthesis response' : 'Unavailable', note: 'Sequence-matched diagnostic interval, not measured iPhone playback. Requires an intervening LLM response; excludes welcome/presence audio without one. Includes tool/model work; event IDs are not available to prove turn linkage.' },
    decisionsUsage: { requests: null, cost: null, status: 'not_metered', note: 'Deterministic application decisions are not separately metered; no token usage or charge is inferred.' },
    detailAvailable: Object.keys(provider).length > 0,
  };
}

/** Read local server-generated metering only; never infer tokens from text. */
export function directAiUsage(callId: string, records: unknown[], kind: 'decision' | 'chat_fallback', expired = false): DirectAiUsage {
  const events = records.map(object).filter(event => event.callId === callId && event.kind === kind);
  return summarizeDirectAiUsage(events, kind, expired);
}

function summarizeDirectAiUsage(events: Json[], kind: 'decision' | 'chat_fallback', expired = false): DirectAiUsage {
  if (!events.length) return { requests: null, cost: null, status: kind === 'decision' && expired ? 'credential_expired' : 'not_metered', note: kind === 'decision' && expired ? 'Decisions is not connected: a separate capability check returned HTTP 401 / expired_secret_key. No per-call usage is available; neither probe cost nor a zero bill is assumed.' : 'No per-call usage record is available. Missing telemetry does not establish zero requests or zero cost.' };
  const estimates = events.map(event => number(event.estimatedUsd));
  const incomplete = estimates.some(value => value === null);
  return { requests: events.length, cost: null, status: 'observed', inputTokens: completeSum(events.map(event => number(object(event.usage).inputTokens))), outputTokens: completeSum(events.map(event => number(object(event.usage).outputTokens))), estimatedUsd: numericSum(estimates), failures: events.filter(event => event.ok === false).length, models: [...new Set(events.map(event => identifier(event.model)).filter((model): model is string => Boolean(model)))], pricingNote: incomplete ? 'Partial estimate: includes only requests with a recorded estimate. Unknown or failed-request billing is not assumed to be zero.' : 'Recorded token-pricing estimate in USD; actual provider billing may differ.', note: 'Observed API request records from InsForge and the private local mirror, deduplicated by event ID and separate from Bolna wallet cost. Estimates are not added to the Bolna total. Token totals remain unknown when any request lacks reported usage; see dashboard warnings for incomplete history.' };
}

export function unallocatedAiUsage(records: unknown[], savedCallIds: ReadonlySet<string>): NonNullable<CallDashboardResponse['unallocatedAiUsage']> {
  const events = records.map(object).filter(event => ['decision', 'chat_fallback'].includes(String(event.kind)) && (typeof event.callId !== 'string' || !savedCallIds.has(event.callId)));
  const estimates = events.map(event => number(event.estimatedUsd));
  const byKind = (kind: 'decision' | 'chat_fallback') => {
    const subset = events.filter(event => event.kind === kind);
    return subset.length ? summarizeDirectAiUsage(subset, kind) : { requests: 0, cost: null, failures: 0, estimatedUsd: null, status: 'not_metered' as const, note: 'No unallocated requests of this kind appear in the retained metering records. Actual provider billing is unknown.' };
  };
  return { requests: events.length, failures: events.filter(event => event.ok === false).length, estimatedUsd: numericSum(estimates), actualBill: null, pricingNote: estimates.some(value => value === null) ? 'Partial estimate: only known recorded USD estimates are summed. Unknown or failed-request billing is not treated as zero.' : 'Known recorded USD estimates only; actual provider billing is unknown.', note: 'Retained direct API records without a matching saved call, including probes or auxiliary requests. They are excluded from every per-call metric and from Bolna totals; no call identity is inferred.', decisions: byKind('decision'), chatFallback: byKind('chat_fallback') };
}

interface ProviderRecord { provider?: unknown; debug?: unknown; fetchedAt?: string }
function unwrap(value: unknown): Json {
  const record = object(value);
  if (Array.isArray(record.content)) for (const block of record.content) { const item = object(block); if (item.type === 'text' && typeof item.text === 'string') { try { const inner = object(JSON.parse(item.text)); if (inner.id || inner.execution_id) return inner; } catch { /* Non-JSON diagnostic text is not data. */ } } }
  return record;
}

export class CallDashboardData {
  private readonly records = new Map<string, ProviderRecord>();
  private initialized = false;
  private refreshedAt: string | null = null;
  private refreshing: Promise<void> | null = null;
  private warnings: string[] = [];
  private decisionsExpired = false;
  private readonly store: InsForgeStore;
  constructor(private readonly config: Config, private readonly privateDir = resolve('artifacts/private'), private readonly fetcher: typeof fetch = fetch,
    private readonly aiUsage: AiUsageReader = createAiUsageLedger(config, privateDir)) { this.store = new InsForgeStore(config); }

  private async initialize() {
    if (this.initialized) return;
    this.initialized = true;
    const files = await readdir(this.privateDir).catch(() => []);
    for (const name of files.filter(name => /(?:provider|debug)\.json$/.test(name)).sort()) {
      try {
        const raw = unwrap(JSON.parse(await readFile(resolve(this.privateDir, name), 'utf8')));
        const id = typeof raw.id === 'string' ? raw.id : typeof raw.execution_id === 'string' ? raw.execution_id : null;
        if (!id || !/^[a-f\d-]{36}$/i.test(id)) continue;
        if (name.endsWith('provider.json') && raw.agent_id !== this.config.bolnaAgentId) continue;
        const previous = this.records.get(id) || {};
        const key = name.endsWith('debug.json') ? 'debug' : 'provider';
        this.records.set(id, { ...previous, [key]: raw });
      } catch { /* Unsupported private fixtures are omitted, never forwarded. */ }
    }
  }
  private async providerGet(path: string): Promise<Json> {
    const response = await this.fetcher(`https://api.bolna.ai${path}`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { Authorization: `Bearer ${this.config.bolnaApiKey}`, Accept: 'application/json' } });
    if (!response.ok) throw new Error('Provider detail unavailable');
    return object(await response.json());
  }
  private async refresh(calls: CallRecord[]) {
    this.warnings = [];
    if (!this.config.bolnaApiKey) { this.warnings.push('Bolna access is not configured; showing available local records.'); return; }
    const pending = calls.filter(call => Boolean(call.executionId));
    let failures = 0, debugFailures = 0;
    // Small bounded concurrency; all requests are GETs and never dispatch calls.
    const workers = Array.from({ length: Math.min(3, pending.length) }, async () => {
      while (pending.length) {
        const call = pending.shift()!, executionId = call.executionId!;
        try {
          const provider = await this.providerGet(`/executions/${encodeURIComponent(executionId)}`);
          if (provider.id !== executionId || provider.agent_id !== this.config.bolnaAgentId) { failures++; continue; }
          const previous = this.records.get(executionId) || {};
          let debug = previous.debug;
          try { const freshDebug = await this.providerGet(`/executions/${encodeURIComponent(executionId)}/debug?include=logs`); if (Array.isArray(freshDebug.logs) && !object(freshDebug.unavailable).logs) debug = freshDebug; else debugFailures++; } catch { debugFailures++; }
          this.records.set(executionId, { provider, debug, fetchedAt: new Date().toISOString() });
        } catch { failures++; }
      }
    });
    await Promise.all(workers); this.refreshedAt = new Date().toISOString();
    if (failures) this.warnings.push(`${failures} provider record(s) could not be refreshed; existing observations are retained where available.`);
    if (debugFailures) this.warnings.push(`${debugFailures} debug log(s) were unavailable; request and latency metrics may rely on saved logs or remain unknown.`);
  }
  async get(refresh = false): Promise<CallDashboardResponse> {
    await this.initialize();
    try { const probe = object(JSON.parse(await readFile(resolve('artifacts/decisions-capability-check.json'), 'utf8'))); this.decisionsExpired = probe.httpStatus === 401 && probe.errorCode === 'expired_secret_key'; } catch { this.decisionsExpired = false; }
    const usageSnapshot = await this.aiUsage.read(refresh);
    const directRecords = usageSnapshot.records;
    const calls = await this.store.listCalls();
    if (refresh) {
      if (!this.refreshing) this.refreshing = this.refresh(calls).finally(() => { this.refreshing = null; });
      await this.refreshing;
    }
    const rows = calls.map(call => {
      const detail = call.executionId ? this.records.get(call.executionId) : undefined;
      const row = normalizeDashboardCall(call, detail?.provider, detail?.debug);
      row.decisionsUsage = directAiUsage(call.id, directRecords, 'decision', this.decisionsExpired);
      row.chatFallbackUsage = directAiUsage(call.id, directRecords, 'chat_fallback');
      return row;
    });
    const unallocated = unallocatedAiUsage(directRecords, new Set(calls.map(call => call.id)));
    const groups = new Map<string, { unit: string; currency: string | null; amount: number; calls: number }>();
    for (const row of rows) if (row.providerCost.amount !== null && row.providerCost.unit) {
      const key = `${row.providerCost.unit}:${row.providerCost.currency}`;
      const group = groups.get(key) || { unit: row.providerCost.unit, currency: row.providerCost.currency, amount: 0, calls: 0 };
      group.amount += row.providerCost.amount; group.calls++; groups.set(key, group);
    }
    return { generatedAt: new Date().toISOString(), refreshedAt: this.refreshedAt, refreshing: Boolean(this.refreshing), warnings: [...this.warnings, ...usageSnapshot.warnings, ...(unallocated.requests ? [`${unallocated.requests} direct AI request(s) are not linked to a saved call, including any probes or auxiliary requests. Per-call totals exclude them; see unallocated usage.`] : [])], calls: rows, unallocatedAiUsage: unallocated, totals: { reportedCostGroups: [...groups.values()].map(group => ({ ...group, amount: Number(group.amount.toFixed(6)) })), calls: rows.length, durationSeconds: rows.reduce((sum, row) => sum + (row.durationSeconds ?? 0), 0), unknownCostCalls: rows.filter(row => row.providerCost.amount === null).length, knownTokenCalls: rows.filter(row => row.llmUsage.totalTokens !== null).length } };
  }
}
