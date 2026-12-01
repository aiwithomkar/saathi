import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const acceptedSchema = z.object({
  callId: z.string().uuid(), executionId: z.string().uuid(), agentId: z.string().uuid(),
  jobId: z.string(), workerId: z.string(), acceptedAt: z.string(),
});
export type AcceptedCall = z.infer<typeof acceptedSchema>;
export interface CallJournal {
  save(record: AcceptedCall): void | Promise<void>;
  get(callId: string): AcceptedCall | null;
  recover?(callId: string): Promise<AcceptedCall | null>;
  remove(callId: string): void | Promise<void>;
}

// A recovery log for the narrow interval after Bolna accepts a call and before
// its execution ID reaches InsForge. This never authorizes a new dispatch.
export class FileCallJournal implements CallJournal {
  constructor(private readonly directory = resolve('artifacts/private/call-dispatches')) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  private path(callId: string) { return resolve(this.directory, `${z.string().uuid().parse(callId)}.json`); }
  save(record: AcceptedCall): void {
    const safe = acceptedSchema.parse(record);
    const temporary = `${this.path(safe.callId)}.${randomUUID()}.tmp`;
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(safe)); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temporary, this.path(safe.callId));
    const directoryFd = openSync(this.directory, 'r');
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  }
  get(callId: string): AcceptedCall | null {
    const path = this.path(callId);
    return existsSync(path) ? acceptedSchema.parse(JSON.parse(readFileSync(path, 'utf8'))) : null;
  }
  remove(callId: string): void { const path = this.path(callId); if (existsSync(path)) unlinkSync(path); }
}
