/**
 * Deterministic redaction of request text (REQUIREMENTS N1: "Remove names").
 *
 * Runs before anything is stored or sent to a model. Pure: no database, no clock, no model.
 * It removes what it can recognise by pattern and leaves a placeholder in its place:
 *
 * - email addresses → [email]
 * - phone numbers (7–15 digits with separators or a leading +) → [phone]
 * - web links → [link]
 * - @handles → [handle]
 * - street addresses ("12 Elm Street") → [address]
 * - names: the author's own name when the import supplied one (every token, anywhere in the
 *   text), names introduced by a phrase ("my name is", "I'm", "thanks,", "regards,",
 *   "my husband", "Mrs."), a signature line at the end ("- Maria G."), and common first names
 *   written with a capital letter (with a following capitalised surname) → [name]
 *
 * Only counts of what was removed are returned, never the removed values.
 */

export type RedactionKind = 'email' | 'phone' | 'link' | 'handle' | 'address' | 'name';

export interface RedactionResult {
  text: string;
  removed: Record<RedactionKind, number>;
  /** True when anything was replaced. */
  changed: boolean;
}

export interface RedactOptions {
  /** Names known to belong to the author or other people in this item (CSV "name" column). */
  knownNames?: readonly string[];
}

/** Common first names. Words that are also ordinary English words (Will, May, Mark, Bill, Rose…) are left out on purpose. */
const FIRST_NAMES = new Set(
  [
    'aaron', 'abigail', 'adam', 'adrian', 'ahmed', 'aisha', 'alan', 'albert', 'alex', 'alexander', 'alexandra', 'alice', 'alicia',
    'alison', 'amanda', 'amelia', 'amy', 'ana', 'andrea', 'andrew', 'angela', 'anna', 'anne', 'anthony', 'antonio', 'arthur',
    'ashley', 'barbara', 'benjamin', 'beth', 'betty', 'brandon', 'brenda', 'brian', 'bruce', 'carlos', 'carol', 'caroline',
    'catherine', 'charles', 'charlotte', 'chloe', 'chris', 'christina', 'christine', 'christopher', 'cynthia', 'daniel',
    'david', 'deborah', 'debra', 'dennis', 'diana', 'diane', 'donald', 'donna', 'dorothy', 'douglas', 'edward', 'elena',
    'elizabeth', 'ella', 'emily', 'emma', 'eric', 'ethan', 'eva', 'fatima', 'fernando', 'frances', 'gabriel', 'gary',
    'george', 'gloria', 'greg', 'gregory', 'hannah', 'harold', 'heather', 'helen', 'henry', 'isabella', 'jack', 'jacob',
    'james', 'jane', 'janet', 'jason', 'javier', 'jeff', 'jeffrey', 'jennifer', 'jeremy', 'jessica', 'joan', 'john',
    'jonathan', 'jorge', 'jose', 'joseph', 'joshua', 'juan', 'judith', 'julia', 'julie', 'justin', 'karen', 'katherine',
    'kathleen', 'kathy', 'keith', 'kelly', 'kenneth', 'kevin', 'kimberly', 'larry', 'laura', 'lauren', 'linda', 'lisa',
    'lucas', 'luis', 'madison', 'manuel', 'margaret', 'maria', 'marie', 'marilyn', 'martha', 'mary', 'matthew', 'megan',
    'melissa', 'michael', 'michelle', 'miguel', 'mohammed', 'muhammad', 'nancy', 'natalie', 'nathan', 'nicholas', 'nicole',
    'noah', 'nora', 'olivia', 'pamela', 'patricia', 'patrick', 'paul', 'peter', 'priya', 'rachel', 'raj', 'ralph', 'raymond',
    'rebecca', 'richard', 'robert', 'roger', 'ronald', 'ryan', 'samantha', 'samuel', 'sandra', 'sara', 'sarah', 'scott',
    'sean', 'sharon', 'shirley', 'sofia', 'sophia', 'stephanie', 'stephen', 'steven', 'susan', 'teresa', 'thomas', 'timothy',
    'tom', 'tyler', 'victoria', 'virginia', 'walter', 'wei', 'william', 'zachary',
  ],
);

/** Words that look like a capitalised name but are not one (sentence starts, days, months, brands of paint aside). */
const NOT_A_SURNAME = new Set([
  'i', 'the', 'a', 'an', 'and', 'or', 'but', 'my', 'our', 'we', 'you', 'he', 'she', 'they', 'it', 'this', 'that', 'is', 'was',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'january', 'february', 'march', 'april',
  'june', 'july', 'august', 'september', 'october', 'november', 'december', 'here', 'there', 'thanks', 'thank', 'hi', 'hello',
]);

