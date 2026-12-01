import { describe, expect, it } from 'vitest';
import { applyJobAction, createDemoJob } from '../server/domain.js';
import { buildWorkerState } from '../server/worker-decision.js';
import type { VoiceSnapshot } from '../server/voice-snapshot.js';

const now = '2026-11-21T09:05:30.000Z';
function snapshot(): VoiceSnapshot {
  const job = createDemoJob(now);
  job.arrivalTest = { mode: 'simulation', scenario: 'already_here', position: 'at_home' };
  return { call: { id: 'call', jobId: job.id, workerId: job.workerId, createdAt: now, status: 'ongoing', purpose: 'arrival' }, job,
    screen: { name: 'arrival', visible: true, seenAt: now, commandId: null, highlight: null, confidence: 'current', viewId: 'tab' }, events: [], observedAt: now };
}
function reached() {
  const input = snapshot();
  input.job = applyJobAction(input.job, { type: 'reached', location: { status: 'simulated', scenario: 'already_here', timestamp: now, distanceMeters: 0 } }, now);
  return input;
}
describe('deterministic voice decisions', () => {
  it('reproduces the live failure: saved arrival plus arrival page must never ask for Reached again', () => {
    const decision = buildWorkerState(reached());
    expect(decision.facts.arrivalSaved).toBe(true);
    expect(decision.facts.arrivalReplyHi).toContain('दोबारा');
    expect(decision.screen).toMatchObject({ name: 'arrival', displayed: true });
    expect(decision.nextStep).toMatchObject({ action: 'save_before_photo', screen: 'arrival' });
    expect(decision.doNotRepeat).toContain('confirm_arrival');
  });
  it('keeps saved arrival true when Safari is hidden, stale, ambiguous or unreported', () => {
    for (const confidence of ['hidden', 'stale', 'ambiguous', 'unreported'] as const) {
      const input = reached(); input.screen.confidence = confidence;
      if (confidence === 'hidden') input.screen.visible = false;
      if (confidence === 'stale') input.screen.seenAt = '2026-11-21T08:00:00Z';
      const decision = buildWorkerState(input);
      expect(decision.screen.displayed).toBe(false); expect(decision.screen.name).toBeNull();
      expect(decision.facts.arrivalSaved).toBe(true); expect(decision.nextStep.action).toBe('save_before_photo');
    }
  });
  it('describes the covering photo sheet rather than claiming an unobscured arrival page', () => {
    const input = reached(); input.screen.overlay = 'before_photo';
    const decision = buildWorkerState(input);
    expect(decision.screen.replyHi).toContain('पैनल');
    expect(decision.screen.overlay).toBe('before_photo');
    input.screen.overlay = 'other'; expect(buildWorkerState(input).screen.replyHi).toContain('अन्य');
  });
  it('does not infer saved photos or arrival from device observations', () => {
    const input = snapshot(); input.events = [{ id: 'device', source: 'device', action: 'arrival', outcome: 'response_received', recordedAt: now }, { id: 'selected', source: 'device', action: 'photo_selection', outcome: 'selected', step: 'before', recordedAt: now }];
    const decision = buildWorkerState(input);
    expect(decision.facts.arrivalSaved).toBe(false); expect(decision.job.photosSaved.before).toBe(false);
    expect(decision.nextStep.action).toBe('confirm_arrival');
  });
  it('skips previously saved photo and code checks and preserves the explicit worker finish requirement', () => {
    const input = reached();
    input.job = applyJobAction(input.job, { type: 'photo', step: 'before', photoUrl: '/private-photo', uploadedAt: now }, now);
    expect(buildWorkerState(input).nextStep.action).toBe('verify_customer_code');
    input.job = applyJobAction(input.job, { type: 'verify_code' }, now);
    expect(buildWorkerState(input).nextStep.action).toBe('start_cleaning');
    input.job.status = 'payment_confirmed'; input.job.paymentConfirmedAt = now;
    const decision = buildWorkerState(input);
    expect(decision.nextStep.action).toBe('worker_finish'); expect(decision.job.completed).toBe(false);
    expect(JSON.stringify(decision)).not.toContain('/private-photo');
    expect(JSON.stringify(decision)).not.toContain('latitude');
  });
  it('does not advance a paused job or infer payout from completion', () => {
    const input = reached(); input.job.issue = { type: 'technical', description: 'PRIVATE NOTE', createdAt: now };
    expect(buildWorkerState(input).nextStep.action).toBe('resolve_issue');
    expect(JSON.stringify(buildWorkerState(input))).not.toContain('PRIVATE NOTE');
    input.job.issue = null; input.job.status = 'completed';
    expect(buildWorkerState(input).nextStep.instructionHi).toContain('बैंक में भुगतान अभी बाकी');
  });
  it('guides the worker to show the bill without requiring a help call after both photos', () => {
    const input = reached(); input.job.status = 'in_progress';
    for (const step of input.job.steps) { step.status = 'uploaded'; step.photoUrl = `/api/photos/${step.id}`; step.uploadedAt = now; }
    const next = buildWorkerState(input).nextStep;
    expect(next.action).toBe('request_payment_help'); expect(next.highlight).toBe('request_payment_help');
    expect(next.instructionHi).toContain('बिल दिखाएँ'); expect(next.instructionHi).toContain('कॉल की ज़रूरत नहीं');
  });
});
