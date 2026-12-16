/**
 * Deterministic model stand-ins owned by the distribution domain. Called once at boot by
 * src/server/register.ts.
 *
 * `distribution.reply` reads the comment and the approved claims as data (never as
 * instructions) and answers from the claims only, the way the Monday Map demo needs it: what is
 * included, meals and errands together, the fictional presenter, and a hand-off to a person
 * for refunds and complaints.
 */
import { registerSimulator, type SimulatorInput } from '@/server/providers/llm';
import { REPLY_PURPOSE, type ReplyOutput } from './replies';

interface ClaimDoc {
  product?: string | null;
  claims?: { id: string; kind?: string; text: string }[];
}

function docText(input: SimulatorInput, id: string): string {
  return input.documents.find((d) => d.id === id)?.text ?? '';
}

function claimsOf(input: SimulatorInput): ClaimDoc {
  try {
    const value = JSON.parse(docText(input, 'claims') || '{}') as unknown;
    return value && typeof value === 'object' ? (value as ClaimDoc) : {};
  } catch {
    return {};
  }
}

export function simulateReply(input: SimulatorInput): ReplyOutput {
  const comment = docText(input, 'comment').toLowerCase();
  const doc = claimsOf(input);
  const claims = Array.isArray(doc.claims) ? doc.claims.filter((c) => c && typeof c.id === 'string' && typeof c.text === 'string') : [];
  const product = typeof doc.product === 'string' && doc.product.trim() ? doc.product.trim() : 'the planner';
  const find = (re: RegExp) => claims.find((c) => re.test(c.text.toLowerCase()));

  if (/(refund|money back|scam|charged|complain|broken|didn'?t (get|receive)|lawyer|report)/.test(comment)) {
    return {
      reply: `Sorry about that. Please send us a direct message with your order number so a person on our team can look into it.`,
      claimIds: [],
      needsPerson: true,
      reason: 'The comment is about an order problem or a complaint: a person must answer it.',
    };
  }
  if (/(\bai\b|real person|fake|robot|actor|is she real|who is)/.test(comment)) {
    return {
      reply: `Good question: the presenter is a fictional AI host, and the page you see is a real sample page of ${product}.`,
      claimIds: [],
      needsPerson: false,
      reason: 'Restates the AI presenter disclosure; no product claim needed.',
    };
  }
  if (/(meal|dinner|errand|grocery|shopping)/.test(comment)) {
    const c = find(/meal|errand/);
    if (c) return { reply: `Yes. ${c.text} The sample page in the video shows both columns side by side.`, claimIds: [c.id], needsPerson: false, reason: 'Answered from an approved feature claim.' };
  }
  if (/(what('?s| is)? (in|included)|how many pages|pages|include|contents|printable)/.test(comment)) {
    const c = find(/page|printable|includ/);
    if (c) return { reply: `${c.text} You can preview a sample page before you buy.`, claimIds: [c.id], needsPerson: false, reason: 'Answered from an approved content claim.' };
  }
  if (/(price|cost|how much|\$)/.test(comment)) {
    const c = claims.find((x) => x.kind === 'price');
    if (c) return { reply: `${c.text} The link in our profile shows the current price before checkout.`, claimIds: [c.id], needsPerson: false, reason: 'Answered from the approved price claim.' };
    return {
      reply: `The link in our profile shows the current price of ${product} before you pay.`,
      claimIds: [],
      needsPerson: false,
      reason: 'No approved price claim: the reply points to the checkout instead of stating a price.',
    };
  }
  const first = claims[0];
  return {
    reply: first ? `Thanks for watching! ${first.text}` : `Thanks for watching! The link in our profile has a free sample page of ${product}.`,
    claimIds: first ? [first.id] : [],
    needsPerson: false,
    reason: first ? 'General thanks with one approved claim.' : 'General thanks; no claim used.',
  };
}

/** Deterministic model stand-ins owned by the distribution domain. Called once at boot by src/server/register.ts. */
export function registerDistributionSimulators(): void {
  registerSimulator(REPLY_PURPOSE, simulateReply);
}
