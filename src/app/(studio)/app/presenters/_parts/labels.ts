/**
 * Plain words for the realistic presenter's records, shared by the presenter page and the
 * campaign's renders tab. Types only from the server: this file is safe anywhere.
 */
import type { PresenterShotDirection } from '@/db/types';
import type { PresenterGeneration } from '@/server/creative';
import type { ChipTone } from '@/ui';

type GenerationStatus = PresenterGeneration['status'];

/** What a generation's status means to the owner. */
export const GENERATION_STATUS: Record<GenerationStatus, { label: string; tone: ChipTone }> = {
  reserved: { label: 'Waiting to start', tone: 'neutral' },
  submitting: { label: 'Sending', tone: 'neutral' },
  submitted: { label: 'Being made', tone: 'neutral' },
  succeeded: { label: 'Ready', tone: 'done' },
  failed: { label: 'Failed', tone: 'held' },
  moderated: { label: 'Stopped by moderation', tone: 'held' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  unknown: { label: 'Outcome unknown', tone: 'held' },
  expired: { label: 'Expired', tone: 'held' },
};

/** Still on its way: the page refreshes itself and holds back new paid steps. */
export const IN_FLIGHT_STATUSES: readonly GenerationStatus[] = ['reserved', 'submitting', 'submitted'];

export function inFlight(g: Pick<PresenterGeneration, 'status'>): boolean {
  return IN_FLIGHT_STATUSES.includes(g.status);
}

/** What a generation made, by its purpose. */
export function purposeLabel(g: Pick<PresenterGeneration, 'purpose' | 'sceneId'> & { opSpec?: Record<string, unknown> }): string {
  const view = typeof g.opSpec?.view === 'string' ? g.opSpec.view : null;
  switch (g.purpose) {
    case 'candidates':
      return 'Candidate faces';
    case 'side':
      return 'Side view';
    case 'keyframe':
      return `${view ? FRAMING_LABEL[view as PresenterShotDirection['framing']] ?? 'Presenter' : 'Presenter'} keyframe`;
    case 'portrait_set':
      return 'Portrait set';
    case 'training':
      return 'Trained identity (Soul ID)';
    case 'voice_sample':
      return 'Voice sample';
    case 'voice_line':
      return g.sceneId ? `Spoken line, scene ${g.sceneId}` : 'Spoken line';
    case 'clip':
      return g.sceneId ? `Presenter clip, scene ${g.sceneId}` : 'Presenter clip';
    default:
      return g.purpose.replace(/_/g, ' ');
  }
}

export const PROVIDER_LABEL: Record<PresenterGeneration['provider'], string> = {
  higgsfield: 'Higgsfield',
  xai: 'Grok (xAI)',
  xai_tts: 'xAI speech',
  simulator: 'Simulator',
};

/** How a settled amount is known (presenter-video design §12). */
export const COST_BASIS: Record<string, { label: string; meaning: string }> = {
  billed: { label: 'Billed', meaning: 'The cost the provider reported for this request.' },
  quoted: { label: 'Quoted', meaning: 'Higgsfield reports no cost per request: its estimate or published rate.' },
  modeled: { label: 'Modeled', meaning: 'Simulated: the shadow price, nothing was paid.' },
  unbilled_estimate: { label: 'Unbilled estimate', meaning: 'No bill came back: the quoted maximum is kept. Compare it with the provider console.' },
  reused: { label: 'Reused', meaning: 'A clip made earlier with the same settings and line: no new cost.' },
  pending: { label: 'Reserved', meaning: 'Reserved up to the quote; settled when the request ends.' },
};

export const FRAMING_LABEL: Record<PresenterShotDirection['framing'], string> = {
  close_up: 'Close-up',
  medium: 'Medium',
  medium_wide: 'Medium-wide',
};

export const CAMERA_LABEL: Record<PresenterShotDirection['camera'], string> = {
  static: 'static camera',
  slow_push_in: 'slow push-in',
};

export const ACTION_LABEL: Record<PresenterShotDirection['action'], string> = {
  talks_to_camera: 'talks to the camera',
  nods: 'nods',
  gestures_down: 'points down to the page',
  smiles: 'smiles',
};

/** "Close-up, slow push-in, talks to the camera; speaks the line." */
export function directionText(d: PresenterShotDirection | undefined): string {
  if (!d) return 'Generated presenter shot';
  const speech = d.speech === 'lip_sync' ? 'speaks the line' : 'silent: the captions carry the words';
  return `${FRAMING_LABEL[d.framing]}, ${CAMERA_LABEL[d.camera]}, ${ACTION_LABEL[d.action]}; ${speech}.`;
}
