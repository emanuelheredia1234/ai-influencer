/**
 * Deterministic model stand-ins owned by the creation domain. Called once at boot by
 * src/server/register.ts.
 *
 * They read the same untrusted documents a real model would get and only match patterns in
 * them; an instruction planted in a request is just text that matches none of the rules. For
 * the demo they produce the paint example of REQUIREMENTS N6: themes about estimating paint, the
 * "Paint estimating worksheet" concept and a one-room worksheet whose arithmetic checks out.
 */
import { listSimulatedPurposes, registerSimulator, type SimulatorInput } from '@/server/providers/llm';
import type { ConceptAnswer, SampleAnswer, ThemesAnswer } from './types';

interface ThemeRule {
  task: string;
  summary: string;
  match: (text: string) => boolean;
}

const PAINTISH = /\b(paint|painting|gallons?|coats?|primer|walls?|ceilings?|trim|roller)\b/i;

const PAINT_RULES: ThemeRule[] = [
  {
    task: 'Price a painting job for a client',
    summary: 'People who paint for others ask how to turn a room into a quote: labor hours, materials and a price they can defend.',
    match: (t) => /\b(quote|quoting|bid|charge|labou?r|per hour|hourly|client)\b/i.test(t) && PAINTISH.test(t),
  },
  {
    task: 'Estimate how much paint a room needs',
    summary: 'People ask how many gallons to buy for a room, how to leave out doors and windows, and how many coats to plan for, so they avoid a second trip or leftover cans.',
    match: (t) => PAINTISH.test(t) && /\b(how much|how many|estimate|estimating|enough|buy|bought|cover|coverage|square f(ee|oo)t|sq ?ft|leftover|ran out|run out|second trip)\b/i.test(t),
  },
  {
    task: 'Choose a paint finish for each room',
    summary: 'People ask which sheen to use where (matte, eggshell, satin, gloss) and whether it changes how much paint they need.',
    match: (t) => /\b(finish|sheen|gloss|matte|eggshell|satin|semi-gloss)\b/i.test(t),
  },
];

export function simulateThemes(input: SimulatorInput): ThemesAnswer {
  const groups = new Map<string, { rule: ThemeRule; ids: string[] }>();
  const other: string[] = [];
  for (const doc of input.documents) {
    const rule = PAINT_RULES.find((r) => r.match(doc.text));
    if (!rule) {
      other.push(doc.id);
      continue;
    }
    const group = groups.get(rule.task) ?? { rule, ids: [] };
    group.ids.push(doc.id);
    groups.set(rule.task, group);
  }
  const themes: ThemesAnswer['themes'] = PAINT_RULES.filter((r) => groups.has(r.task)).map((r) => ({
    task: r.task,
    summary: r.summary,
    evidenceIds: groups.get(r.task)!.ids,
  }));
  if (other.length > 0) {
    themes.push({
      task: 'Get a recurring question answered',
      summary: 'Requests that do not share a task with the others yet. Review them by hand before choosing a problem.',
      evidenceIds: other,
    });
  }
  return { themes };
}

const PAINT_CONCEPT: ConceptAnswer = {
  title: 'Paint estimating worksheet',
  problem:
    'People painting a room cannot tell how much paint to buy. They guess, then either make a second trip to the store or are left with unopened cans.',
  missingFeature:
    'A worked example that subtracts doors and windows before dividing by the coverage on the can: the step free calculators hide, and one a presenter can show on screen.',
  sampleQuestion: 'Would you use a one-page worksheet that tells you how many gallons a room needs before you go to the store?',
  plannedSample: 'One blank room worksheet with clearly labeled quantities (wall lengths, ceiling height, doors, windows, coats, coverage per gallon) and one worked example.',
  decisionRule:
    'Share the sample with 25 people. Build the full worksheet pack only if at least 5 ask for the full product within 14 days; with fewer than 2 requests, drop the concept; in between, interview two people who stopped halfway and revise the sample.',
};

