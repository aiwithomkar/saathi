import { createAdminClient, type InsForgeClient } from '@insforge/sdk';
import { createHash, randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { loadConfig, type Config } from './config.js';

export interface AiUsageEvent {
  eventId?: string;
  kind: 'decision' | 'chat_fallback'; at: string; callId?: string; requestId?: string;
  model: string; latencyMs: number; httpStatus: number | null; ok: boolean; errorCode?: string;
  usage?: { inputTokens: number | null; outputTokens: number | null; cachedInputTokens: number | null; cacheWriteTokens: number | null };
  estimatedUsd?: number | null; pricingNote?: string;
}
export interface SavedAiUsageEvent extends AiUsageEvent { eventId: string }
export interface AiUsageSnapshot { records: SavedAiUsageEvent[]; warnings: string[] }
export interface AiUsageReader { read(force?: boolean): Promise<AiUsageSnapshot> }
export interface AiUsageBackend {
  insert(events: SavedAiUsageEvent[]): Promise<void>;
  list(): Promise<{ records: SavedAiUsageEvent[]; truncated: boolean }>;
}

const count = z.number().int().min(0).max(2_147_483_647);
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9./:_-]*$/);
const eventSchema = z.object({
  eventId: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  kind: z.enum(['decision', 'chat_fallback']), at: z.iso.datetime({ offset: true }),
  callId: z.string().uuid().optional(), requestId: identifier.max(150).optional(),
  model: identifier.max(150), latencyMs: count, httpStatus: z.number().int().min(100).max(599).nullable(),
  ok: z.boolean(), errorCode: identifier.max(100).optional(),
  usage: z.object({ inputTokens: count.nullable(), outputTokens: count.nullable(), cachedInputTokens: count.nullable(), cacheWriteTokens: count.nullable() }).optional(),
  estimatedUsd: z.number().finite().nonnegative().nullable().optional(), pricingNote: z.string().max(500).optional(),
});
const WINDOW = 2000;

/** Strip unknown fields, including prompts, secrets and provider response bodies.
 * Canonical hashes also identify old JSONL records that predate event IDs. */
export function normalizeAiUsage(value: unknown): SavedAiUsageEvent {
  const parsed = eventSchema.parse(value);
  const event: AiUsageEvent = {
    kind: parsed.kind, at: new Date(parsed.at).toISOString(),
    ...(parsed.callId ? { callId: parsed.callId } : {}), ...(parsed.requestId ? { requestId: parsed.requestId } : {}),
    model: parsed.model, latencyMs: parsed.latencyMs, httpStatus: parsed.httpStatus, ok: parsed.ok,
    ...(parsed.errorCode ? { errorCode: parsed.errorCode } : {}),
    usage: { inputTokens: parsed.usage?.inputTokens ?? null, outputTokens: parsed.usage?.outputTokens ?? null,
      cachedInputTokens: parsed.usage?.cachedInputTokens ?? null, cacheWriteTokens: parsed.usage?.cacheWriteTokens ?? null },
    estimatedUsd: parsed.estimatedUsd ?? null, ...(parsed.pricingNote ? { pricingNote: parsed.pricingNote } : {}),
  };
  return { eventId: parsed.eventId ?? createHash('sha256').update(JSON.stringify(event)).digest('hex'), ...event };
}

