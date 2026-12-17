/**
 * Review (security, safety): the presenter is always an adult. Design §11: "Minor-related terms
 * (child, teen, schoolgirl, …) are blocked as well", with no override. The guard is the ONLY
 * signal for minors (the model check, `creative.likeness_guard`, asks only about real people),
 * and it only knows a word list and "N years old" phrasings, so plain descriptions of a child's
 * age or look pass as long as the text also says "adult woman": they reach the realistic face
 * generator.
 */
import { describe, expect, it } from 'vitest';
import { createPresenterVersion, startRealisticLook } from '@/server/creative';
import { checkPresenterText } from '@/server/providers/presenter-video';
import { useTestDb } from '../helpers/db';
import { setupMondayMap } from '../creative/helpers';
import { STYLE_LINE } from '../creative/presenter-helpers';

const ALLOWED = ['Nora', 'Monday Map'];

/** Each of these describes someone under 18 (an age, or a school-age look), despite "adult". */
const MINOR_DESCRIPTIONS = [
  'Adult woman who looks fifteen, dark bob haircut, braces',
  'Adult woman who appears to be 14, pigtails',
  'Adult woman, looks 15, school-age face, petite',
  'Adult woman, freshly turned twelve in face and body',
];

describe('review: the presenter guard refuses descriptions of a minor', () => {
  it.each(MINOR_DESCRIPTIONS)('flags "%s"', (text) => {
    const findings = checkPresenterText('appearance', text, { allowedNames: ALLOWED });
    expect(findings.map((f) => f.code)).toContain('minor_reference');
  });

  describe('end to end: starting a realistic look', () => {
    useTestDb();

    it('refuses an appearance that says the adult "looks fifteen" before any face is generated', async () => {
      const m = await setupMondayMap();
      const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Realistic look' });
      await expect(
        startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: MINOR_DESCRIPTIONS[0]!, styleLine: STYLE_LINE, voice: null }),
      ).rejects.toMatchObject({ code: 'minor_reference' });
    }, 60_000);
  });
});
