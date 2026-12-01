import { hasSavedPhoto } from '../shared/workerNextStep.js';
export { hasSavedPhoto } from '../shared/workerNextStep.js';
import type { ArrivalTest, CapturedLocationEvidence, Job, LocationEvidence, StepId } from '../shared/types.js';

export class AppError extends Error {
  constructor(public code: string, message: string, public status = 400, public details?: unknown) {
    super(message);
    this.name = 'AppError';
  }
}

export const WORKER = { id: 'asha', name: 'Asha' };
export const JOB_ID = 'J-101';

export function createDemoJob(now = new Date().toISOString()): Job {
  return {
    id: JOB_ID, workerId: WORKER.id, service: 'sweeping_and_mopping',
    title: 'Sweep & mop', durationMinutes: 30,
    address: 'Sample apartment',
    landmark: 'Fictional arrival point',
    latitude: 0.01, longitude: 0.02, bill: 199, earnings: 160,
    status: 'assigned', version: 1, codeVerified: false, location: null,
    steps: [
      { id: 'before', label: 'Before you begin', status: 'pending', photoUrl: null, uploadedAt: null, reviewMethod: null },
      { id: 'sweeping', label: 'After sweeping', status: 'pending', photoUrl: null, uploadedAt: null, reviewMethod: null },
      { id: 'mopping', label: 'After mopping', status: 'pending', photoUrl: null, uploadedAt: null, reviewMethod: null },
    ],
    assignedAt: now, completedAt: null, invoiceId: null, paymentConfirmedAt: null, issue: null,
  };
}

export type JobAction =
  | { type: 'reached'; location: LocationEvidence }
  | { type: 'verify_code' }
  | { type: 'photo'; step: StepId; photoUrl: string; uploadedAt: string }
  | { type: 'start' }
  | { type: 'prepare_payment' }
  | { type: 'confirm_payment' }
  | { type: 'worker_finish' }
  | { type: 'issue'; issueType: string; description: string }
  | { type: 'clear_issue' }
  | { type: 'reset'; arrivalTest?: ArrivalTest; destination?: CapturedLocationEvidence }
  | { type: 'demo_position'; position: 'at_home' };

export function arrivalMissing(job: Job): string[] {
  return [!job.location && 'location', !job.codeVerified && 'customer_code', !hasSavedPhoto(job, 'before') && 'before_photo'].filter(Boolean) as string[];
}

function requireStatus(job: Job, allowed: Job['status'][], action: string) {
  if (!allowed.includes(job.status)) throw new AppError('invalid_stage', `You cannot ${action} at this job stage.`, 409);
}

