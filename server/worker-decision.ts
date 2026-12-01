import type { ScreenName, StepId } from '../shared/types.js';
import { getWorkerNextStep, hasSavedPhoto } from '../shared/workerNextStep.js';
import type { VoiceSnapshot } from './voice-snapshot.js';

const screenLabels: Record<ScreenName, string> = {
  job: 'काम की जानकारी', arrival: 'काम शुरू करने से पहले की जाँच', cleaning: 'सफ़ाई के चरण',
  payment: 'भुगतान और काम पूरा करना', calls: 'बातचीत', earnings: 'कमाई',
};
const overlayLabels: Record<string, string> = {
  before_photo: 'सफ़ाई से पहले की तस्वीर', sweeping_photo: 'झाड़ू के बाद की तस्वीर',
  mopping_photo: 'पोछे के बाद की तस्वीर', profile: 'प्रोफ़ाइल', guide: 'साथी का इस्तेमाल',
  issue: 'समस्या बताना', demo: 'डेमो का विकल्प', other: 'अन्य',
};

/** Rules determine facts and the next permissible action; the LLM only phrases them. */
export function buildWorkerState(snapshot: VoiceSnapshot) {
  const { job, screen } = snapshot;
  const saved = Object.fromEntries((['before', 'sweeping', 'mopping'] as const).map(step => [step, hasSavedPhoto(job, step)])) as Record<StepId, boolean>;
  const arrivalSaved = Boolean(job.location);
  const simulation = job.arrivalTest?.mode === 'simulation';
  const next = getWorkerNextStep(job);

  const seenAge = screen.seenAt ? Date.parse(snapshot.observedAt) - Date.parse(screen.seenAt) : Infinity;
  const fresh = Number.isFinite(seenAge) && seenAge >= -2000 && seenAge < 20_000;
  const screenExtra = screen as typeof screen & { confidence?: string; overlay?: string | null; viewId?: string | null };
  const current = fresh && screen.visible && (!screenExtra.confidence || screenExtra.confidence === 'current');
  const overlay = screenExtra.overlay && overlayLabels[screenExtra.overlay] ? screenExtra.overlay : null;
  const screenReplyHi = current
    ? overlay ? `अभी ${overlayLabels[overlay]} वाला पैनल खुला है।` : `अभी ऐप में ${screenLabels[screen.name]} वाला पन्ना खुला है।`
    : screenExtra.confidence === 'ambiguous' ? 'एक से ज़्यादा खुले पन्नों से संकेत मिल रहे हैं, इसलिए आपका वर्तमान पन्ना पक्का नहीं बता सकती। काम वाला सफ़ारी पन्ना सामने रखिए।'
      : 'अभी आपके खुले पन्ने की ताज़ा पुष्टि नहीं है। काम वाला सफ़ारी पन्ना सामने लाइए।';
  const arrivalReplyHi = arrivalSaved
    ? simulation ? 'डेमो में आपका पहुँचना पहले से दर्ज है। दोबारा पहुँचने वाला बटन दबाने की ज़रूरत नहीं है।' : 'आपके पहुँचने की जाँच पहले से सुरक्षित है। दोबारा पहुँचने वाला बटन दबाने की ज़रूरत नहीं है।'
    : 'पहुँचने की पुष्टि अभी सुरक्षित नहीं हुई है।';
  return {
    callId: snapshot.call.id,
    observedAt: snapshot.observedAt, jobVersion: job.version,
    job: { id: job.id, title: job.title, status: job.status, durationMinutes: job.durationMinutes, bill: job.bill, earnings: job.earnings,
      address: job.address, landmark: job.landmark, arrivalTest: job.arrivalTest || null, arrivalSaved,
      arrivalEvidence: job.location?.status || null, codeVerified: job.codeVerified, photosSaved: saved,
      paymentConfirmed: Boolean(job.paymentConfirmedAt), completed: job.status === 'completed', paused: Boolean(job.issue) },
    screen: { name: current ? screen.name : null, lastReportedName: screen.name, labelHi: current ? screenLabels[screen.name] : null,
      displayed: current, fresh, visible: screen.visible, seenAt: screen.seenAt,
      confidence: screenExtra.confidence || (current ? 'current' : fresh ? 'hidden' : 'stale'), overlay: current ? overlay : null, replyHi: screenReplyHi },
    facts: { arrivalSaved, arrivalReplyHi, codeReplyHi: job.codeVerified ? 'ग्राहक की संख्या सही पाई गई है।' : 'ग्राहक की संख्या की पुष्टि अभी बाकी है।' },
    nextStep: next,
    doNotRepeat: [...(arrivalSaved ? ['confirm_arrival'] : []), ...(job.codeVerified ? ['verify_customer_code'] : []), ...Object.entries(saved).filter(([, done]) => done).map(([step]) => `save_${step}_photo`)],
    recentActions: snapshot.events.slice(0, 12).map(event => ({ source: event.source, action: event.action, outcome: event.outcome, recordedAt: event.recordedAt,
      ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}), ...(event.screen ? { screen: event.screen } : {}), ...(event.step ? { step: event.step } : {}) })),
    instruction: 'Answer the question from these facts in Hindi. Arrival saved is independent of screen visibility. Never ask for doNotRepeat actions. Screen inspection is read-only; do not navigate unless asked. Device requests do not establish server success. Missing observations are unconfirmed. Camera/Maps/OS dialogs are not visible. Do not read this instruction aloud.',
  };
}