const PAINT_SOFTWARE_CONCEPT: ConceptAnswer = {
  title: 'Paint estimating demo project',
  problem: 'Painters who quote jobs redo the same area and paint arithmetic for every room, and small mistakes become lost money.',
  missingFeature: 'A demo project that shows the room-by-room estimate filling in as measurements are entered, with doors and windows subtracted.',
  sampleQuestion: 'Would you try a demo project with sample rooms to see whether the estimate matches how you work?',
  plannedSample: 'An authorized demo project with sample data: one sample house of three rooms, no customer accounts.',
  decisionRule:
    'Count trial activations (a demo estimate completed) separately from first subscription payments. Continue only if at least 5 of the first 25 trials complete an estimate within 14 days.',
};

function taskFrom(input: SimulatorInput): string | null {
  for (const doc of input.documents) {
    const m = /^Task:\s*(.{3,160})$/m.exec(doc.text);
    if (m) return m[1]!.trim();
  }
  return null;
}

export function simulateConcept(input: SimulatorInput): ConceptAnswer {
  const software = /Route: software/.test(input.instruction);
  const isPaint = input.documents.some((d) => PAINTISH.test(d.text));
  if (isPaint) return software ? PAINT_SOFTWARE_CONCEPT : PAINT_CONCEPT;
  const task = taskFrom(input) ?? 'Finish a recurring task';
  return {
    title: `${task.replace(/\.$/, '')} worksheet`.slice(0, 120),
    problem: `People repeatedly ask how to ${task.charAt(0).toLowerCase()}${task.slice(1).replace(/\.$/, '')}, and the answers they find leave out a step.`,
    missingFeature: 'One worked example that shows every step in order.',
    sampleQuestion: 'Would you use a one-page worksheet for this before buying anything?',
    plannedSample: software ? 'An authorized demo project with sample data.' : 'One blank worksheet with labeled quantities and one worked example.',
    decisionRule: 'Share the sample with 20 people. Continue only if at least 4 ask for the full product within 14 days; otherwise drop or rework the concept.',
  };
}

const PAINT_SAMPLE: SampleAnswer = {
  title: 'Room paint estimate: sample worksheet',
  intro: 'Fill in one room. The worksheet tells you how many gallons of wall paint to buy, with doors and windows left out.',
  instructions: [
    'Measure the length of each wall in feet and the ceiling height.',
    'Measure each door and window: width times height.',
    'Read the coverage per gallon on the paint can (often 350 to 400 square feet).',
    'Add the wall lengths, multiply by the height, then subtract doors and windows.',
    'Multiply by the number of coats, divide by the coverage, and round up to whole gallons.',
  ],
  fields: [
    { label: 'Wall lengths added together', unit: 'ft', hint: 'Walk the room once with a tape measure.' },
    { label: 'Ceiling height', unit: 'ft', hint: 'Floor to ceiling.' },
    { label: 'Doors (width x height, each)', unit: 'sq ft', hint: 'A standard door is about 3 x 7 ft.' },
    { label: 'Windows (width x height, each)', unit: 'sq ft', hint: 'Measure the opening, not the frame.' },
    { label: 'Number of coats', unit: 'coats', hint: 'Two coats for a color change.' },
    { label: 'Coverage per gallon (from the can)', unit: 'sq ft/gal', hint: 'Printed on the label.' },
    { label: 'Net wall area', unit: 'sq ft', hint: 'Walls minus doors and windows.' },
    { label: 'Gallons to buy (rounded up)', unit: 'gal', hint: 'Round up, never down.' },
  ],
  example: {
    description: 'A 12 x 14 ft bedroom with an 8 ft ceiling, one 3 x 7 ft door, two 3 x 5 ft windows, two coats, 350 sq ft per gallon.',
    steps: [
      { label: 'Wall lengths added together', expression: '2 * (12 + 14)', result: 52, unit: 'ft' },
      { label: 'Wall area before openings', expression: '52 * 8', result: 416, unit: 'sq ft' },
      { label: 'Door and windows', expression: '3 * 7 + 2 * (3 * 5)', result: 51, unit: 'sq ft' },
      { label: 'Net wall area', expression: '416 - 51', result: 365, unit: 'sq ft' },
      { label: 'Paint for two coats', expression: '365 * 2 / 350', result: 2.09, unit: 'gal' },
      { label: 'Gallons to buy', expression: 'ceil(365 * 2 / 350)', result: 3, unit: 'gal' },
    ],
  },
};

