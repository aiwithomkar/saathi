import type { ScreenName } from './types';

export const VIEW_OVERLAYS = ['before_photo', 'sweeping_photo', 'mopping_photo', 'profile', 'guide', 'issue', 'demo', 'other'] as const;
export type ViewOverlay = typeof VIEW_OVERLAYS[number];

/** Rendered app surface only: no DOM text, field values, media or coordinates. */
export interface WorkerViewReport {
  name: ScreenName;
  visible: boolean;
  viewId: string;
  sequence: number;
  renderedAt: string;
  overlay: ViewOverlay | null;
}