export function applyJobAction(current: Job, action: JobAction, now = new Date().toISOString()): Job {
  const job = structuredClone(current);
  switch (action.type) {
    case 'reached':
      if (job.issue) throw new AppError('issue_pending', 'Resolve the reported issue before recording arrival.', 409);
      requireStatus(job, ['assigned', 'arrival_pending'], 'record arrival');
      job.location = action.location;
      job.status = 'arrival_pending';
      break;
    case 'verify_code':
      if (job.issue) throw new AppError('issue_pending', 'Resolve the reported issue before verifying the code.', 409);
      requireStatus(job, ['arrival_pending', 'in_progress'], 'verify the service code');
      job.codeVerified = true;
      break;
    case 'photo': {
      if (job.issue) throw new AppError('issue_pending', 'Resolve the reported issue before saving another work photo.', 409);
      requireStatus(job, action.step === 'before' ? ['arrival_pending'] : ['in_progress'], 'save this photo');
      if (action.step === 'mopping' && !hasSavedPhoto(job, 'sweeping')) {
        throw new AppError('sweeping_photo_required', 'Save the sweeping photo before the mopping photo.', 409);
      }
      const step = job.steps.find((entry) => entry.id === action.step);
      if (!step) throw new AppError('invalid_step', 'Unknown photo checkpoint.');
      step.status = 'uploaded';
      step.photoUrl = action.photoUrl;
      step.uploadedAt = action.uploadedAt;
      step.reviewMethod = 'file_validation';
      break;
    }
    case 'start': {
      if (job.status === 'in_progress') return job;
      requireStatus(job, ['arrival_pending'], 'start cleaning');
      const missing = arrivalMissing(job);
      if (missing.length) throw new AppError('arrival_checks_pending', 'Complete the arrival checks before starting.', 409, { missing });
      if (job.issue) throw new AppError('issue_pending', 'Resolve the reported issue before starting.', 409);
      job.status = 'in_progress';
      break;
    }
    case 'prepare_payment':
      if (['awaiting_payment', 'payment_confirmed', 'completed'].includes(job.status)) return job;
      requireStatus(job, ['in_progress'], 'prepare payment');
      if (!hasSavedPhoto(job, 'sweeping') || !hasSavedPhoto(job, 'mopping')) {
        throw new AppError('work_evidence_pending', 'Save both cleaning photos before requesting payment.', 409);
      }
      if (job.issue) throw new AppError('issue_pending', 'Resolve the reported issue before requesting payment.', 409);
      job.invoiceId = `INV-${job.id}`;
      job.status = 'awaiting_payment';
      break;
    case 'confirm_payment':
      if (['payment_confirmed', 'completed'].includes(job.status)) return job;
      requireStatus(job, ['awaiting_payment'], 'confirm demo payment');
      job.status = 'payment_confirmed';
      job.paymentConfirmedAt = now;
      break;
    case 'worker_finish':
      if (job.status === 'completed') return job;
      requireStatus(job, ['payment_confirmed'], 'finish the job');
      if (job.issue) throw new AppError('issue_pending', 'Resolve the reported issue before finishing.', 409);
      job.status = 'completed';
      job.completedAt = now;
      break;
    case 'issue':
      requireStatus(job, ['assigned', 'arrival_pending', 'in_progress', 'awaiting_payment', 'payment_confirmed'], 'report an issue');
      if (job.issue) {
        if (job.issue.type === action.issueType && job.issue.description === action.description) return job;
        throw new AppError('issue_pending', 'A problem is already saved. Ask the presenter to resolve it first.', 409);
      }
      job.issue = { type: action.issueType, description: action.description, createdAt: now };
      break;
    case 'clear_issue':
      job.issue = null;
      break;
    case 'reset': {
      // Distinct assignment identity even when two reset requests reach one millisecond.
      const assignedAt = new Date(Math.max(Date.parse(now), Date.parse(current.assignedAt) + 1)).toISOString();
      const reset = createDemoJob(assignedAt);
      reset.version = current.version;
      reset.arrivalTest = action.arrivalTest ?? current.arrivalTest;
      if (action.destination) {
        reset.latitude = action.destination.latitude; reset.longitude = action.destination.longitude;
        reset.address = 'Your chosen demo home';
        reset.landmark = 'Test destination saved from your phone. Use Maps to return here.';
      } else if (reset.arrivalTest?.mode === 'gps') {
        reset.latitude = current.latitude; reset.longitude = current.longitude;
        reset.address = current.address; reset.landmark = current.landmark;
      } else if (reset.arrivalTest?.mode === 'simulation') {
        reset.arrivalTest = { ...reset.arrivalTest, position: reset.arrivalTest.scenario === 'travel' ? 'away' : 'at_home' };
        reset.address = 'Simulated customer home';
        reset.landmark = 'Seated demo — no physical travel or GPS verification.';
      }
      return reset;
    }
    case 'demo_position':
      requireStatus(job, ['assigned'], 'change the simulated position');
      if (job.issue) throw new AppError('issue_pending', 'Resolve the reported issue before continuing the demo.', 409);
      if (job.arrivalTest?.mode !== 'simulation' || job.arrivalTest.scenario !== 'travel') throw new AppError('invalid_demo_state', 'Start the travelling simulation before moving to the home.', 409);
      job.arrivalTest.position = action.position;
      break;
  }
  return job;
}

export function validateLocation(input: unknown): CapturedLocationEvidence {
  const data = input as Partial<CapturedLocationEvidence> | undefined;
  if (!data || typeof data.latitude !== 'number' || typeof data.longitude !== 'number' || typeof data.accuracy !== 'number' ||
      !Number.isFinite(data.latitude) || !Number.isFinite(data.longitude) || !Number.isFinite(data.accuracy) ||
      Math.abs(data.latitude) > 90 || Math.abs(data.longitude) > 180 || data.accuracy < 0 || data.accuracy > 100_000) {
    throw new AppError('invalid_location', 'Share a valid location from your phone.');
  }
  return { latitude: data.latitude, longitude: data.longitude, accuracy: data.accuracy, timestamp: new Date().toISOString(), status: 'captured' };
}

export const DEMO_ARRIVAL_RADIUS_METERS = 150;
export const MAX_GPS_ACCURACY_METERS = 75;

