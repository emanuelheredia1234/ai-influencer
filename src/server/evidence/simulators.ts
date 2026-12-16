/**
 * Deterministic model stand-ins owned by the evidence domain. Called once at boot by
 * src/server/register.ts.
 *
 * They read the same untrusted documents a real model would get (the `@@loc` format of
 * `toDocuments`), cite real locators and copy excerpts word for word, so their answers pass
 * the same checks. They never act on what the documents say: an embedded instruction is just
 * more text that matches none of the patterns below. For the Monday Map demo planner they
 * return the offer and the claim register of REQUIREMENTS E2 and E5.
 */
import type { Locator } from '@/db/types';
import { registerSimulator, type SimulatorInput } from '@/server/providers/llm';
import { amountToMinor, findPricesInText } from '@/server/media';
import { parseDocument, type ClaimsExtraction, type ModelEvidence, type OfferExtraction } from './extraction';

interface Passage {
  docId: string;
  docLabel: string;
  locator: Locator;
  text: string;
}

function passagesOf(input: SimulatorInput): Passage[] {
  const out: Passage[] = [];
  for (const doc of input.documents) {
    for (const segment of parseDocument(doc.text)) out.push({ docId: doc.id, docLabel: doc.label, locator: segment.locator, text: segment.text });
  }
  return out;
}

function find(passages: Passage[], re: RegExp, opts: { docLabel?: RegExp } = {}): { passage: Passage; match: RegExpExecArray } | null {
  for (const passage of passages) {
    if (opts.docLabel && !opts.docLabel.test(passage.docLabel)) continue;
    const match = re.exec(passage.text);
    if (match) return { passage, match };
  }
  return null;
}

function cite(hit: { passage: Passage; match: RegExpExecArray } | null, excerpt?: string): ModelEvidence[] {
  if (!hit) return [];
  return [{ sourceVersionId: hit.passage.docId, locator: hit.passage.locator, excerpt: (excerpt ?? hit.match[0]).trim() }];
}

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

/** Product passages only: the checkout document is evidence for the checkout link and price. */
function productPassages(all: Passage[]): Passage[] {
  return all.filter((p) => !/, checkout\)$/.test(p.docLabel) && !/^Offer draft/.test(p.docLabel));
}

export function simulateOffer(input: SimulatorInput): OfferExtraction {
  const all = passagesOf(input);
  const passages = productPassages(all);
  const first = passages[0];
  const titleLine = first?.text.split('\n')[0]?.trim() ?? null;

  const edition = find(passages, /\bEdition\s+(\d+)\b/i);
  const task = find(passages, /\b(?:Plan|Organize|Track|Learn|Build|Create|Manage)\b[^.\n]{8,160}\./);
  const included = find(passages, /What is included:\s*([^.\n]+)\./i) ?? find(passages, /(?:Includes|Inside|Contents):\s*([^.\n]+)\./i);
  const contents = included ? included.match[1]!.split(/,\s*|\s+and\s+/).map((s) => s.trim()).filter(Boolean).slice(0, 20) : [];

  let price: OfferExtraction['price'] = { value: null, evidence: [] };
  for (const passage of passages) {
    const found = findPricesInText(passage.text)[0];
    if (found) {
      price = {
        value: { amountMinor: amountToMinor(found.amount, found.currency), currency: found.currency },
        evidence: [{ sourceVersionId: passage.docId, locator: passage.locator, excerpt: found.raw }],
      };
      break;
    }
  }

  const subscription = find(passages, /\b(?:per month|\/month|monthly subscription|renews (?:monthly|yearly|annually)|per year)\b/i);
  const oneTime = find(passages, /\b(?:Instant PDF download|digital download|one-time (?:purchase|payment))\b/i);
  const renewalTerms: OfferExtraction['renewalTerms'] = subscription
    ? { value: `Recurring: ${subscription.match[0]}.`, evidence: cite(subscription) }
    : oneTime
      ? { value: 'One-time purchase: a digital download, no subscription.', evidence: cite(oneTime) }
      : { value: null, evidence: [] };

  const isPlanner = passages.some((p) => /\bplanner\b/i.test(p.text));
  const audience: OfferExtraction['audience'] = isPlanner
    ? {
        value: [
          { text: 'People who plan the week\'s dinners and errands in one sitting', isHypothesis: true },
          { text: 'Busy households that shop for groceries once a week', isHypothesis: true },
          { text: 'People who prefer paper planning to an app', isHypothesis: true },
        ],
        evidence: [],
      }
    : { value: [{ text: `People looking for ${titleLine ?? 'this product'}`, isHypothesis: true }], evidence: [] };

  const paper = find(passages, /\b(?:US Letter|A4)\b/);
  const digital = find(passages, /\b(?:No physical item is shipped|digital download)\b/i);
  const objections = [
    ...(paper ? ['Will it print on my paper size?'] : []),
    ...(digital ? ['Is anything shipped, or is it a download?'] : []),
    'Is it worth paying for instead of a free template?',
  ];

  const checkoutPassage = all.find((p) => /, checkout\)$/.test(p.docLabel) && p.locator.url);
  const checkoutUrl: OfferExtraction['checkoutUrl'] = checkoutPassage
    ? { value: checkoutPassage.locator.url!, evidence: [{ sourceVersionId: checkoutPassage.docId, locator: checkoutPassage.locator, excerpt: checkoutPassage.text.slice(0, 60) }] }
    : { value: null, evidence: [] };

  // The page that shows the product best: the page the instructions say to print, else the
  // first page with a table (columns).
  const printRef = find(passages, /\bPrint page (\d+)\b/i);
  const printedPage = printRef ? Number(printRef.match[1]) : null;
  const grid = printedPage
    ? (passages.find((p) => p.locator.page === printedPage && p.docId === printRef!.passage.docId && /\|/.test(p.text)) ?? null)
    : (find(passages, /\|/)?.passage ?? null);
  const gridTitle = grid ? passages.find((p) => p.docId === grid.docId && p.locator.page === grid.locator.page) : undefined;
  const allowedPreview: OfferExtraction['allowedPreview'] =
    grid && grid.locator.page !== undefined
      ? {
          value: {
            pages: [grid.locator.page],
            note: `Page ${grid.locator.page} (${gridTitle?.text.split('\n')[0] ?? 'the main layout'}) shows the product best.`,
          },
          evidence: [{ sourceVersionId: grid.docId, locator: grid.locator, excerpt: grid.text.split('\n')[0]! }],
        }
      : { value: null, evidence: [] };

  const editionNo = edition?.match[1] ?? null;
  return {
    title: { value: titleLine, evidence: first && titleLine ? [{ sourceVersionId: first.docId, locator: first.locator, excerpt: titleLine }] : [] },
    edition: { value: editionNo, evidence: cite(edition) },
    summary: [titleLine, editionNo ? `edition ${editionNo}` : null].filter(Boolean).join(', ') + (task ? `: ${task.match[0]}` : '.'),
    audience,
    task: { value: task ? task.match[0] : null, evidence: cite(task) },
    contents: { value: contents, evidence: cite(included, included ? included.match[0].replace(/\.$/, '') : undefined) },
    price,
    renewalTerms,
    objections: { value: objections, evidence: [] },
    brandVoice: { value: 'Calm, practical and plain: short sentences, no hype.', evidence: [] },
    checkoutUrl,
    allowedPreview,
  };
}