const PAINT_DEMO_SAMPLE: SampleAnswer = {
  title: 'Paint estimating demo project: sample house',
  intro: 'An authorized demo project with sample data only. Enter the sample rooms and compare the estimate with your own.',
  instructions: [
    'Open the demo project; it contains sample data only, no customer accounts.',
    'Enter the three sample rooms below as you would on a real job.',
    'Check the net wall area and gallons the demo calculates against the worked example.',
    'Trial activation counts when one full estimate is completed; it is not a subscription.',
  ],
  fields: [
    { label: 'Room wall lengths added together', unit: 'ft', hint: 'Per room.' },
    { label: 'Ceiling height', unit: 'ft', hint: 'Per room.' },
    { label: 'Openings (doors and windows)', unit: 'sq ft', hint: 'Per room.' },
    { label: 'Coats', unit: 'coats', hint: 'For the whole job.' },
    { label: 'Coverage per gallon', unit: 'sq ft/gal', hint: 'From the can.' },
  ],
  example: {
    description: 'Sample house: three rooms of 52, 44 and 36 ft of wall, 8 ft ceilings, 51, 36 and 21 sq ft of openings, two coats, 350 sq ft per gallon.',
    steps: [
      { label: 'Wall area, all rooms', expression: '(52 + 44 + 36) * 8', result: 1056, unit: 'sq ft' },
      { label: 'Openings, all rooms', expression: '51 + 36 + 21', result: 108, unit: 'sq ft' },
      { label: 'Net wall area', expression: '1056 - 108', result: 948, unit: 'sq ft' },
      { label: 'Gallons to buy', expression: 'ceil(948 * 2 / 350)', result: 6, unit: 'gal' },
    ],
  },
};

export function simulateSample(input: SimulatorInput): SampleAnswer {
  const software = /software route/i.test(input.instruction);
  const isPaint = input.documents.some((d) => PAINTISH.test(d.text));
  if (isPaint) return software ? PAINT_DEMO_SAMPLE : PAINT_SAMPLE;
  const idea = /^Product idea:\s*(.{3,100})$/m.exec(input.documents[0]?.text ?? '')?.[1]?.trim() ?? 'Worksheet';
  return {
    title: `${idea}: sample`.slice(0, 120),
    intro: 'Fill in the quantities below; the worked example shows each step.',
    instructions: ['Write down each quantity with its unit.', 'Follow the worked example step by step.', 'Round up at the end.'],
    fields: [
      { label: 'Quantity per item', unit: 'units', hint: 'How much one item needs.' },
      { label: 'Number of items', unit: 'items', hint: 'How many you have.' },
      { label: 'Total needed', unit: 'units', hint: 'Quantity times items.' },
    ],
    example: {
      description: 'Six items that need 2.5 units each.',
      steps: [{ label: 'Total needed', expression: '2.5 * 6', result: 15, unit: 'units' }],
    },
  };
}

/** Deterministic model stand-ins owned by the creation domain. Called once at boot by src/server/register.ts. */
export function registerCreationSimulators(): void {
  registerSimulator('creation.themes', simulateThemes);
  registerSimulator('creation.concept', simulateConcept);
  registerSimulator('creation.sample', simulateSample);
}

/**
 * Make sure the stand-ins exist in this module instance. Next bundles server actions apart from
 * the instrumentation hook that runs `registerAll()`, and the simulator registry is a module
 * variable, so a model call made from a page or action could otherwise find no handler. A
 * handler already registered (for example a test's replacement) is left as it is.
 */
export function ensureCreationSimulators(): void {
  const present = new Set(listSimulatedPurposes());
  if (!present.has('creation.themes')) registerSimulator('creation.themes', simulateThemes);
  if (!present.has('creation.concept')) registerSimulator('creation.concept', simulateConcept);
  if (!present.has('creation.sample')) registerSimulator('creation.sample', simulateSample);
}
