export type Role = 'worker' | 'presenter';
export type JobStatus = 'assigned' | 'arrival_pending' | 'in_progress' | 'awaiting_payment' | 'payment_confirmed' | 'completed';
export type StepId = 'before' | 'sweeping' | 'mopping';
export type ScreenName = 'job' | 'arrival' | 'cleaning' | 'payment' | 'calls' | 'earnings';
export type CallPurpose = 'assignment' | 'arrival' | 'help' | 'payment';
export type RecordingStatus = 'processing' | 'available' | 'unavailable';

export interface Worker { id: string; name: string }
export interface CapturedLocationEvidence {
  latitude: number;
  longitude: number;
  accuracy: number;
  timestamp: string;
  status: 'captured';
  capturedAt?: string;
  distanceMeters?: number;
  radiusMeters?: number;
}
export interface SimulatedLocationEvidence {
  status: 'simulated';
  scenario: 'already_here' | 'travel';
  timestamp: string;
  distanceMeters: 0;
}
export type LocationEvidence = CapturedLocationEvidence | SimulatedLocationEvidence;
export type ArrivalTest =
  | { mode: 'simulation'; scenario: 'already_here' | 'travel'; position: 'away' | 'at_home' }
  | { mode: 'gps'; radiusMeters: 150; destinationAccuracyMeters: number };
export interface JobStep {
  id: StepId;
  label: string;
  status: 'pending' | 'uploaded' | 'accepted';
  photoUrl: string | null;
  uploadedAt: string | null;
  reviewMethod: 'file_validation' | null;
}
export interface Job {
  id: string;
  workerId: string;
  service: string;
  title: string;
  durationMinutes: number;
  address: string;
  landmark: string;
  latitude: number;
  longitude: number;
  bill: number;
  earnings: number;
  status: JobStatus;
  version: number;
  codeVerified: boolean;
  location: LocationEvidence | null;
  arrivalTest?: ArrivalTest;
  steps: JobStep[];
  assignedAt: string;
  completedAt: string | null;
  invoiceId: string | null;
  paymentConfirmedAt: string | null;
  issue: { type: string; description: string; createdAt: string } | null;
}
export interface CallRecord {
  id: string;
  purpose: CallPurpose;
  status: string;
  executionId: string | null;
  createdAt: string;
  durationSeconds: number | null;
  recordingStatus: RecordingStatus;
  recordingUrl: string | null;
  summary?: string | null;
  error?: string | null;
}
export interface Earning {
  id: string;
  jobId: string;
  amount: number;
  recordedAt: string;
  payoutStatus: 'pending';
}
export interface Capabilities {
  calling: boolean;
  recording: boolean;
  storage: boolean;
  database: boolean;
  demoScenarios?: boolean;
}
export interface ScreenState {
  viewId?: string | null;
  sequence?: number | null;
  renderedAt?: string | null;
  confidence?: 'current' | 'ambiguous' | 'hidden' | 'stale' | 'unreported';
  overlay?: import('./view').ViewOverlay | null;
  name: ScreenName;
  visible: boolean;
  seenAt: string | null;
  highlight: string | null;
  commandId: string | null;
}
export interface ScreenCommand {
  viewId?: string | null;
  id: string;
  name: ScreenName;
  highlight: string | null;
  status: 'requested' | 'displayed' | 'expired' | 'failed';
  createdAt: string;
  expiresAt: string;
  displayedAt: string | null;
}
export interface SessionState {
  authenticated: boolean;
  role?: Role;
  worker?: Worker;
  capabilities: Capabilities;
}
export interface AppState {
  worker: Worker;
  job: Job;
  calls: CallRecord[];
  screen: ScreenState;
  capabilities: Capabilities;
  earnings: Earning[];
  presenter?: { serviceCode: string };
}
export interface ApiErrorEnvelope {
  error: { code: string; message: string; details?: unknown };
}