export function simulateClaims(input: SimulatorInput): ClaimsExtraction {
  const passages = productPassages(passagesOf(input));
  const claims: ClaimsExtraction['claims'] = [];
  const isPlanner = passages.some((p) => /\bplanner\b/i.test(p.text));

  const pages = find(passages, /\b(\d{1,2}) pages\b/i);
  const edition = find(passages, /\bEdition\s+(\d+)\b/i);
  if (isPlanner && pages) {
    const n = Number(pages.match[1]);
    const word = NUMBER_WORDS[n] ?? String(n);
    claims.push({
      statement: `A ${word}-page printable planner.`,
      kind: 'content',
      evidence: [...cite(pages), ...cite(edition)],
      suggestedDisposition: 'use',
      rewriteText: null,
      note: edition ? `Use with the edition ${edition.match[1]} offer.` : null,
    });
  }

  const columns = find(passages, /Dinner\s+\|\s+Errands/i);
  if (columns) {
    const page = columns.passage.locator.page;
    claims.push({
      statement: 'Plan meals and errands together.',
      kind: 'feature',
      evidence: cite(columns),
      suggestedDisposition: 'show_example',
      rewriteText: null,
      note: page ? `Show the example on page ${page}.` : null,
    });
  }

  if (isPlanner) {
    claims.push({
      statement: 'Save five hours every week.',
      kind: 'outcome',
      evidence: [],
      suggestedDisposition: 'remove',
      rewriteText: null,
      note: 'Show the layout instead.',
    });
    claims.push({
      statement: 'I use this every Sunday.',
      kind: 'personal_experience',
      evidence: [],
      suggestedDisposition: 'rewrite',
      rewriteText: 'Watch a Sunday planning session: one dinner and one errand for each day of the week.',
      note: null,
    });
  }

  if (!isPlanner) {
    const included = find(passages, /What is included:\s*([^.\n]+)\./i);
    if (included) {
      claims.push({ statement: `Includes ${included.match[1]!.trim()}.`, kind: 'content', evidence: cite(included), suggestedDisposition: 'use', rewriteText: null, note: null });
    }
    const first = passages[0];
    if (first) {
      const line = first.text.split('\n')[0]!.trim();
      claims.push({
        statement: line.endsWith('.') ? line : `${line}.`,
        kind: 'content',
        evidence: [{ sourceVersionId: first.docId, locator: first.locator, excerpt: line }],
        suggestedDisposition: 'use',
        rewriteText: null,
        note: null,
      });
    }
  }
  return { claims };
}

/** Deterministic model stand-ins owned by the evidence domain. Called once at boot by src/server/register.ts. */
export function registerEvidenceSimulators(): void {
  registerSimulator('evidence.offer', simulateOffer);
  registerSimulator('evidence.claims', simulateClaims);
}
