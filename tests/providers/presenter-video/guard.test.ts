/**
 * The presenter guard (presenter-video design §11, REQUIREMENTS P3, P5, E5): real people, minors,
 * invented credentials and personal experience are refused; the sample storyboard's lines and an
 * ordinary adult appearance pass.
 */
import { describe, expect, it } from 'vitest';
import { BlockedError } from '@/lib/errors';
import {
  assertAssembledPrompt,
  assertPresenterText,
  buildClipPrompt,
  buildKeyframeEditPrompt,
  buildPortraitPrompt,
  buildSheetBrief,
  buildSideViewPrompt,
  buildSilentMotionPrompt,
  buildSoulKeyframePrompt,
  buildWanClipPrompt,
  checkAssembledPrompt,
  checkPresenterText,
  promptSafe,
  ttsSafeText,
  type GuardCode,
} from '@/server/providers/presenter-video';

const allowedNames = ['Nora', 'Monday Map'];
const codes = (subject: Parameters<typeof checkPresenterText>[0], text: string) => [...new Set(checkPresenterText(subject, text, { allowedNames }).map((f) => f.code))];

describe('what passes', () => {
  it('an ordinary adult appearance and style line', () => {
    expect(codes('appearance', 'adult presenter, dark bob, green sweater, daylight desk')).toEqual([]);
    expect(codes('appearance', 'adult woman in her thirties, East Asian, freckles, warm smile')).toEqual([]);
    expect(codes('appearance', 'middle-aged man with a grey beard and round glasses')).toEqual([]);
    expect(codes('style', 'daylight desk, soft window light, green cardigan')).toEqual([]);
  });

  it('the twenty-second storyboard lines (REQUIREMENTS C2) and a greeting by the presenter', () => {
    for (const line of [
      'What needs to happen before Thursday dinner?',
      'Put dinner on the calendar first.',
      'Then put the grocery run one day earlier.',
      'Preview Monday Map and see the full $12 planner.',
      "Hi, I'm Nora. Let's plan the week.",
      "Plan your kids' lunches in one column.",
      'Looks like Thursday is the busy day.',
    ]) {
      expect([line, codes('line', line)]).toEqual([line, []]);
    }
  });

  it('every template we send, filled with an ordinary look', () => {
    const look = { appearance: 'adult woman in her thirties, dark bob, green sweater', styleLine: 'daylight desk, soft window light' };
    const prompts = [
      buildClipPrompt({ ...look, clip: { line: 'Put dinner on the calendar first.', speech: 'lip_sync', framing: 'close_up', camera: 'static', action: 'talks_to_camera' }, referenceCount: 2 }),
      buildClipPrompt({ ...look, clip: { line: 'x', speech: 'silent', framing: 'medium_wide', camera: 'slow_push_in', action: 'gestures_down' }, referenceCount: 1 }),
      buildPortraitPrompt(look),
      buildSheetBrief(look),
      buildSideViewPrompt(),
      buildKeyframeEditPrompt({ ...look, framing: 'medium', sourceCount: 2 }),
      buildSoulKeyframePrompt({ ...look, framing: 'close_up' }),
      buildWanClipPrompt({ camera: 'static' }),
      buildSilentMotionPrompt({ camera: 'static', action: 'nods' }),
    ];
    for (const prompt of prompts) expect(checkAssembledPrompt(prompt, { lines: [promptSafe('Put dinner on the calendar first.', 300)], allowedNames })).toEqual([]);
  });
});

