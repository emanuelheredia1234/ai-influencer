import type { RealisticLookView } from '@/server/creative';
import { Callout, Chip, KeyValueRows } from '@/ui';
import { FRAMING_LABEL, PROVIDER_LABEL, purposeLabel } from '../_parts/labels';
import { AudioPlayer, Still } from '../_parts/media';

/**
 * A finished realistic look: which service made it (and that it stays there), the references
 * and keyframes every clip starts from, the voice, the settings hash the approval binds to, and
 * where each still came from.
 */
export function LookReview({ look, canOpen }: { look: RealisticLookView; canOpen: boolean; currency?: string }) {
  const final = look.look!;
  const service = PROVIDER_LABEL[final.provider];
  const byId = new Map(look.generations.map((g) => [g.id, g]));
  const sample = look.draft?.voiceSample ?? null;
  const front = final.references.find((r) => r.role === 'front');
  const side = final.references.find((r) => r.role === 'side');
  const keyframes = (['close_up', 'medium', 'medium_wide'] as const).flatMap((f) => (final.keyframes[f] ? [{ framing: f, ref: final.keyframes[f]! }] : []));
  return (
    <div className="space-y-4">
      <Callout tone={final.provider === 'simulator' ? 'warning' : 'info'} title={`Made with ${service}. The same face in every video.`}>
        Every clip of this character starts from these approved keyframes, with the same references, voice and settings, so each video shows the same presenter.
        The look stays with {service}: it is never remade by another service, and a missing key stops the render instead.
        {final.provider === 'simulator' ? ' Simulated looks are plainly marked and are never published.' : ''} Every video says on screen that the presenter is AI.
      </Callout>
      <div>
        <h3 className="mb-2 text-sm font-semibold text-ink">References</h3>
        <ul className="flex flex-wrap gap-3">
          {front ? (
            <li>
              <Still assetId={front.assetId} alt="Front reference" canOpen={canOpen} caption="Front" size="sm" />
            </li>
          ) : null}
          {side ? (
            <li>
              <Still assetId={side.assetId} alt="Side reference" canOpen={canOpen} caption="Side" size="sm" />
            </li>
          ) : null}
        </ul>
      </div>
      <div>
        <h3 className="mb-2 text-sm font-semibold text-ink">Keyframes: the first frame of every clip</h3>
        <ul className="flex flex-wrap gap-3">
          {keyframes.map((k) => (
            <li key={k.framing}>
              <Still assetId={k.ref.assetId} alt={`${FRAMING_LABEL[k.framing]} keyframe`} canOpen={canOpen} caption={FRAMING_LABEL[k.framing]} size="sm" />
            </li>
          ))}
        </ul>
      </div>
      <KeyValueRows
        rows={[
          { label: 'Service', value: final.provider === 'simulator' ? <span className="inline-flex flex-wrap items-center gap-1.5">{service} <Chip tone="neutral">Simulated</Chip></span> : service },
          {
            label: 'Identity',
            value: final.identity.kind === 'soul_id' ? 'Trained identity (Soul ID) and the reference stills' : final.identity.kind === 'simulated' ? 'Simulated reference stills' : 'The reference stills',
          },
          { label: 'Models', value: <span className="num">{[final.models.image, final.models.video, final.models.videoSilent, final.models.tts].filter(Boolean).join(', ')}</span> },
          {
            label: 'Voice',
            value:
              final.voice.kind === 'preset' ? (
                <div className="space-y-2">
                  <p>
                    {final.voice.provider === 'simulator' ? 'Simulated voice' : 'xAI preset voice'} <span className="font-semibold">{final.voice.voiceId}</span>, the same in every clip and line.
                  </p>
                  {sample ? <AudioPlayer assetId={sample.assetId} label="Voice sample" canOpen={canOpen} /> : null}
                </div>
              ) : (
                'None: captions only'
              ),
          },
          { label: 'Wardrobe, set and light', value: final.styleLine },
          { label: 'Prompt template', value: <span className="num">{final.promptTemplate.version}</span> },
          { label: 'Settings hash', value: <span className="num break-all">{look.settingsHash ?? '—'}</span>, hint: 'The approval binds to these exact settings; every clip records the hash it was made with.' },
        ]}
      />
      <div>
        <h3 className="mb-2 text-sm font-semibold text-ink">Provenance</h3>
        <ul className="divide-y divide-line rounded-lg border border-line">
          {final.provenance.generationIds.map((gid) => {
            const g = byId.get(gid);
            return (
              <li key={gid} className="flex flex-col gap-0.5 px-3 py-2 text-sm">
                <span className="font-medium text-ink">{g ? `${purposeLabel(g)}, attempt ${g.attemptNo}` : 'Made on an earlier revision'}</span>
                <span className="num break-all text-xs text-slate">
                  {g ? `${PROVIDER_LABEL[g.provider]} request ${g.providerRequestId ?? '—'}` : gid}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