interface UsageRow {
  event_id: string; kind: AiUsageEvent['kind']; occurred_at: string; call_id: string | null; request_id: string | null;
  model: string; latency_ms: number; http_status: number | null; ok: boolean; error_code: string | null;
  input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null; cache_write_tokens: number | null;
  estimated_usd: number | string | null; pricing_note: string | null;
}
function toRow(event: SavedAiUsageEvent): UsageRow {
  return { event_id: event.eventId, kind: event.kind, occurred_at: event.at, call_id: event.callId ?? null, request_id: event.requestId ?? null,
    model: event.model, latency_ms: event.latencyMs, http_status: event.httpStatus, ok: event.ok, error_code: event.errorCode ?? null,
    input_tokens: event.usage?.inputTokens ?? null, output_tokens: event.usage?.outputTokens ?? null,
    cached_input_tokens: event.usage?.cachedInputTokens ?? null, cache_write_tokens: event.usage?.cacheWriteTokens ?? null,
    estimated_usd: event.estimatedUsd ?? null, pricing_note: event.pricingNote ?? null };
}
function fromRow(row: UsageRow): SavedAiUsageEvent {
  const event = normalizeAiUsage({ eventId: row.event_id, kind: row.kind, at: row.occurred_at, callId: row.call_id ?? undefined, requestId: row.request_id ?? undefined,
    model: row.model, latencyMs: row.latency_ms, httpStatus: row.http_status, ok: row.ok, errorCode: row.error_code ?? undefined,
    usage: { inputTokens: row.input_tokens, outputTokens: row.output_tokens, cachedInputTokens: row.cached_input_tokens, cacheWriteTokens: row.cache_write_tokens },
    estimatedUsd: row.estimated_usd === null ? null : Number(row.estimated_usd), pricingNote: row.pricing_note ?? undefined });
  return event;
}

export class InsForgeAiUsageBackend implements AiUsageBackend {
  private readonly client: InsForgeClient;
  constructor(config: Pick<Config, 'insforgeUrl' | 'insforgeApiKey'>) {
    this.client = createAdminClient({ baseUrl: config.insforgeUrl, apiKey: config.insforgeApiKey });
  }
  async insert(events: SavedAiUsageEvent[]): Promise<void> {
    for (let offset = 0; offset < events.length; offset += 250) {
      // INSERT ... ON CONFLICT DO NOTHING. No update privilege or overwrite.
      const { error } = await this.client.database.from('saathi_ai_usage')
        .upsert(events.slice(offset, offset + 250).map(toRow), { onConflict: 'event_id', ignoreDuplicates: true })
        .abortSignal(AbortSignal.timeout(4000));
      if (error) throw new Error('Durable AI usage could not be saved.');
    }
  }
  async list(): Promise<{ records: SavedAiUsageEvent[]; truncated: boolean }> {
    const { data, error } = await this.client.database.from('saathi_ai_usage')
      .select('event_id,kind,occurred_at,call_id,request_id,model,latency_ms,http_status,ok,error_code,input_tokens,output_tokens,cached_input_tokens,cache_write_tokens,estimated_usd,pricing_note')
      .order('occurred_at', { ascending: false }).order('event_id', { ascending: true }).limit(WINDOW + 1)
      .abortSignal(AbortSignal.timeout(4000));
    if (error) throw new Error('Durable AI usage could not be loaded.');
    const rows = data as UsageRow[];
    return { records: rows.slice(0, WINDOW).map(fromRow), truncated: rows.length > WINDOW };
  }
}

export function mergeAiUsage(...sources: SavedAiUsageEvent[][]): SavedAiUsageEvent[] {
  const records = new Map<string, SavedAiUsageEvent>();
  for (const source of sources) for (const event of source) records.set(event.eventId, event);
  return [...records.values()].sort((a, b) => a.at.localeCompare(b.at) || a.eventId.localeCompare(b.eventId));
}

/** The private file is a recoverable local mirror, never a silent DB substitute. */
export class AiUsageLedger implements AiUsageReader {
  private readonly synced = new Set<string>();
  private readonly pending = new Map<string, SavedAiUsageEvent>();
  private syncing: Promise<boolean> | null = null;
  private cached: SavedAiUsageEvent[] = [];
  private cacheTruncated = false;
  private lastRead = 0;
  private lastReadFailed = false;
  constructor(private readonly backend: AiUsageBackend | null, private readonly file = resolve('artifacts/private/ai-usage.jsonl')) {}