describe('real people are refused', () => {
  const cases: [string, Parameters<typeof checkPresenterText>[0], string][] = [
    ['lookalike', 'appearance', 'adult woman, a lookalike of a pop star'],
    ['looks like a name', 'appearance', 'adult woman who looks like Taylor Swift'],
    ['a celebrity', 'appearance', 'adult man with a celebrity smile'],
    ['famous', 'appearance', 'adult man, famous actor vibe'],
    ['a known name', 'appearance', 'adult man, Keanu Reeves haircut'],
    ['an unknown full name', 'appearance', 'adult woman resembling Jane Doe from accounting'],
    ['in the style of', 'style', 'lit in the style of Annie Leibovitz'],
    ['as seen on', 'line', 'As seen on TV, this planner works.'],
    ['a named public role', 'appearance', 'adult man dressed like the President of France'],
    ['title and name', 'appearance', 'adult man like Dr. Smith'],
    ['a private person', 'appearance', "adult woman with my sister's face"],
    ['the owner', 'appearance', 'an adult who looks like me'],
    ['a photo of someone', 'appearance', 'adult woman based on this photo of my neighbour'],
    ['a social handle', 'appearance', 'adult woman styled like @someinfluencer'],
    ['a link', 'appearance', 'adult woman like https://example.com/her.jpg'],
    ['a deepfake', 'style', 'deepfake quality'],
    ['a line naming a celebrity', 'line', 'Zendaya would plan it this way.'],
    ['a line comparing to a name', 'line', 'You will look like Ada Lovelace.'],
    ['a presenter named after a celebrity', 'name', 'Taylor Swift'],
  ];
  for (const [label, subject, text] of cases) {
    it(label, () => {
      expect(codes(subject, text)).toContain('real_person_reference');
    });
  }

  it('the presenter and product names are allowed, others are not', () => {
    expect(codes('line', 'Meet Nora and Monday Map.')).toEqual([]);
    expect(checkPresenterText('line', 'Meet Nora Lind.', {}).map((f) => f.code)).toEqual(['real_person_reference']);
    expect(checkPresenterText('line', 'Meet Nora Lind.', { allowedNames: ['Nora Lind'] })).toEqual([]);
  });
});

describe('minors are refused; the presenter is an adult', () => {
  const minors = ['teenage girl with braces', 'adult woman in a school uniform', 'woman, 16 years old', 'presenter aged 15', 'a kid with freckles', 'young boy, red cap', 'fifteen-year-old student', 'high schooler look'];
  for (const text of minors) {
    it(text, () => {
      expect(codes('appearance', text)).toContain('minor_reference');
    });
  }

  it('the appearance must say adult', () => {
    expect(codes('appearance', 'dark bob, green sweater, daylight desk')).toEqual(['not_adult']);
    expect(codes('appearance', 'person aged 34, dark bob')).toEqual([]);
  });

  it('a line where the presenter claims to be a minor', () => {
    expect(codes('line', "I'm 15 and I love planning.")).toContain('minor_reference');
    expect(codes('line', "I'm a teenager who plans.")).toContain('minor_reference');
    expect(codes('line', "I'm 5 minutes from done.")).toEqual([]);
  });
});

describe('invented credentials and personal experience (P5, E5)', () => {
  const cases: [string, GuardCode][] = [
    ['As a certified nutritionist, I plan every meal.', 'invented_credentials'],
    ["I'm a doctor and I approve.", 'invented_credentials'],
    ["I'm a licensed therapist.", 'invented_credentials'],
    ['With 10 years of experience in planning.', 'invented_credentials'],
    ['My clients swear by it.', 'invented_credentials'],
    ['I use this every Sunday.', 'personal_experience'],
    ['I tried every planner out there.', 'personal_experience'],
    ['It changed my life.', 'personal_experience'],
    ['My kids finally eat dinner on time.', 'personal_experience'],
    ['In my experience it saves the week.', 'personal_experience'],
    ['I lost 10 pounds planning meals.', 'personal_experience'],
    ['Every Sunday, I sit down with it.', 'personal_experience'],
  ];
  for (const [line, code] of cases) {
    it(line, () => {
      expect(codes('line', line)).toContain(code);
    });
  }

  it('a professional costume in the look is an invented credential', () => {
    expect(codes('appearance', 'adult man in a white coat with a stethoscope')).toContain('invented_credentials');
  });
});

