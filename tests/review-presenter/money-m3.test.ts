/**
 * Review (money): a paused workspace does not pay for speech.
 *
 * REQUIREMENTS W3: a pause stops marketing work; drafting (`draftScript`) and rendering
 * (`requestRender`) refuse with `paused`. Spoken lines are made synchronously (`speakLine`, xAI
 * text to speech, paid per character) from `editScript` (any editor), from
 * `replaceShotWithNameCard` and from the look wizard's voice sample, and none of these paths
 * checks the pause: the paid call is reserved, sent and settled while the workspace is paused.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { presenterVersions } from '@/db/schema';
import { pauseWorkspace } from '@/server/core';
import {
  approveRealisticLook,
  createPresenterVersion,
  draftScript,
  editScript,
  lookOf,
  requestLookVoiceSample,
  setPresenterProviderOverrides,
  startRealisticLook,
} from '@/server/creative';
import { saveCredential } from '@/server/providers/credentials';
import { defaultIdentityModels, simulatedSpeechWav, type IdentityHandle } from '@/server/providers/presenter-video';
import { useTestDb } from '../helpers/db';
import { sendBytes, startFakeServer, type FakeRequest, type FakeServer } from '../providers/presenter-video/fake-server';
import { setupMondayMap, type MondayMap } from '../creative/helpers';
import { APPEARANCE, STYLE_LINE, finishedSimulatedLook, passLikenessModel, pointCampaignAt } from '../creative/presenter-helpers';

const HOSTS = ['api.x.ai', 'imgen.x.ai', 'vidgen.x.ai'];
const XAI_KEY = 'xai-test-key-0123456789abcdef';
let server: FakeServer;

beforeAll(async () => {
  server = await startFakeServer();
});
afterAll(async () => {
  await server.close();
});

function ttsRoute(): FakeRequest[] {
  const calls: FakeRequest[] = [];
  server.on('POST', '/v1/tts', (req, res) => {
    calls.push(req);
    sendBytes(res, simulatedSpeechWav(String((req.json as { text?: string }).text ?? '')).wav, 'audio/wav');
  });
  return calls;
}

/** An approved look made with xAI that speaks in the preset voice "eve" (stills from the simulator). */
async function xaiVoicedLook(m: MondayMap): Promise<void> {
  const version = await finishedSimulatedLook(m, { voice: false });
  const handle: IdentityHandle = {
    ...lookOf(version)!,
    provider: 'xai',
    identity: { kind: 'reference_set' },
    models: defaultIdentityModels('xai'),
    voice: { kind: 'preset', provider: 'xai', voiceId: 'eve', language: 'en', speed: 1 },
  };
  await withSystem((tx) =>
    tx.update(presenterVersions).set({ renderingSettings: { ...version.renderingSettings, presenterVideo: handle }, voiceMode: 'licensed_voice' }).where(eq(presenterVersions.id, version.id)),
  );
  const approved = await approveRealisticLook(m.ctx, version.id, { attestLikeness: true, attestVoice: true });
  await pointCampaignAt(m, approved.id);
  await saveCredential(m.ctx, 'xai', XAI_KEY);
}

describe('review: no paid speech while the workspace is paused', () => {
  useTestDb({ postgres: true });
  beforeEach(() => {
    server.reset();
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), likenessModel: passLikenessModel });
  });
  afterEach(() => setPresenterProviderOverrides(null));

  it('an edit of a script line during a pause does not call xAI speech', async () => {
    const m = await setupMondayMap();
    await xaiVoicedLook(m);
    const tts = ttsRoute();
    const draft = await draftScript(m.ctx, m.worked.id);
    const spokenBefore = tts.length;
    expect(spokenBefore).toBeGreaterThan(0);

    await pauseWorkspace(m.ctx, 'Over budget: stop everything.');
    const scenes = draft.storyboard.map(({ voiceLine: _v, ...s }) => s);
    const target = scenes.findIndex((s) => s.visual.kind !== 'presenter_shot' && s.line.trim());
    scenes[target] = { ...scenes[target]!, line: `${scenes[target]!.line.trim()} Fill it in on Sunday evening.` };
    try {
      await editScript(m.ctx, draft.id, { scenes, changeNote: 'One line longer.' });
    } catch {
      // Refusing the edit while paused would also be acceptable.
    }
    expect(tts.length).toBe(spokenBefore);
  }, 180_000);

  it('the look wizard voice sample is not spoken (and paid for) during a pause', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'xai', XAI_KEY);
    const tts = ttsRoute();
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Look with xAI' });
    await startRealisticLook(m.ctx, draft.id, { provider: 'xai', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: { voiceId: 'eve' } });

    await pauseWorkspace(m.ctx, 'Stop spending.');
    try {
      await requestLookVoiceSample(m.ctx, draft.id);
    } catch {
      // Refused while paused: fine.
    }
    expect(tts).toHaveLength(0);
  }, 120_000);
});
