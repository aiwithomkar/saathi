import { createAdminClient } from '@insforge/sdk';
import { z } from 'zod';
import type { Config } from './config.js';
import { acceptedSchema, FileCallJournal, type AcceptedCall, type CallJournal } from './call-journal.js';

interface StorageError { statusCode?: number }
export interface RecoveryBucket {
  upload(key: string, file: File): Promise<{ data: { key: string; url: string } | null; error: StorageError | null }>;
  download(key: string): Promise<{ data: Blob | null; error: StorageError | null }>;
  remove(key: string): Promise<{ error: StorageError | null }>;
}

/** Private durable recovery across container replacement, independent of the
 * main Postgres execution-ID write. A failure never permits a second dispatch. */
export class StorageCallJournal implements CallJournal {
  constructor(private readonly bucket: RecoveryBucket, private readonly local: CallJournal = new FileCallJournal()) {}
  private key(id: string) { return `accepted/${z.string().uuid().parse(id)}.json`; }
  get(id: string) { return this.local.get(id); }
  async save(record: AcceptedCall) {
    const safe = acceptedSchema.parse(record);
    await this.local.save(safe);
    const key = this.key(safe.callId);
    const result = await this.bucket.upload(key, new File([JSON.stringify(safe)], `${safe.callId}.json`, { type: 'application/json' }));
    if (result.error || result.data?.key !== key || !result.data.url) throw new Error('Durable call recovery write failed.');
  }
  async recover(id: string): Promise<AcceptedCall | null> {
    const cached = this.get(id);
    if (cached) return cached;
    const result = await this.bucket.download(this.key(id));
    if (result.error?.statusCode === 404) return null;
    if (result.error || !result.data) throw new Error('Durable call recovery is unavailable.');
    const record = acceptedSchema.parse(JSON.parse(await result.data.text()));
    if (record.callId !== id) throw new Error('Durable call recovery identity mismatch.');
    await this.local.save(record);
    return record;
  }
  async remove(id: string) {
    const result = await this.bucket.remove(this.key(id));
    if (result.error && result.error.statusCode !== 404) throw new Error('Durable call recovery cleanup is pending.');
    await this.local.remove(id);
  }
}

export function createStorageCallJournal(config: Pick<Config, 'insforgeUrl' | 'insforgeApiKey'>) {
  const client = createAdminClient({ baseUrl: config.insforgeUrl, apiKey: config.insforgeApiKey });
  return new StorageCallJournal(client.storage.from('saathi-call-recovery'));
}