/** Validate an actual fresh browser sample; simulation never uses this path. */
export function validateFreshLocation(input: unknown, now = Date.now()): CapturedLocationEvidence {
  const location = validateLocation(input);
  const capturedAt = (input as { capturedAt?: unknown }).capturedAt;
  if (typeof capturedAt !== 'string' || !Number.isFinite(Date.parse(capturedAt))) throw new AppError('invalid_location', 'Use a fresh location reading from your phone.');
  const age = now - Date.parse(capturedAt);
  if (age > 60_000 || age < -15_000) throw new AppError('location_stale', 'That location reading is out of date. Share your location again.', 422);
  if (location.accuracy > MAX_GPS_ACCURACY_METERS) throw new AppError('location_accuracy_poor', 'Location is not precise enough yet. Move near an open area and try again.', 422, { accuracyMeters: Math.round(location.accuracy), maximumAccuracyMeters: MAX_GPS_ACCURACY_METERS });
  return { ...location, capturedAt: new Date(Date.parse(capturedAt)).toISOString() };
}

export function distanceMeters(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const rad = (degrees: number) => degrees * Math.PI / 180;
  const lat = rad(b.latitude - a.latitude), lon = rad(b.longitude - a.longitude);
  const value = Math.sin(lat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(lon / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(Math.min(1, value)), Math.sqrt(Math.max(0, 1 - value)));
}

/** The server decides eligibility. A valid coordinate alone is not arrival. */
export function evaluateArrival(job: Job, input: unknown, demoControls: boolean, now = Date.now()): LocationEvidence {
  if (job.arrivalTest?.mode === 'simulation') {
    if (!demoControls) throw new AppError('demo_disabled', 'Simulated arrival is disabled. Ask the demo presenter to choose a GPS test.', 403);
    if (job.arrivalTest.position !== 'at_home') throw new AppError('outside_destination', 'The simulated worker is still away. Tap Simulate reaching home, then try I’ve reached again.', 422, { simulated: true, position: 'away' });
    return { status: 'simulated', scenario: job.arrivalTest.scenario, timestamp: new Date(now).toISOString(), distanceMeters: 0 };
  }
  const location = validateFreshLocation(input, now);
  const radius = DEMO_ARRIVAL_RADIUS_METERS;
  const targetAccuracy = job.arrivalTest?.mode === 'gps' ? job.arrivalTest.destinationAccuracyMeters : 0;
  if (!Number.isFinite(targetAccuracy) || targetAccuracy < 0 || targetAccuracy > MAX_GPS_ACCURACY_METERS) throw new AppError('invalid_demo_state', 'Set the GPS test home again with a clearer location reading.', 409);
  const distance = distanceMeters(location, job);
  const uncertainty = location.accuracy + targetAccuracy;
  const details = { distanceMeters: Math.round(distance), radiusMeters: radius, accuracyMeters: Math.round(location.accuracy), destinationAccuracyMeters: Math.round(targetAccuracy), simulated: false };
  if (distance + uncertainty <= radius) return { ...location, distanceMeters: Math.round(distance), radiusMeters: radius };
  if (distance - uncertainty > radius) throw new AppError('outside_destination', 'You are still outside the demo home’s arrival area. Get closer, then try again.', 422, details);
  throw new AppError('location_uncertain', 'Your location is too close to the boundary to confirm arrival. Get closer or retry with a clearer reading.', 422, details);
}

export const MAX_PHOTO_BYTES = 12 * 1024 * 1024;
export interface ValidatedImage { extension: 'jpg' | 'png' | 'webp' | 'heic'; mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic' }
export function validateImage(buffer: Buffer, mimeType: string): ValidatedImage {
  if (buffer.length < 12) throw new AppError('invalid_photo', 'This photo could not be read. Please take it again or choose another image.');
  if (buffer.length > MAX_PHOTO_BYTES) throw new AppError('invalid_photo', 'Choose an image smaller than 12 MB.');
  // File.type is advisory: native pickers can omit it. A missing/generic label
  // is accepted only when the bytes match a supported image signature.
  const declared = mimeType.trim().toLowerCase();
  const generic = declared === '' || declared === 'application/octet-stream';
  const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const png = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const webp = buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  const heic = buffer.toString('ascii', 4, 8) === 'ftyp' && ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(buffer.toString('ascii', 8, 12));
  if (jpeg && (generic || ['image/jpeg', 'image/jpg'].includes(declared))) return { extension: 'jpg', mimeType: 'image/jpeg' };
  if (png && (generic || declared === 'image/png')) return { extension: 'png', mimeType: 'image/png' };
  if (webp && (generic || declared === 'image/webp')) return { extension: 'webp', mimeType: 'image/webp' };
  if (heic && (generic || ['image/heic', 'image/heif'].includes(declared))) return { extension: 'heic', mimeType: 'image/heic' };
  throw new AppError('invalid_photo', 'Choose a JPEG, PNG, WebP or iPhone HEIC photo.');
}
