/**
 * Deterministic model stand-ins owned by the creative domain. Called once at boot by
 * src/server/register.ts.
 *
 * They read the same brief a real model gets (a JSON document of product facts, usable claims
 * and sample assets) and never act on its text: the brief is parsed as data and only its
 * fields are used. For Monday Map they return the presenters of REQUIREMENTS P2 and the
 * storyboards of C1 and C2 (the 20-second worked example, four scenes).
 */
import { registerSimulator, type SimulatorInput } from '@/server/providers/llm';
import type { PresenterProposal } from './presenters';
import type { ScriptOutput } from './scripts';
import { PRESENTER_TEMPLATES } from './types';

interface Brief {
  angle?: string;
  product?: { name?: string; kind?: string };
  offer?: { title?: string; priceLabel?: string | null; objections?: string[]; contents?: string[] } | null;
  usableClaims?: { id: string; kind?: string; text: string }[];
  sampleAssets?: { id: string; page: number }[];
  count?: number;
}

function briefOf(input: SimulatorInput): Brief {
  try {
    const value = JSON.parse(input.documents[0]?.text ?? '{}') as unknown;
    return value && typeof value === 'object' ? (value as Brief) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown, fallback: string): string => (typeof v === 'string' && v.trim() ? v.trim() : fallback);

/* ───────────── presenters ───────────── */

const EXTRA: Omit<PresenterProposal, 'fitReason'>[] = [
  {
    name: 'Theo',
    archetype: 'explainer',
    tagline: 'The quick setup guide',
    viewerSees: 'Thirty seconds from opening the file to the first filled row, with labels on each step.',
    whenToTest: 'When comments ask how to start.',
    appearance: 'Adult presenter shown as a name plate over the screen; no face.',
    voiceStyle: 'Brisk and clear. Captions only.',
    sourceMaterialRule: 'Show the approved sample page only; never the complete paid file.',
    continuityCheck: 'Same label style, cursor size and colors in every release.',
  },
  {
    name: 'Mara',
    archetype: 'organizer',
    tagline: 'The weekly planner',
    viewerSees: 'A Sunday planning session on the approved sample page, filled row by row.',
    whenToTest: 'For audiences that plan on paper.',
    appearance: 'Adult presenter, long braid, navy cardigan, kitchen table in daylight.',
    voiceStyle: 'Calm and practical. Captions and cleared music.',
    sourceMaterialRule: 'Use the approved sample page; highlight cells, never invent fields.',
    continuityCheck: 'Check hands, colors and the page against the references.',
  },
  {
    name: 'Ravi',
    archetype: 'skeptic',
    tagline: 'The price checker',
    viewerSees: 'One question about value answered with what is actually included.',
    whenToTest: 'When comments question the price.',
    appearance: 'Adult presenter, short beard, gray hoodie, close-up on the page.',
    voiceStyle: 'Direct and fair. Captions only. No invented savings.',
    sourceMaterialRule: 'Answer only from approved claims.',
    continuityCheck: 'Same framing and colors in every release.',
  },
  {
    name: 'Iris',
    archetype: 'organizer',
    tagline: 'The family organizer',
    viewerSees: 'Dinners and errands for a busy week, planned on one page.',
    whenToTest: 'For households that split errands.',
    appearance: 'Adult presenter, curly hair, yellow sweater, overhead desk shot.',
    voiceStyle: 'Warm and brief. Captions and cleared music.',
    sourceMaterialRule: 'Approved sample page only.',
    continuityCheck: 'Check face, hands and colors against the references.',
  },
  {
    name: 'Sam',
    archetype: 'explainer',
    tagline: 'The printing helper',
    viewerSees: 'How to print the page and where to keep it, in three labeled steps.',
    whenToTest: 'When people ask how the download works.',
    appearance: 'Name plate over a screen recording; no face.',
    voiceStyle: 'Step by step. Captions only.',
    sourceMaterialRule: 'Show the download flow with sample data only.',
    continuityCheck: 'Same labels and cursor in every release.',
  },
  {
    name: 'Lena',
    archetype: 'skeptic',
    tagline: 'The "does it fit" checker',
    viewerSees: 'Whether the page fits a real week, answered on the sample page.',
    whenToTest: 'When comments ask if it is too simple.',
    appearance: 'Adult presenter, glasses, green scarf, close-up on the page.',
    voiceStyle: 'Curious, plain words. Captions only.',
    sourceMaterialRule: 'Answer only from approved claims.',
    continuityCheck: 'Same framing and colors in every release.',
  },
  {
    name: 'Owen',
    archetype: 'organizer',
    tagline: 'The meal-first planner',
    viewerSees: 'Dinners planned first, errands placed around them.',
    whenToTest: 'For audiences who cook at home most nights.',
    appearance: 'Adult presenter, short red hair, flannel shirt, overhead desk shot.',
    voiceStyle: 'Friendly and concise. Captions and cleared music.',
    sourceMaterialRule: 'Approved sample page only; may add sample handwriting.',
    continuityCheck: 'Check hands, handwriting style and colors against the references.',
  },
];

export function simulatePresenters(input: SimulatorInput): { presenters: PresenterProposal[] } {
  const brief = briefOf(input);
  const name = str(brief.product?.name, 'the product');
  const software = brief.product?.kind === 'software';
  const count = typeof brief.count === 'number' && brief.count > 0 ? Math.min(10, Math.floor(brief.count)) : 3;
  const templates = PRESENTER_TEMPLATES.map((t) => ({
    name: t.name,
    archetype: t.archetype,
    tagline: t.tagline,
    viewerSees: t.viewerSees,
    whenToTest: t.whenToTest,
    appearance: t.appearance,
    voiceStyle: t.voiceStyle,
    sourceMaterialRule: t.sourceMaterialRule,
    continuityCheck: t.continuityCheck,
  }));
  const ordered = software ? [templates[1]!, templates[0]!, templates[2]!, ...EXTRA] : [...templates, ...EXTRA];
  const why: Record<string, string> = {
    organizer: `${name} has a visible layout, so the viewer should watch it go from blank to filled.`,
    explainer: `Setup is the likely objection for ${name}; a labeled walkthrough answers it.`,
    skeptic: `Answers one common buyer question about ${name} with a close-up of the real page.`,
    custom: `A different explanation of ${name}.`,
  };
  return { presenters: ordered.slice(0, count).map((p) => ({ ...p, fitReason: why[p.archetype] ?? why.custom! })) };
}

/* ───────────── scripts ───────────── */

/** Page 4 of the Monday Map sample: the weekly grid (fractions of the page). */
const GRID = {
  crop: { x: 0.06, y: 0.1, w: 0.88, h: 0.62 },
  thursdayDinner: { x: 0.245, y: 0.51, w: 0.333, h: 0.104 },
  wednesdayErrands: { x: 0.578, y: 0.407, w: 0.333, h: 0.104 },
  dinnerColumn: { x: 0.245, y: 0.16, w: 0.333, h: 0.76 },
  tacos: { x: 0.27, y: 0.565 },
  tortillas: { x: 0.598, y: 0.462 },
};

type Scene = ScriptOutput['scenes'][number];

function scene(partial: Partial<Scene> & Pick<Scene, 'startMs' | 'endMs' | 'onScreen' | 'line' | 'visualKind'>): Scene {
  return {
    sampleAssetId: null,
    crop: null,
    highlight: null,
    handwriting: [],
    zoom: 'none',
    claimIds: [],
    showsPrice: false,
    ...partial,
  };
}

export function simulateScript(input: SimulatorInput): ScriptOutput {
  const brief = briefOf(input);
  const name = str(brief.product?.name, str(brief.offer?.title, 'this product'));
  const price = typeof brief.offer?.priceLabel === 'string' && brief.offer.priceLabel ? brief.offer.priceLabel : null;
  const claims = brief.usableClaims ?? [];
  const layout = claims.find((c) => /meal|errand|dinner|column|together/i.test(c.text));
  const contents = claims.find((c) => c !== layout && /page|printable|include|planner/i.test(c.text));
  const samples = brief.sampleAssets ?? [];
  const sample = samples.find((s) => s.page === 4) ?? samples[0] ?? null;
  const pageKind = sample ? 'sample_page' : 'title_card';
  const noun = /planner/i.test(`${name} ${(brief.offer?.contents ?? []).join(' ')} ${contents?.text ?? ''}`) ? 'planner' : 'product';
  const offerLine = price ? `Preview ${name} and see the full ${price} ${noun}.` : `Preview ${name} and see the full ${noun}.`;
  const ids = (...c: ({ id: string } | undefined)[]) => c.filter((x): x is { id: string } => Boolean(x)).map((x) => x.id);

  if (brief.angle === 'worked_example') {
    return {
      scenes: [
        scene({
          startMs: 0,
          endMs: 3000,
          onScreen: 'Cropped sample of the planner. Ad and AI presenter labels visible',
          line: 'What needs to happen before Thursday dinner?',
          visualKind: pageKind,
          sampleAssetId: sample?.id ?? null,
          crop: sample ? GRID.crop : null,
          zoom: 'in',
        }),
        scene({
          startMs: 3000,
          endMs: 8000,
          onScreen: 'Highlight Thursday in the dinner column. Add "Tacos" as sample handwriting',
          line: 'Put dinner on the calendar first.',
          visualKind: pageKind,
          sampleAssetId: sample?.id ?? null,
          highlight: sample ? { ...GRID.thursdayDinner, label: 'Thursday' } : null,
          handwriting: sample ? [{ text: 'Tacos', ...GRID.tacos }] : [],
          claimIds: ids(layout),
        }),
        scene({
          startMs: 8000,
          endMs: 14000,
          onScreen: 'Move to the errand column on the same approved page. Write "Pick up tortillas" on Wednesday',
          line: 'Then put the grocery run one day earlier.',
          visualKind: pageKind,
          sampleAssetId: sample?.id ?? null,
          highlight: sample ? { ...GRID.wednesdayErrands, label: 'Wednesday' } : null,
          handwriting: sample ? [{ text: 'Tacos', ...GRID.tacos }, { text: 'Pick up tortillas', ...GRID.tortillas }] : [],
          claimIds: ids(layout),
        }),
        scene({
          startMs: 14000,
          endMs: 20000,
          onScreen: 'Zoom out to the approved preview. Show the verified offer and one call to action',
          line: offerLine,
          visualKind: 'offer_card',
          zoom: 'out',
          claimIds: ids(contents),
          showsPrice: Boolean(price),
        }),
      ],
      captionCopy: `A worked example with ${name}: dinner goes on the calendar first, then the grocery run one day earlier. Shown on an approved sample page by an AI presenter.`,
      ctaText: `Preview ${name}`,
    };
  }

  if (brief.angle === 'objection') {
    const question = str(brief.offer?.objections?.[0], 'Is this just another calendar?').slice(0, 120);
    return {
      scenes: [
        scene({ startMs: 0, endMs: 4000, onScreen: 'The presenter asks the question. Ad and AI presenter labels visible', line: question, visualKind: 'presenter_card' }),
        scene({
          startMs: 4000,
          endMs: 11000,
          onScreen: 'Close-up of the approved sample page',
          line: layout ? layout.text : 'Here is the actual page.',
          visualKind: pageKind,
          sampleAssetId: sample?.id ?? null,
          crop: sample ? GRID.crop : null,
          zoom: 'in',
          claimIds: ids(layout),
        }),
        scene({ startMs: 11000, endMs: 16000, onScreen: 'The verified offer and one call to action', line: offerLine, visualKind: 'offer_card', zoom: 'out', claimIds: ids(contents), showsPrice: Boolean(price) }),
      ],
      captionCopy: `${question} The answer, shown on an approved sample page of ${name}. AI presenter.`,
      ctaText: `Preview ${name}`,
    };
  }

  // Product tour (and custom): open on the two columns, say what is included and who it is for.
  return {
    scenes: [
      scene({
        startMs: 0,
        endMs: 4000,
        onScreen: 'The weekly page with both columns. Ad and AI presenter labels visible',
        line: layout ? layout.text : `This is ${name}.`,
        visualKind: pageKind,
        sampleAssetId: sample?.id ?? null,
        crop: sample ? GRID.crop : null,
        zoom: 'in',
        claimIds: ids(layout),
      }),
      scene({
        startMs: 4000,
        endMs: 9000,
        onScreen: 'Highlight the Dinner column, then the Errands column',
        line: 'Dinner on the left, errands on the right, one row per day.',
        visualKind: pageKind,
        sampleAssetId: sample?.id ?? null,
        highlight: sample ? { ...GRID.dinnerColumn, label: 'Dinner' } : null,
        claimIds: ids(layout),
      }),
      scene({
        startMs: 9000,
        endMs: 14000,
        onScreen: 'Presenter name plate with what is included',
        line: contents ? contents.text : 'Everything you need is on one printable page.',
        visualKind: 'presenter_card',
        claimIds: ids(contents),
      }),
      scene({
        startMs: 14000,
        endMs: 20000,
        onScreen: 'The verified offer and one call to action',
        line: `For anyone who plans the week on paper. ${offerLine}`,
        visualKind: 'offer_card',
        zoom: 'out',
        showsPrice: Boolean(price),
      }),
    ],
    captionCopy: `A tour of ${name}: what is included and who the printable version is for. Shown on an approved sample page by an AI presenter.`,
    ctaText: `Preview ${name}`,
  };
}

/** Deterministic model stand-ins owned by the creative domain. Called once at boot by src/server/register.ts. */
export function registerCreativeSimulators(): void {
  registerSimulator('creative.presenters', simulatePresenters);
  registerSimulator('creative.script', simulateScript);
}
