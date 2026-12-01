import { describe, expect, it } from 'vitest';
import { AppError, applyJobAction, createDemoJob, distanceMeters, evaluateArrival, validateFreshLocation } from '../server/domain.js';
import type { Job } from '../shared/types.js';

const now = Date.parse('2026-11-21T10:00:00.000Z');
const sample = (overrides: Record<string, unknown> = {}) => ({ latitude: 0.01, longitude: 0.02, accuracy: 10, capturedAt: new Date(now).toISOString(), ...overrides });
function errorCode(run: () => unknown) { try { run(); return 'no_error'; } catch (error) { expect(error).toBeInstanceOf(AppError); return (error as AppError).code; } }
function simulated(scenario: 'already_here' | 'travel'): Job {
  return applyJobAction(createDemoJob('2026-11-20T10:00:00.000Z'), { type: 'reset', arrivalTest: { mode: 'simulation', scenario, position: scenario === 'travel' ? 'away' : 'at_home' } }, new Date(now).toISOString());
}

describe('explicit simulated arrival', () => {
  it('accepts the already-here case without fabricating GPS coordinates', () => {
    const job = simulated('already_here');
    const evidence = evaluateArrival(job, {}, true, now);
    expect(evidence).toEqual({ status: 'simulated', scenario: 'already_here', timestamp: new Date(now).toISOString(), distanceMeters: 0 });
    expect(job.location).toBeNull(); expect(job.status).toBe('assigned');
    const arrived = applyJobAction(job, { type: 'reached', location: evidence });
    expect(arrived.status).toBe('arrival_pending'); expect(arrived.codeVerified).toBe(false);
    expect(() => applyJobAction(arrived, { type: 'start' })).toThrow('arrival checks');
  });
  it('rejects travel while away; moving to the home does not itself confirm arrival', () => {
    const job = simulated('travel'); const original = structuredClone(job);
    expect(errorCode(() => evaluateArrival(job, {}, true, now))).toBe('outside_destination');
    expect(job).toEqual(original);
    const atHome = applyJobAction(job, { type: 'demo_position', position: 'at_home' });
    expect(atHome.status).toBe('assigned'); expect(atHome.location).toBeNull();
    expect(evaluateArrival(atHome, {}, true, now).status).toBe('simulated');
  });
  it('blocks simulated arrival when the demo flag is off', () => {
    expect(errorCode(() => evaluateArrival(simulated('already_here'), sample(), false, now))).toBe('demo_disabled');
  });
  it('only moves a travel simulation before arrival and while not paused', () => {
    const travel = simulated('travel');
    for (const job of [simulated('already_here'), createDemoJob(), { ...travel, status: 'arrival_pending' as const }, { ...travel, issue: { type: 'unsafe', description: 'Pause', createdAt: new Date(now).toISOString() } }]) {
      expect(() => applyJobAction(job, { type: 'demo_position', position: 'at_home' })).toThrow();
    }
  });
  it('generic reset preserves the scenario, restores its initial position and clears progress', () => {
    let job = applyJobAction(simulated('travel'), { type: 'demo_position', position: 'at_home' });
    job = applyJobAction(job, { type: 'reached', location: evaluateArrival(job, {}, true, now) });
    const reset = applyJobAction(job, { type: 'reset' }, new Date(now).toISOString());
    expect(reset.arrivalTest).toEqual({ mode: 'simulation', scenario: 'travel', position: 'away' });
    expect(reset.location).toBeNull(); expect(reset.status).toBe('assigned'); expect(reset.assignedAt).not.toBe(job.assignedAt);
    expect(applyJobAction(simulated('already_here'), { type: 'reset' }).arrivalTest).toEqual({ mode: 'simulation', scenario: 'already_here', position: 'at_home' });
  });
});

describe('conservative real GPS arrival', () => {
  it('measures physical distance and only accepts confidently inside the saved area', () => {
    const job = createDemoJob(); job.arrivalTest = { mode: 'gps', radiusMeters: 150, destinationAccuracyMeters: 10 };
    expect(distanceMeters(job, job)).toBe(0);
    expect(distanceMeters({ latitude: 0, longitude: 0 }, { latitude: 1, longitude: 0 })).toBeCloseTo(111194.93, 1);
    expect(evaluateArrival(job, sample(), false, now)).toMatchObject({ status: 'captured', distanceMeters: 0, radiusMeters: 150 });
    expect(errorCode(() => evaluateArrival(job, sample({ latitude: job.latitude + 0.01 }), false, now))).toBe('outside_destination');
    expect(errorCode(() => evaluateArrival(job, sample({ latitude: job.latitude + 0.0013 }), false, now))).toBe('location_uncertain');
  });
  it('includes destination uncertainty and never treats legacy jobs as globally arrived', () => {
    const job = createDemoJob();
    expect(errorCode(() => evaluateArrival(job, sample({ latitude: 0, longitude: 0 }), true, now))).toBe('outside_destination');
    job.arrivalTest = { mode: 'gps', radiusMeters: 150, destinationAccuracyMeters: 75 };
    expect(errorCode(() => evaluateArrival(job, sample({ latitude: job.latitude + 0.0008, accuracy: 5 }), true, now))).toBe('location_uncertain');
  });
  it('rejects inaccurate, stale, future, malformed and missing browser samples', () => {
    for (const [patch, code] of [
      [{ accuracy: 76 }, 'location_accuracy_poor'],
      [{ capturedAt: new Date(now - 60_001).toISOString() }, 'location_stale'],
      [{ capturedAt: new Date(now + 15_001).toISOString() }, 'location_stale'],
      [{ capturedAt: 'not-a-date' }, 'invalid_location'],
      [{ capturedAt: undefined }, 'invalid_location'],
      [{ latitude: 91 }, 'invalid_location'],
      [{ longitude: Number.POSITIVE_INFINITY }, 'invalid_location'],
    ] as const) expect(errorCode(() => validateFreshLocation(sample(patch), now))).toBe(code);
  });
  it('saves a chosen GPS destination across generic reset without saving arrival', () => {
    const destination = validateFreshLocation(sample({ latitude: 20, longitude: 70, accuracy: 12 }), now);
    const job = applyJobAction(simulated('travel'), { type: 'reset', arrivalTest: { mode: 'gps', radiusMeters: 150, destinationAccuracyMeters: 12 }, destination });
    const reset = applyJobAction(job, { type: 'reset' });
    expect(reset.latitude).toBe(20); expect(reset.longitude).toBe(70);
    expect(reset.arrivalTest).toEqual(job.arrivalTest); expect(reset.address).toBe('Your chosen demo home');
    expect(reset.location).toBeNull(); expect(reset.status).toBe('assigned');
  });
});
