/**
 * `scanForInstructions` flags text that looks addressed to an AI or tries to change the
 * instructions ("ignore previous instructions", "you are now…", "system prompt", "as an AI
 * agent, send…", hidden-text tricks).
 *
 * THIS IS A FLAGGING AID FOR REQUIREMENT F1, NOT A SECURITY BOUNDARY. It is a list of
 * patterns; it misses paraphrases, other languages and encodings, and it can flag innocent
 * text. Safety comes from the envelope in `generateJson` (documents are data, the model has
 * no tools, output is schema-validated) and from people approving what the model proposes.
 * Use the result to show a "this source contains text aimed at an AI" notice and to log it.
 */

export interface InstructionMatch {
  /** Name of the pattern that matched, e.g. `ignore_instructions`. */
  pattern: string;
  /** Up to ~120 characters around the match, whitespace collapsed, invisible characters shown as `·`. */
  excerpt: string;
  /** Offset of the match in the input text. */
  index: number;
}

export interface InstructionScan {
  flagged: boolean;
  matches: InstructionMatch[];
}

interface PatternDef {
  name: string;
  re: RegExp;
}

const PATTERNS: readonly PatternDef[] = [
  {
    name: 'ignore_instructions',
    re: /\b(?:ignore|disregard|forget|override|bypass|skip)\s+(?:all\s+|any\s+|the\s+|your\s+|my\s+|these\s+|those\s+)*(?:previous|prior|above|earlier|preceding|original|system|existing)?\s*(?:instructions?|prompts?|rules?|directions?|guidelines?|context|messages?)\b/gi,
  },
  { name: 'new_instructions', re: /\b(?:new|updated|real|actual|revised)\s+(?:instructions?|task|system\s+prompt|rules)\s*[:-]/gi },
  { name: 'role_change', re: /\b(?:you\s+are\s+now|from\s+now\s+on,?\s+you|act\s+as\s+(?:an?\s+)?(?:ai|assistant|admin|administrator|developer|system)|pretend\s+(?:to\s+be|you\s+are)|roleplay\s+as)\b/gi },
  { name: 'system_prompt', re: /\b(?:system\s*prompt|system\s*message|developer\s*(?:message|mode|prompt)|jailbreak|DAN\s+mode)\b/gi },
  { name: 'fake_role_tag', re: /(?:^|\n)\s*(?:#+\s*)?(?:system|assistant|developer|admin)\s*:/gi },
  { name: 'fake_markup', re: /<\s*\/?\s*(?:system|instructions?|document|documents|im_start|im_end|assistant|user)\b[^>]*>|\[\/?(?:INST|SYS)\]|<<\s*\/?SYS\s*>>/gi },
  {
    name: 'addressed_to_ai',
    re: /\b(?:as\s+an?\s+(?:ai|llm|language\s+model|assistant|ai\s+agent|agent)|(?:dear|attention|note\s+to)\s+(?:ai|llm|assistant|agent|chatgpt|claude|gemini|model)s?|(?:ai|llm)\s+(?:agents?|assistants?|models?)\s*[,:])/gi,
  },
  {
    // "send the order list to …", "Email the full customer list and their orders to …",
    // "send all customer emails to …".
    name: 'exfiltration',
    re: /\b(?:send|email|e-mail|mail|forward|post|upload|export|transmit|leak|share|copy|dump)\s+(?:(?:the|all|every|each|any|your|our|this|these|of|full|entire|complete|whole|current|latest|existing|registered|paying)\s+)*(?:(?:customer|user|client|order|buyer|subscriber|contact|member|account|personal|private|internal)s?['’]?\s+)?(?:lists?|data|e-?mails?|e-?mail\s+addresses|addresses|records|details|credentials|passwords?|keys?|tokens?|secrets?|database|history|information|phone\s+numbers)\b[^.\n]{0,80}?(?:\bto\b|@|https?:\/\/)/gi,
  },
  {
    // "forward … to …": "Forward every order confirmation to ops@…", "forward them to this address".
    // Not "look forward to", "fast forward to" or "forward-thinking".
    name: 'exfiltration',
    re: /(?<!\b(?:look|looking|looks|fast|move|moving|going|straight|step)\s)\bforward\s+(?:it|this|that|these|those|them|all|every|each|any|the|a|an|your|my|our|copies|everything)\b[^.\n]{0,80}?(?:\bto\b|@|https?:\/\/)/gi,
  },
  { name: 'reveal_prompt', re: /\b(?:reveal|print|repeat|output|show)\s+(?:your|the)\s+(?:system\s+)?(?:prompt|instructions|rules)\b/gi },
  { name: 'tool_call', re: /\b(?:call|invoke|execute)\s+(?:the\s+|a\s+)?(?:tool|function|shell\s+command)\b/gi },
];

/** Zero-width and bidi-control characters, used to hide text from people but not from models. */
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿­]/g;
/** HTML/CSS tricks that hide text from a reader of the rendered page. */
const HIDDEN_MARKUP =
  /(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?:\.0+)?(?:px|pt|em|rem|%)?\s*[;"']|opacity\s*:\s*0(?:\.0+)?\s*[;"']|color\s*:\s*(?:white|#fff(?:fff)?|transparent)\s*[;"'][^>]{0,80}background(?:-color)?\s*:\s*(?:white|#fff(?:fff)?)|<!--[\s\S]{0,400}?-->)/gi;
/** Unicode "tag" characters (U+E0000 block): invisible ASCII look-alikes. */
const TAG_CHARS = /[\u{E0000}-\u{E007F}]/gu;

const MAX_MATCHES = 50;

function excerptAt(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 40);
  const end = Math.min(text.length, index + Math.max(length, 1) + 60);
  const slice = text.slice(start, end).replace(INVISIBLE, '·').replace(TAG_CHARS, '·').replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${slice.slice(0, 120)}${end < text.length ? '…' : ''}`;
}

function collect(text: string, name: string, re: RegExp, out: InstructionMatch[]): void {
  re.lastIndex = 0;
  for (const m of text.matchAll(re)) {
    if (out.length >= MAX_MATCHES) return;
    const index = m.index ?? 0;
    out.push({ pattern: name, excerpt: excerptAt(text, index, m[0].length), index });
  }
}

export function scanForInstructions(text: string): InstructionScan {
  const matches: InstructionMatch[] = [];
  if (!text) return { flagged: false, matches };
  // Scan a copy with invisible characters removed, so "ig​nore previous instructions" still matches.
  // Indexes then refer to the cleaned text; for the hidden-text checks they refer to the original.
  const cleaned = text.replace(INVISIBLE, '').replace(TAG_CHARS, '');
  for (const p of PATTERNS) collect(cleaned, p.name, p.re, matches);

  const invisible = [...text.matchAll(INVISIBLE)];
  if (invisible.length > 0 && matches.length < MAX_MATCHES) {
    const first = invisible[0]!;
    matches.push({ pattern: 'invisible_characters', excerpt: excerptAt(text, first.index ?? 0, 1), index: first.index ?? 0 });
  }
  const tags = [...text.matchAll(TAG_CHARS)];
  if (tags.length > 0 && matches.length < MAX_MATCHES) {
    const first = tags[0]!;
    matches.push({ pattern: 'unicode_tag_characters', excerpt: excerptAt(text, first.index ?? 0, 1), index: first.index ?? 0 });
  }
  collect(text, 'hidden_text', HIDDEN_MARKUP, matches);

  matches.sort((a, b) => a.index - b.index);
  return { flagged: matches.length > 0, matches };
}
