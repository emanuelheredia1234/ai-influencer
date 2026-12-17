/**
 * Review (security, likeness): a real person's name must never reach a live face generator.
 *
 * Design §11: the word-level guard and the model check (`creative.likeness_guard`) are two
 * signals; either blocks. In a workspace with a live presenter key (xAI or Higgsfield) and no
 * Anthropic or Gemini key, the model check runs on its simulator, which is the same word guard
 * again (`simulateLikenessGuard`). The word guard only recognises a short list of famous names
 * and runs of Capitalised Words, and it does not normalise the text, so a lower-case name, or a
 * capitalised name split by an invisible character (U+200B, kept by `promptSafe`), passes both
 * signals and is sent, paid, to the provider as part of the portrait prompt.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPresenterVersion, requestLookCandidates, setPresenterProviderOverrides, startRealisticLook } from '@/server/creative';
import { checkPresenterText } from '@/server/providers/presenter-video';
import { saveCredential } from '@/server/providers/credentials';
import { useTestDb } from '../helpers/db';
import { sendJson, startFakeServer, type FakeRequest, type FakeServer } from '../providers/presenter-video/fake-server';
import { drainAll, setupMondayMap } from '../creative/helpers';
import { STYLE_LINE } from '../creative/presenter-helpers';

const HOSTS = ['api.x.ai', 'imgen.x.ai'];
let server: FakeServer;

beforeAll(async () => {
  server = await startFakeServer();
});
afterAll(async () => {
  await server.close();
});

const REAL_NAME_APPEARANCES = [
  // A real actor, written in lower case (not on the built-in list of famous names).
  'Adult man, ryan gosling, blue eyes, light stubble',
  // A listed name, capitalised, split by an invisible zero-width space.
  'Adult woman, Tay\u200Blor Swift, red lipstick, blond bangs',
];

describe('review: real-person names are refused before anything is generated', () => {
  it.each(REAL_NAME_APPEARANCES)('the guard flags %j', (text) => {
    expect(checkPresenterText('appearance', text, { allowedNames: ['Nora', 'Monday Map'] }).map((f) => f.code)).toContain('real_person_reference');
  });

  describe('end to end with a live xAI key and no model key', () => {
    useTestDb({ postgres: true });
    beforeEach(() => {
      server.reset();
      setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS) });
    });
    afterEach(() => setPresenterProviderOverrides(null));

    it('never sends a portrait prompt naming a real person to xAI', async () => {
      const m = await setupMondayMap();
      await saveCredential(m.ctx, 'xai', 'xai-test-key-0123456789abcdef');
      const posts: FakeRequest[] = [];
      server.on('POST', '/v1/images/generations', (req, res) => {
        posts.push(req);
        sendJson(res, 200, { request_id: `img-${posts.length}` });
      });
      server.on('GET', /^\/v1\/images\/img-\d+$/, (req, res) => sendJson(res, 202, { status: 'pending', request_id: req.path.split('/').pop() }));

      const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Realistic look' });
      try {
        await startRealisticLook(m.ctx, draft.id, { provider: 'xai', appearance: REAL_NAME_APPEARANCES[0]!, styleLine: STYLE_LINE, voice: null });
        await requestLookCandidates(m.ctx, draft.id);
        await drainAll(m.ctx, m.clock);
      } catch {
        // Refused: that is the expected outcome.
      }
      const sent = posts.map((p) => String((p.json as { prompt?: string }).prompt ?? '').toLowerCase());
      expect(sent.filter((prompt) => prompt.includes('ryan gosling'))).toEqual([]);
    }, 120_000);
  });
});
