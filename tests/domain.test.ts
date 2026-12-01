import { describe, expect, it } from 'vitest';
import { applyJobAction, createDemoJob, validateImage, validateLocation } from '../server/domain.js';

const location = { latitude: 12, longitude: 77, accuracy: 20, timestamp: '2026-11-15T00:00:00Z', status: 'captured' as const };
const photo = (step: 'before' | 'sweeping' | 'mopping') => ({ type: 'photo' as const, step, photoUrl: `/api/photos/${step}`, uploadedAt: '2026-11-15T00:00:00Z' });
function arrived() { return applyJobAction(createDemoJob(), { type: 'reached', location }); }
function cleaning() {
  let job = arrived();
  job = applyJobAction(job, { type: 'verify_code' });
  job = applyJobAction(job, photo('before'));
  return applyJobAction(job, { type: 'start' });
}

describe('job business rules', () => {
  it('does not start without location, code and saved before photo', () => {
    expect(() => applyJobAction(createDemoJob(), { type: 'start' })).toThrow();
    expect(() => applyJobAction(arrived(), { type: 'start' })).toThrow('arrival checks');
    const verified = applyJobAction(arrived(), { type: 'verify_code' });
    expect(() => applyJobAction(verified, { type: 'start' })).toThrow('arrival checks');
  });
  it('requires sweeping evidence before the mopping checkpoint', () => {
    expect(() => applyJobAction(cleaning(), photo('mopping'))).toThrow('sweeping photo');
  });
  it('cannot invoice or finish with incomplete work or missing payment', () => {
    expect(() => applyJobAction(cleaning(), { type: 'prepare_payment' })).toThrow('photos');
    expect(() => applyJobAction(cleaning(), { type: 'worker_finish' })).toThrow();
  });
  it('runs the complete guarded workflow and repeat finish remains unchanged', () => {
    let job = cleaning();
    job = applyJobAction(job, photo('sweeping'));
    job = applyJobAction(job, photo('mopping'));
    job = applyJobAction(job, { type: 'prepare_payment' });
    expect(job.invoiceId).toBe('INV-J-101');
    expect(() => applyJobAction(job, { type: 'worker_finish' })).toThrow();
    job = applyJobAction(job, { type: 'confirm_payment' });
    job = applyJobAction(job, { type: 'worker_finish' });
    expect(job.status).toBe('completed');
    expect(applyJobAction(job, { type: 'worker_finish' })).toEqual(job);
    expect(() => applyJobAction(job, { type: 'reached', location })).toThrow();
  });
  it('preserves saved evidence but rejects new photos while work is paused', () => {
    const saved = applyJobAction(cleaning(), photo('sweeping'));
    const paused = applyJobAction(saved, { type: 'issue', issueType: 'unsafe', description: 'Broken glass on the floor' });
    expect(() => applyJobAction(paused, photo('mopping'))).toThrow('Resolve');
    expect(paused.steps.find(step => step.id === 'sweeping')?.photoUrl).toBe('/api/photos/sweeping');
    const resumed = applyJobAction(paused, { type: 'clear_issue' });
    expect(applyJobAction(resumed, photo('mopping')).steps.find(step => step.id === 'mopping')?.status).toBe('uploaded');
  });
  it('preserves work while an issue blocks payment', () => {
    let job = applyJobAction(cleaning(), photo('sweeping'));
    job = applyJobAction(job, photo('mopping'));
    job = applyJobAction(job, { type: 'issue', issueType: 'unsafe', description: 'Broken glass at the doorway' });
    expect(() => applyJobAction(job, { type: 'prepare_payment' })).toThrow('Resolve');
    const resumed = applyJobAction(job, { type: 'clear_issue' });
    expect(applyJobAction(resumed, { type: 'prepare_payment' }).status).toBe('awaiting_payment');
  });
});

describe('evidence validation', () => {
  it('rejects missing, non-finite and impossible coordinates', () => {
    for (const input of [null, {}, { latitude: 91, longitude: 2, accuracy: 3 }, { latitude: NaN, longitude: 2, accuracy: 3 }, { latitude: 1, longitude: 2, accuracy: -1 }]) {
      expect(() => validateLocation(input)).toThrow();
    }
    expect(validateLocation(location).status).toBe('captured');
  });
  it('does not trust a claimed image MIME type for non-image data', () => {
    expect(() => validateImage(Buffer.from('not a valid photo file'), 'image/jpeg')).toThrow();
    expect(() => validateImage(Buffer.alloc(13 * 1024 * 1024), 'image/jpeg')).toThrow();
  });
  it('accepts supported byte signatures with missing or generic native-picker MIME and canonicalizes types', () => {
    const samples = [
      { bytes: Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1]), mimeType: 'image/jpeg', extension: 'jpg' },
      { bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/naAAAAAASUVORK5CYII=', 'base64'), mimeType: 'image/png', extension: 'png' },
      { bytes: Buffer.from('RIFF0000WEBPVP8 '), mimeType: 'image/webp', extension: 'webp' },
      { bytes: Buffer.from([0, 0, 0, 24, ...Buffer.from('ftypheic'), 0, 0, 0, 0, ...Buffer.from('heicmif1')]), mimeType: 'image/heic', extension: 'heic' },
    ];
    for (const sample of samples) for (const declared of ['', 'application/octet-stream', sample.mimeType]) {
      expect(validateImage(sample.bytes, declared)).toEqual({mimeType: sample.mimeType, extension: sample.extension});
    }
    expect(validateImage(samples[0]!.bytes, 'image/jpg').mimeType).toBe('image/jpeg');
  });
  it('rejects contradictory image labels, empty files and disguised generic payloads', () => {
    const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1]);
    expect(() => validateImage(jpeg, 'image/png')).toThrow('Choose a JPEG');
    expect(() => validateImage(jpeg, 'text/html')).toThrow();
    expect(() => validateImage(Buffer.alloc(0), 'image/jpeg')).toThrow('could not be read');
    expect(() => validateImage(Buffer.from('<html>not an image</html>'), 'application/octet-stream')).toThrow();
  });
});

it('keeps one problem receipt across a retry and protects the existing report', () => {
  const reason = { type: 'issue' as const, issueType: 'missing_equipment', description: 'पोछा नहीं है' };
  const saved = applyJobAction(cleaning(), reason, '2026-11-22T10:00:00Z');
  expect(() => applyJobAction(saved, { type: 'verify_code' })).toThrow('reported issue');
  expect(applyJobAction(saved, reason, '2026-11-22T10:01:00Z')).toEqual(saved);
  expect(() => applyJobAction(saved, { type: 'issue', issueType: 'customer_unavailable', description: 'ग्राहक नहीं मिले' })).toThrow('already saved');
});