/** A capitalised word, any script ("Hector", "José", "García", "O'Neil"). Needs the `u` flag. */
const NAME_WORD = "\\p{Lu}[\\p{L}'\\-]{1,30}";
/** Any word, any case: used only right after an explicit introduction ("my name is maria"). */
const ANY_WORD = "\\p{L}[\\p{L}'\\-]{1,30}";

/** Lower-case words that follow an introduction without being a name ("my name is not important", "call me back"). */
const NOT_A_NAME_LOWER = new Set([
  'and', 'or', 'but', 'so', 'if', 'not', 'no', 'just', 'also', 'from', 'in', 'at', 'on', 'of', 'to', 'for', 'with', 'by', 'about',
  'here', 'there', 'back', 'when', 'if', 'please', 'asap', 'later', 'tomorrow', 'today', 'anytime', 'any', 'the', 'a', 'an', 'is',
  'was', 'and', 'i', 'im', "i'm", 'my', 'we', 'you', 'it', 'this', 'that', 'what', 'how', 'why', 'need', 'needs', 'want', 'wants',
  'have', 'has', 'had', 'am', 'are', 'be', 'been', 'will', 'would', 'can', 'could', 'should', 'do', 'does', 'did', 'too', 'very',
  'really', 'new', 'trying', 'looking', 'wondering', 'asking', 'painting', 'going', 'getting',
]);