  private async local(): Promise<AiUsageSnapshot> {
    let lines: string[];
    try { lines = (await readFile(this.file, 'utf8')).split('\n').filter(line => line.trim()); }
    catch (error) {
      return { records: [], warnings: (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : ['The private local AI usage mirror could not be read.'] };
    }
    const records: SavedAiUsageEvent[] = []; let invalid = 0;
    for (const line of lines.slice(-WINDOW)) {
      try { records.push(normalizeAiUsage(JSON.parse(line))); } catch { invalid++; }
    }
    return { records: mergeAiUsage(records), warnings: [
      ...(lines.length > WINDOW ? ['Local AI usage is limited to the latest 2,000 ledger entries; older local-only observations may be absent.'] : []),
      ...(invalid ? [`${invalid} malformed local AI usage record(s) were omitted; totals may be incomplete.`] : []),
    ] };
  }
  private sync(events: SavedAiUsageEvent[]): Promise<boolean> {
    for (const event of events) if (!this.synced.has(event.eventId)) this.pending.set(event.eventId, event);
    if (!this.backend) return Promise.resolve(false);
    if (this.syncing) return this.syncing;
    this.syncing = (async () => {
      while (this.pending.size) {
        const batch = [...this.pending.values()];
        try { await this.backend!.insert(batch); }
        catch { console.error('AI usage is local only; durable sync is pending.'); return false; }
        for (const event of batch) { this.synced.add(event.eventId); this.pending.delete(event.eventId); }
      }
      return true;
    })().finally(() => { this.syncing = null; });
    return this.syncing;
  }
  async flush(): Promise<void> {
    if (!(await this.sync([...this.pending.values()])) && this.pending.size) throw new Error('Some AI usage is still pending durable sync.');
  }
  async record(value: AiUsageEvent): Promise<void> {
    // New observations need distinct IDs even if their timestamp/counters match.
    // Legacy files without an ID still use the stable canonical hash on replay.
    const event = normalizeAiUsage({ ...value, eventId: value.eventId ?? randomBytes(32).toString('hex') }); let savedLocally = false;
    try {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await appendFile(this.file, `${JSON.stringify(event)}\n`, { mode: 0o600 }); savedLocally = true;
    } catch { /* Still try the durable store when the local disk is unavailable. */ }
    const local = await this.local();
    const saving = this.sync(mergeAiUsage(local.records, [event]));
    // Local persistence is awaited; cloud telemetry must not stall a spoken answer.
    // If disk persistence failed, require the cloud write before claiming success.
    if (!savedLocally && !(await saving)) throw new Error('AI usage could not be saved.');
    if (!this.backend && savedLocally) console.error('AI usage is local only; durable sync is not configured.');
  }
  async read(force = false): Promise<AiUsageSnapshot> {
    const local = await this.local();
    const synced = await this.sync(local.records);
    if (this.backend && (force || !this.lastRead || Date.now() - this.lastRead > 15_000)) {
      this.lastRead = Date.now();
      try {
        const remote = await this.backend.list(); this.cached = remote.records; this.cacheTruncated = remote.truncated; this.lastReadFailed = false;
      } catch { this.lastReadFailed = true; }
    }
    return { records: mergeAiUsage(local.records, this.cached), warnings: [...local.warnings,
      ...(!this.backend || this.lastReadFailed ? ['Durable AI usage is unavailable. Showing available local/cached observations; hosted requests may be missing.'] : []),
      ...(!synced && local.records.length ? ['Some local AI usage records are not confirmed in InsForge; they are shown once and will be retried.'] : []),
      ...(this.cacheTruncated ? ['Durable AI usage is limited to the latest 2,000 requests; displayed totals are a partial history.'] : []),
    ] };
  }
}

let defaultLedger: AiUsageLedger | undefined;
export function createAiUsageLedger(config: Pick<Config, 'insforgeUrl' | 'insforgeApiKey'>, privateDir = resolve('artifacts/private')) {
  return new AiUsageLedger(config.insforgeUrl && config.insforgeApiKey ? new InsForgeAiUsageBackend(config) : null, resolve(privateDir, 'ai-usage.jsonl'));
}
export async function recordAiUsage(event: AiUsageEvent): Promise<void> {
  defaultLedger ??= createAiUsageLedger(loadConfig());
  await defaultLedger.record(event);
}
export async function flushAiUsage(): Promise<void> { await defaultLedger?.flush(); }
