import { randomBytes } from 'node:crypto';

/** Prefix per record type. IDs are opaque, sortable by nothing, and safe to show in URLs. */
export const ID_PREFIX = {
  user: 'usr',
  workspace: 'ws',
  session: 'ses',
  invite: 'inv',
  connectedAccount: 'acct',
  rightsGrant: 'rg',
  automationScope: 'scope',
  product: 'prod',
  source: 'src',
  sourceVersion: 'sv',
  sourceSegment: 'seg',
  offerVersion: 'offer',
  claim: 'clm',
  claimEvidence: 'ev',
  conflict: 'cfl',
  asset: 'ast',
  concept: 'cpt',
  requestTheme: 'thm',
  requestEvidence: 'req',
  demandSignal: 'sig',
  signup: 'sgn',
  presenter: 'pres',
  presenterVersion: 'pv',
  assignment: 'asg',
  campaign: 'cmp',
  creative: 'crv',
  scriptRevision: 'scr',
  render: 'rnd',
  presenterGeneration: 'pgen',
  qualityReview: 'qr',
  publication: 'pub',
  platformMetric: 'pm',
  replyDraft: 'rep',
  landingPage: 'lp',
  landingPageVersion: 'lpv',
  link: 'lnk',
  click: 'clk',
  visitorSession: 'vs',
  sessionClick: 'sc',
  event: 'evt',
  experiment: 'exp',
  attribution: 'attr',
  order: 'ord',
  paymentEvent: 'pe',
  refund: 'rf',
  dispute: 'dsp',
  entitlement: 'ent',
  delivery: 'dlv',
  ledgerEntry: 'led',
  sellerFeedRecord: 'sfr',
  budget: 'bud',
  costReservation: 'res',
  job: 'job',
  activity: 'act',
  access: 'acc',
  aiRequest: 'air',
  attention: 'att',
  decision: 'dec',
  approval: 'apr',
  hold: 'hold',
  dependency: 'dep',
} as const;

export type IdKind = keyof typeof ID_PREFIX;

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Random lowercase base32 string of `length` characters (5 bits of entropy each). */
export function randomToken(length = 16): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i]! & 31];
  return out;
}

/** New opaque ID, e.g. `ord_k3j2…` (80 bits of entropy). */
export function newId(kind: IdKind): string {
  return `${ID_PREFIX[kind]}_${randomToken(16)}`;
}

/** Long unguessable token for public URLs and cookies (160 bits). */
export function newSecretToken(): string {
  return randomToken(32);
}

/** Lowercase, hyphenated, URL-safe slug. */
export function slugify(input: string, maxLength = 48): string {
  const slug = input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return slug || 'item';
}