/** Lower-case and without accents, for comparing with the word lists ("José" → "jose"). */
function fold(word: string): string {
  return word.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

function isCapitalised(word: string): boolean {
  return /^\p{Lu}/u.test(word);
}
const PLACEHOLDER: Record<RedactionKind, string> = {
  email: '[email]',
  phone: '[phone]',
  link: '[link]',
  handle: '[handle]',
  address: '[address]',
  name: '[name]',
};

function emptyCounts(): Record<RedactionKind, number> {
  return { email: 0, phone: 0, link: 0, handle: 0, address: 0, name: 0 };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Split a supplied name into tokens worth removing ("Maria G. Lopez" → Maria, Lopez). */
function nameTokens(names: readonly string[]): string[] {
  const out = new Set<string>();
  for (const name of names) {
    for (const token of name.split(/[\s,;]+/)) {
      const clean = token.replace(/[^\p{L}'\-]/gu, '');
      if (clean.length >= 2) out.add(clean);
    }
  }
  // Longest first, so "Mariana" is replaced before "Maria".
  return [...out].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

export function redactText(input: string, opts: RedactOptions = {}): RedactionResult {
  const removed = emptyCounts();
  let text = input.normalize('NFC');

  const replace = (kind: RedactionKind, re: RegExp, keep?: (match: string, ...groups: (string | undefined)[]) => string | null) => {
    text = text.replace(re, (match: string, ...rest: unknown[]) => {
      // rest = capture groups (string | undefined), then the offset (number), then the input.
      const offsetAt = rest.findIndex((g) => typeof g === 'number');
      const groups = (offsetAt >= 0 ? rest.slice(0, offsetAt) : rest) as (string | undefined)[];
      if (keep) {
        const replacement = keep(match, ...groups);
        if (replacement === null) return match;
        removed[kind]++;
        return replacement;
      }
      removed[kind]++;
      return PLACEHOLDER[kind];
    });
  };

  // 1. Emails (before handles and links, which would otherwise take parts of them).
  replace('email', /[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+/g);
  replace('email', /\b[A-Za-z0-9._%+\-]+\s*(?:\(at\)|\[at\]|\sat\s)\s*[A-Za-z0-9\-]+\s*(?:\(dot\)|\[dot\]|\sdot\s)\s*[A-Za-z]{2,}\b/gi);

  // 2. Links.
  replace('link', /\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi);

  // 3. Handles (@name), but not the "@" of a price or a lone symbol.
  replace('handle', /(^|[^\w@])@[A-Za-z0-9_.]{2,30}/g, (match, lead) => `${lead}${PLACEHOLDER.handle}`);

  // 4. Phone numbers: 7–15 digits with separators, not a date and not a measurement.
  replace('phone', /(?<![\w$€£])\+?\(?\d[\d\s().\-]{5,20}\d(?![\w%])/g, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(match.trim())) return null; // ISO date
    if (/^\d{1,2}[./]\d{1,2}[./]\d{2,4}$/.test(match.trim())) return null; // local date
    const hasSeparator = /[\s().\-]/.test(match.trim()) || match.trim().startsWith('+');
    if (!hasSeparator && digits.length < 10) return null; // a plain number such as 1250000
    const lead = /^\s/.test(match) ? ' ' : '';
    return `${lead}${PLACEHOLDER.phone}`;
  });

  // 5. Street addresses.
  replace(
    'address',
    /\b\d{1,5}\s+(?:[A-Z][a-z]+\s+){1,3}(?:Street|St|Avenue|Ave|Road|Rd|Lane|Ln|Drive|Dr|Boulevard|Blvd|Court|Ct|Way|Place|Pl)\b\.?/g,
  );

  // 6. Names the import supplied (the author column), wherever they appear.
  for (const token of nameTokens(opts.knownNames ?? [])) {
    replace('name', new RegExp(`(?<![\\p{L}\\[])${escapeRegExp(token)}(?![\\p{L}\\]])`, 'giu'));
  }

  // 7. Names introduced by a phrase. The word after the phrase is read in any case here; which
  //    case counts as a name depends on the phrase (see below).
  const introduced = new RegExp(
    `(?<![\\p{L}])(my name is|my name's|this is|i am|i'm|i’m|im|call me|thanks|thank you|cheers|regards|best|signed|from|cc|my (?:husband|wife|partner|son|daughter|friend|neighbou?r|boss|client|customer|mom|mum|dad|brother|sister)|(?:mr|mrs|ms|miss|dr)\\.?)([ \\t]*[,:]?[ \\t]*\\r?\\n[ \\t]*|,?[ \\t]+)(${ANY_WORD})([ \\t]+${ANY_WORD})?`,
    'giu',
  );
  replace('name', introduced, (match, lead, gap, first, second) => {
    const firstFold = fold(first!);
    const leadLower = lead!.toLowerCase().replace('’', "'");
    const isTitle = /^(?:mr|mrs|ms|miss|dr)\.?$/.test(leadLower);
    const isRelation = /^my\s/.test(leadLower);
    // "my name is maria lopez": an explicit introduction names someone whatever the case.
    const isIntroduction = /^(?:my name is|my name's|call me)$/.test(leadLower);
    // "I'm Hector Ramirez": a capitalised word after "I'm" / "I am" is a name ("I'm painting" is not).
    const isSelfIntro = /^(?:i am|i'm|im)$/.test(leadLower);
    // A sign-off names someone only with a comma or a line break: "the best Paint" does not.
    const isSignOff = /^(?:signed|regards|cheers|thanks|thank you|best)$/.test(leadLower) && /[,\n]/.test(gap!);
    if (NOT_A_SURNAME.has(firstFold) || NOT_A_NAME_LOWER.has(firstFold)) return null;
    if (!isCapitalised(first!) && !isIntroduction) return null;
    if (!isTitle && !isRelation && !isIntroduction && !isSelfIntro && !isSignOff && !FIRST_NAMES.has(firstFold)) return null;
    const secondWord = second?.trim() ?? '';
    const secondFold = fold(secondWord);
    const secondIsName =
      secondWord !== '' &&
      !NOT_A_SURNAME.has(secondFold) &&
      !NOT_A_NAME_LOWER.has(secondFold) &&
      (isCapitalised(secondWord) || (isIntroduction && !isCapitalised(first!)));
    return `${lead}${gap}${PLACEHOLDER.name}${secondIsName ? '' : (second ?? '')}`;
  });

  // 8. A signature at the very end: "- Maria", "— Maria G.", "~Tom".
  replace('name', new RegExp(`(\\s[-–—~]\\s?)(${NAME_WORD}(?:\\s+\\p{Lu}\\.?|\\s+${NAME_WORD})?)\\.?\\s*$`, 'u'), (match, dash, who) => {
    const first = fold(who!.split(/\s+/)[0]!);
    if (NOT_A_SURNAME.has(first)) return null;
    return `${dash}${PLACEHOLDER.name}`;
  });

  // 9. Common first names written with a capital (accents ignored), with a following capitalised
  //    surname or initial. Word by word, so a capitalised word before the name ("Ask Sarah Kim",
  //    "Hi Maria") does not hide it.
  {
    const word = new RegExp(`(?<![\\p{L}\\[])${NAME_WORD}(?![\\p{L}\\]])`, 'gu');
    const surnameAfter = new RegExp(`^\\s+(?:${NAME_WORD}|\\p{Lu}\\.)(?![\\p{L}\\]])`, 'u');
    let out = '';
    let at = 0;
    for (const m of text.matchAll(word)) {
      if (m.index < at || !FIRST_NAMES.has(fold(m[0]))) continue;
      let end = m.index + m[0].length;
      const next = surnameAfter.exec(text.slice(end));
      if (next && !NOT_A_SURNAME.has(fold(next[0].trim().replace(/\.$/, '')))) end += next[0].length;
      out += text.slice(at, m.index) + PLACEHOLDER.name;
      removed.name++;
      at = end;
    }
    text = out + text.slice(at);
  }

  // Placeholders that ended up next to each other collapse into one.
  text = text.replace(/\[name\](?:\s+\[name\])+/g, '[name]');

  const changed = Object.values(removed).some((n) => n > 0);
  return { text, removed, changed };
}

/** True when the text still contains something that looks like contact details. */
export function containsContactDetails(text: string): boolean {
  const { removed } = redactText(text);
  return removed.email + removed.phone + removed.link + removed.handle + removed.address > 0;
}