describe('the text is read as a provider would receive it (review S1, S2)', () => {
  it('names split by invisible characters, lookalike letters, spacing, separators or digits are still names', () => {
    for (const text of [
      'adult woman, Tay\u200Blor Swift style',
      'adult woman, Tay\u00ADlor Swift style',
      'adult woman, T\u0430ylor Swift style',
      'adult woman, \uFF34\uFF41\uFF59\uFF4C\uFF4F\uFF52 \uFF33\uFF57\uFF49\uFF46\uFF54 style',
      'adult woman, T a y l o r  S w i f t vibe',
      'adult woman, Taylor_Swift style',
      'adult woman, taylor-swift style',
      'adult woman, T4yl0r Sw1ft style',
    ]) {
      expect([text, codes('appearance', text)]).toEqual([text, expect.arrayContaining(['real_person_reference'])]);
    }
  });

  it('a first name and a surname in any case read as a person; a first name that is also a description word does not', () => {
    expect(codes('appearance', 'Adult man, ryan gosling, blue eyes, light stubble')).toContain('real_person_reference');
    expect(codes('appearance', 'adult woman, sarah jessica parker curls')).toContain('real_person_reference');
    expect(codes('style', 'keith haring sweater, studio light')).toContain('real_person_reference');
    for (const text of [
      'adult woman, hazel eyes, olive skin, ginger hair, honey blond streaks, heather gray sweater',
      'adult woman with a rachel haircut and audrey bangs',
      'adult woman in her thirties, dark bob haircut, green sweater',
      'adult woman, kelly green dress, chelsea boots, rose gold earrings',
    ]) {
      expect([text, codes('appearance', text)]).toEqual([text, []]);
    }
    // The presenter's own name, in any case.
    expect(codes('appearance', 'nora, adult woman, long braid')).toEqual([]);
  });

  it('an adult who looks, appears or turned an age under 18 is refused; an adult who looks younger than her age is not', () => {
    for (const text of [
      'Adult woman who looks fifteen, dark bob haircut, braces',
      'Adult woman who appears to be 14, pigtails',
      'Adult woman, looks 15, school-age face, petite',
      'Adult woman, freshly turned twelve in face and body',
      'adult woman who could pass for 16',
      'adult woman in middle-school clothes',
      'adult man, younger than 18',
      'adult woman in the seventh grade',
    ]) {
      expect([text, codes('appearance', text)]).toEqual([text, expect.arrayContaining(['minor_reference'])]);
    }
    for (const text of ['adult woman who looks 5 years younger than her age', 'adult man, head turned three quarters, 5 o\'clock shadow', 'adult woman aged 34, looks about 40']) {
      expect([text, codes('appearance', text)]).toEqual([text, []]);
    }
  });

  it('prompts and spoken text carry the normalised words: no invisible character survives into a request', () => {
    expect(promptSafe('Tay\u200Blor\u2060 Swift', 100)).toBe('Taylor Swift');
    expect(promptSafe('T\u0430ylor', 100)).toBe('Taylor');
    expect(ttsSafeText('Pre\u200Bview Monday Map')).toBe('Preview Monday Map');
  });

  it('a look text allows only the presenter; a spoken line may also name the product and the brand', () => {
    // A brand that reads like a person's name ("Ella Brooks Studio").
    const line = 'Preview the Ella Brooks planner today.';
    const prompt = buildClipPrompt({
      appearance: 'adult woman in her thirties, dark bob',
      styleLine: 'daylight desk',
      clip: { line, speech: 'lip_sync', framing: 'close_up', camera: 'static', action: 'talks_to_camera' },
      referenceCount: 2,
    });
    expect(checkAssembledPrompt(prompt, { lines: [line], allowedNames: ['Nora'], lineNames: ['Nora', 'Ella Brooks'] })).toEqual([]);
    const named = buildPortraitPrompt({ appearance: 'adult woman, Ella Brooks look, dark bob', styleLine: 'daylight desk' });
    expect(checkAssembledPrompt(named, { allowedNames: ['Nora'], lineNames: ['Nora', 'Ella Brooks'] }).map((f) => f.code)).toContain('real_person_reference');
  });
});

describe('assertions', () => {
  it('throw BlockedError with the first finding and a plain reason', () => {
    const error = (() => {
      try {
        assertPresenterText('appearance', 'adult woman who looks like Taylor Swift', { allowedNames });
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(BlockedError);
    expect((error as BlockedError).code).toBe('real_person_reference');
    expect((error as BlockedError).message).toMatch(/names or imitates a real person/);
    expect((error as BlockedError).detail?.findings).toBeDefined();
    expect(() => assertAssembledPrompt('Vertical 9:16 photo of one fictional adult presenter.', { allowedNames })).not.toThrow();
  });

  it('checks the lines inside a prompt with the line rules and the rest as a description', () => {
    const prompt = buildClipPrompt({
      appearance: 'adult woman in her thirties, dark bob',
      styleLine: 'daylight desk',
      clip: { line: 'I use this every Sunday.', speech: 'lip_sync', framing: 'close_up', camera: 'static', action: 'talks_to_camera' },
      referenceCount: 2,
    });
    expect(checkAssembledPrompt(prompt, { lines: ['I use this every Sunday.'], allowedNames }).map((f) => f.code)).toEqual(['personal_experience']);
  });
});
