import type { Job, ScreenName, StepId } from './types.js';

export function hasSavedPhoto(job: Job, stepId: StepId): boolean {
  const step = job.steps.find((entry) => entry.id === stepId);
  return Boolean(step && step.status !== 'pending' && step.photoUrl && step.uploadedAt);
}

export const instructionsHi = {
  resolve_issue: 'आपकी समस्या दर्ज है और काम रुका हुआ है। प्रस्तुतकर्ता से इसे सुलझवाइए।',
  none: 'काम पूरा है और कमाई दर्ज है। बैंक में भुगतान अभी बाकी है।',
  worker_finish: 'डेमो भुगतान की पुष्टि है। अब काम पूरा करने वाला बटन दबाइए।',
  wait_for_demo_payment: 'डेमो भुगतान की पुष्टि अभी बाकी है। प्रस्तुतकर्ता से पुष्टि करवाइए। असली पैसे न भेजें।',
  save_sweeping_photo: 'झाड़ू लगाने के बाद की तस्वीर लेकर सुरक्षित कीजिए।',
  save_mopping_photo: 'पोछा लगाने के बाद की तस्वीर लेकर सुरक्षित कीजिए।',
  request_payment_help: 'दोनों तस्वीरें सुरक्षित हैं। अब बिल दिखाएँ वाला बटन दबाइए। इसके लिए कॉल की ज़रूरत नहीं है।',
  simulate_arrival: 'बैठे-बैठे इस डेमो में घर पहुँचने वाला विकल्प दबाइए। उसके बाद पहुँचने की पुष्टि कीजिए।',
  save_before_photo: 'अब सफ़ाई से पहले कमरे की तस्वीर लेकर सुरक्षित कीजिए।',
  verify_customer_code: 'अब ग्राहक से मिली संख्या भरकर उसकी जाँच कीजिए।',
  start_cleaning: 'शुरू करने से पहले की सभी जाँच पूरी हैं। सफ़ाई शुरू करने वाला बटन दबाइए।',
  confirm_arrival_sim: 'इस बैठे-बैठे किए जा रहे डेमो में पहुँचने की पुष्टि वाला बटन दबाइए।',
  confirm_arrival_gps: 'घर पहुँचने पर पहुँचने की पुष्टि वाला बटन दबाकर अपनी ताज़ा स्थिति साझा कीजिए।',
} as const;

export type InstructionId = keyof typeof instructionsHi;
type NextStep = { action: Exclude<InstructionId, 'confirm_arrival_sim' | 'confirm_arrival_gps'> | 'confirm_arrival'; screen: ScreenName; instructionHi: string; highlight?: string };

export function getWorkerNextStep(job: Job): NextStep {
  const simulation = job.arrivalTest?.mode === 'simulation';
  let next: NextStep;
  if (job.issue) next = { action: 'resolve_issue', screen: 'job', instructionHi: instructionsHi.resolve_issue };
  else if (job.status === 'completed') next = { action: 'none', screen: 'earnings', instructionHi: instructionsHi.none };
  else if (job.paymentConfirmedAt) next = { action: 'worker_finish', screen: 'payment', highlight: 'finish_job', instructionHi: instructionsHi.worker_finish };
  else if (job.status === 'awaiting_payment') next = { action: 'wait_for_demo_payment', screen: 'payment', instructionHi: instructionsHi.wait_for_demo_payment };
  else if (job.status === 'in_progress') {
    next = !hasSavedPhoto(job, 'sweeping') ? { action: 'save_sweeping_photo', screen: 'cleaning', highlight: 'take_sweeping_photo', instructionHi: instructionsHi.save_sweeping_photo }
      : !hasSavedPhoto(job, 'mopping') ? { action: 'save_mopping_photo', screen: 'cleaning', highlight: 'take_mopping_photo', instructionHi: instructionsHi.save_mopping_photo }
        : { action: 'request_payment_help', screen: 'cleaning', highlight: 'request_payment_help', instructionHi: instructionsHi.request_payment_help };
  } else if (!job.location) {
    next = job.arrivalTest?.mode === 'simulation' && job.arrivalTest.position === 'away'
      ? { action: 'simulate_arrival', screen: 'job', instructionHi: instructionsHi.simulate_arrival }
      : { action: 'confirm_arrival', screen: 'job', highlight: 'reached', instructionHi: simulation ? instructionsHi.confirm_arrival_sim : instructionsHi.confirm_arrival_gps };
  } else if (!hasSavedPhoto(job, 'before')) next = { action: 'save_before_photo', screen: 'arrival', highlight: 'take_before_photo', instructionHi: instructionsHi.save_before_photo };
  else if (!job.codeVerified) next = { action: 'verify_customer_code', screen: 'arrival', highlight: 'service_code', instructionHi: instructionsHi.verify_customer_code };
  else next = { action: 'start_cleaning', screen: 'arrival', instructionHi: instructionsHi.start_cleaning };
  return next;
}

export function instructionId(job: Job, next: NextStep): InstructionId {
  return next.action === 'confirm_arrival' ? (job.arrivalTest?.mode === 'simulation' ? 'confirm_arrival_sim' : 'confirm_arrival_gps') : next.action;
}
