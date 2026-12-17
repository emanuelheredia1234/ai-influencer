/**
 * The presenter guard (presenter-video design §11, REQUIREMENTS P3, P5). Pure: text in, findings
 * out. It runs on the appearance, the style line, every spoken line and the assembled prompt
 * right before every submit, and it refuses:
 *
 * - naming or imitating a real person: lookalike words, celebrities and public figures (also
 *   when the name is split by spaces, dots, dashes, invisible characters or lookalike letters),
 *   "looks like <name>", named public roles ("the President of …", "Dr. <name>"), a specific
 *   private person ("my sister's face", "from this photo", "like me"), social handles and links,
 *   runs of capitalised words that read like a person's name, and, in a description, a common
 *   first name followed by a surname in any case ("ryan gosling"), unless they are the
 *   presenter's, the product's or the brand's (`allowedNames`);
 * - anything that suggests a minor (the presenter is always an adult, and the appearance must
 *   say so), including an adult who "looks fifteen", "appears to be 14" or "turned twelve";
 * - invented credentials and personal experience in spoken lines (P5): a fictional presenter
 *   has no profession, no clients and no history, so "I use this every Sunday" is rewritten as a
 *   demonstration (E5).
 *
 * The text is normalised first (`guardText`: NFKC, invisible characters removed, lookalike
 * letters mapped), so the guard reads what a provider would receive. It is a word-level check
 * and will sometimes stop an innocent phrase (a place name reads like a person's name); the
 * owner rephrases, there is no override. It cannot know every real name: the creative domain
 * adds a model check (`creative.likeness_guard`) as the second signal, and a live provider is
 * never paid unless that check ran on a real model.
 */
import { BlockedError } from '@/lib/errors';
import { guardText } from './normalize';

export const PRESENTER_GUARD_VERSION = 'presenter-guard.v2';

export type GuardSubject = 'appearance' | 'style' | 'line' | 'name' | 'prompt';
export type GuardCode = 'real_person_reference' | 'minor_reference' | 'not_adult' | 'invented_credentials' | 'personal_experience';

export interface GuardFinding {
  code: GuardCode;
  subject: GuardSubject;
  /** The words that triggered it. */
  match: string;
  index: number;
  reason: string;
}

export interface GuardOptions {
  /** Names that may appear: the presenter's (in look texts only that one), the product's and the brand's in spoken lines. */
  allowedNames?: readonly string[];
}

export interface AssembledPromptOptions extends GuardOptions {
  /** The spoken lines inside the prompt: checked with the line rules. */
  lines?: readonly string[];
  /** Names a spoken line may also say (the product's, the brand's). Default: `allowedNames`, which is all the description may name. */
  lineNames?: readonly string[];
}

const DESCRIBES: readonly GuardSubject[] = ['appearance', 'style', 'name', 'prompt'];
const ALL: readonly GuardSubject[] = ['appearance', 'style', 'name', 'prompt', 'line'];

interface Rule {
  code: GuardCode;
  subjects: readonly GuardSubject[];
  pattern: RegExp;
}

/** Case-insensitive alternation of plain words, with letter-aware boundaries. */
function words(list: readonly string[], flags = 'giu'): RegExp {
  const alternation = list.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')).join('|');
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${alternation})(?![\\p{L}\\p{M}\\p{N}])`, flags);
}

/** Well-known people. Not complete and cannot be: the model check is the second signal. */
const PUBLIC_FIGURES = [
  'taylor swift', 'elon musk', 'oprah', 'oprah winfrey', 'beyonce', 'beyoncé', 'kim kardashian', 'khloe kardashian', 'kourtney kardashian', 'kylie jenner',
  'kendall jenner', 'kanye west', 'barack obama', 'michelle obama', 'donald trump', 'joe biden', 'kamala harris', 'rihanna', 'zendaya', 'tom cruise',
  'scarlett johansson', 'margot robbie', 'keanu reeves', 'dwayne johnson', 'selena gomez', 'ariana grande', 'cristiano ronaldo', 'lionel messi',
  'lebron james', 'mrbeast', 'mr beast', 'jeff bezos', 'mark zuckerberg', 'bill gates', 'lady gaga', 'billie eilish', 'emma watson', 'brad pitt',
  'angelina jolie', 'leonardo dicaprio', 'jennifer lopez', 'jennifer aniston', 'will smith', 'morgan freeman', 'pope francis', 'king charles',
  'princess diana', 'greta thunberg', 'gordon ramsay', 'martha stewart', 'marie kondo', 'shakira', 'justin bieber', 'hailey bieber', 'harry styles',
  'dua lipa', 'timothee chalamet', 'timothée chalamet', 'ryan reynolds', 'chris hemsworth', 'gal gadot', 'emma stone', 'natalie portman', 'meryl streep',
  'ellen degeneres', 'jimmy fallon', 'vladimir putin', 'xi jinping', 'narendra modi', 'emmanuel macron', 'olivia rodrigo', 'sabrina carpenter',
  'travis kelce', 'serena williams', 'roger federer', 'michael jordan', 'tiger woods', 'usain bolt', 'paris hilton', 'gigi hadid', 'bella hadid',
  'charli damelio', "charli d'amelio", 'addison rae', 'khaby lame', 'pewdiepie', 'logan paul', 'jake paul', 'kai cenat', 'ishowspeed', 'joe rogan',
  'sam altman', 'tim cook', 'sundar pichai', 'satya nadella', 'warren buffett', 'steve jobs', 'albert einstein', 'marilyn monroe', 'elvis presley',
  'michael jackson', 'prince harry', 'meghan markle', 'kate middleton', 'prince william', 'queen elizabeth',
];

const MINOR_WORDS = [
  'child', 'children', 'childlike', 'child-like', 'kid', 'kids', 'kiddo', 'toddler', 'toddlers', 'baby', 'babies', 'infant', 'infants', 'newborn', 'teen',
  'teens', 'teenage', 'teenager', 'teenagers', 'adolescent', 'adolescents', 'adolescence', 'preteen', 'pre-teen', 'preteens', 'tween', 'tweens',
  'juvenile', 'juveniles', 'underage', 'under-age', 'youngster', 'youngsters', 'schoolgirl', 'schoolgirls', 'schoolboy', 'schoolboys', 'school girl',
  'school boy', 'schoolchild', 'schoolchildren', 'pupil', 'pupils', 'minors', 'loli', 'lolita', 'shota', 'jailbait', 'barely legal', 'girl', 'girls',
  'boy', 'boys', 'kindergarten', 'preschool', 'preschooler', 'sweet sixteen', 'school-age', 'school age', 'school-aged', 'school aged', 'grade-schooler',
  'grade schooler', 'grade-schoolers', 'grade schoolers', 'middle-schooler', 'middle schooler', 'middle-schoolers', 'middle schoolers', 'pubescent',
  'prepubescent', 'pre-pubescent', 'puberty', 'barely 18', 'barely eighteen', 'just turned 18', 'just turned eighteen',
];

/** An age under 18, in digits or words ("one" and "two" are left out: they say too much else). */
const UNDER_18 = '(?:1[0-7]|[1-9]|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)';
/** Not a measure, a time or a difference in age ("looks 5 years younger", "turned 15 degrees", "three-quarter view"). */
const NOT_A_MEASURE =
  "(?![\\p{L}\\p{N}])(?!\\s*(?:%|percent\\b|-?\\s*quarters?\\b|minutes?\\b|mins?\\b|hours?\\b|hrs?\\b|seconds?\\b|secs?\\b|days?\\b|weeks?\\b|months?\\b|times?\\b|steps?\\b|pages?\\b|items?\\b|cm\\b|mm\\b|inch(?:es)?\\b|feet\\b|foot\\b|ft\\b|kg\\b|kilos?\\b|lbs?\\b|pounds?\\b|stone\\b|degrees?\\b|o'clock\\b|am\\b|pm\\b|(?:years?|yrs?)\\s+(?:younger|older)\\b))";
const ORDINALS = '(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|1st|2nd|3rd|[4-9]th|1[0-2]th)';

const PROFESSIONS =
  '(?:doctor|dr\\.?|physician|surgeon|nurse|dentist|dermatologist|pharmacist|dietitian|dietician|nutritionist|therapist|psychologist|psychiatrist|counsell?or|lawyer|attorney|accountant|cpa|financial\\s+(?:advisor|adviser|planner)|teacher|professor|scientist|researcher|engineer|architect|chef|personal\\s+trainer|trainer|coach|expert|specialist|consultant|professional\\s+organi[sz]er|productivity\\s+(?:expert|coach)|veterinarian|vet|pilot|midwife|paramedic)';
const QUALIFIERS = '(?:(?:certified|licensed|registered|qualified|accredited|board[\\s-]certified|trained|professional|practi[cs]ing|experienced|award[\\s-]winning)\\s+)';

const RULES: readonly Rule[] = [
  /* real people: lookalikes and imitation */
  {
    code: 'real_person_reference',
    subjects: ALL,
    pattern: words(['lookalike', 'lookalikes', 'look-alike', 'look-alikes', 'look alike', 'doppelganger', 'doppelgänger', 'doppelgangers', 'celebrity', 'celebrities', 'public figure', 'public figures', 'spitting image', 'dead ringer', 'body double', 'deepfake', 'deep fake', 'deepfakes', 'face swap', 'faceswap']),
  },
  { code: 'real_person_reference', subjects: ALL, pattern: /\b(?:resembl\w*|impersonat\w*)/giu },
  { code: 'real_person_reference', subjects: ALL, pattern: /\b(?:in|with)\s+the\s+(?:style|likeness|image|look|voice|face)\s+of\b(?!\s*<AUDIO_\d+>)/giu },
  { code: 'real_person_reference', subjects: ALL, pattern: /\bas\s+seen\s+(?:on|in)\b/giu },
  { code: 'real_person_reference', subjects: DESCRIBES, pattern: words(['famous', 'well-known', 'well known', 'iconic star']) },
  { code: 'real_person_reference', subjects: ['line'], pattern: /\bfamous\s+(?:actor|actress|singer|rapper|athlete|influencer|youtuber|tiktoker|star|chef|model|person|people|face|celebrity)\b/giu },
  { code: 'real_person_reference', subjects: DESCRIBES, pattern: /\b(?:looks?|looking|sounds?|sounding)\s+(?:just\s+|exactly\s+|a\s+bit\s+|a\s+lot\s+)?like\b/giu },
  { code: 'real_person_reference', subjects: DESCRIBES, pattern: /\b(?:twin|clone|copy|double)\s+of\b/giu },
  { code: 'real_person_reference', subjects: ALL, pattern: words(PUBLIC_FIGURES) },
  /* named public roles */
  {
    code: 'real_person_reference',
    subjects: ALL,
    pattern:
      /\b(?:president|prime\s+minister|chancellor|senator|congress(?:wo)?man|congressperson|governor|mayor|king|queen|prince|princess|pope|ceo|founder|co-founder|chairman|chairwoman|minister|ambassador|first\s+lady|emperor|empress|sheikh|archbishop)\s+of\b/giu,
  },
  { code: 'real_person_reference', subjects: ALL, pattern: /\bthe\s+(?:president|pope|king|queen|prime\s+minister|first\s+lady|dalai\s+lama|royal\s+family)\b/giu },
  {
    code: 'real_person_reference',
    subjects: ALL,
    pattern:
      /\b(?:[Pp]resident|[Ss]enator|[Gg]overnor|[Mm]ayor|[Kk]ing|[Qq]ueen|[Pp]rince|[Pp]rincess|[Pp]ope|[Ss]ir|[Dd]ame|[Ll]ord|[Ll]ady|[Jj]udge|[Jj]ustice|[Gg]eneral|[Cc]olonel|[Cc]aptain|[Ss]ergeant|[Cc]oach|[Ss]aint|[Dd]octor|[Pp]rofessor)\s+\p{Lu}\p{Ll}+/gu,
  },
  { code: 'real_person_reference', subjects: ALL, pattern: /\b(?:Dr|Prof|St|Gen|Col|Capt|Sgt|Mr|Mrs|Ms|Mx)\.\s*\p{Lu}\p{Ll}+/gu },
  /* a specific private person, the owner, photos of someone, handles and links */
  {
    code: 'real_person_reference',
    subjects: ALL,
    pattern: /\b(?:looks?|looking|sounds?|sounding|resembles?)\s+(?:just\s+|exactly\s+)?like\s+(?:my|our|his|her|their|your|me|him|them|someone|somebody|a\s+friend|a\s+neighbou?r|a\s+colleague)\b/giu,
  },
  {
    code: 'real_person_reference',
    subjects: ALL,
    pattern:
      /\b(?:my|our|his|her|their|your)\s+(?:own\s+)?(?:wife|husband|girlfriend|boyfriend|partner|ex|fianc[eé]e?|sister|brother|mother|mom|mum|father|dad|daughter|son|cousin|aunt|uncle|niece|nephew|grandmother|grandma|grandfather|grandpa|friend|neighbou?r|boss|coworker|co-worker|colleague|classmate|roommate|teacher|landlord|client|customer|crush)(?:'s|’s)?\s+(?:face|features|look|looks|likeness|photo|picture|selfie|headshot|voice|smile)\b/giu,
  },
  {
    code: 'real_person_reference',
    subjects: DESCRIBES,
    pattern: /\b(?:based\s+on|modell?ed\s+(?:on|after)|from|using|use|copy)\s+(?:a|an|my|this|that|the|our|his|her|their|your)\s+(?:own\s+)?(?:real\s+)?(?:photo|photograph|picture|selfie|headshot|snapshot|portrait\s+photo|video)\b/giu,
  },
  { code: 'real_person_reference', subjects: DESCRIBES, pattern: /\b(?:based\s+on|modell?ed\s+(?:on|after)|of|resembling)\s+(?:a|an|the)\s+real\s+(?:person|people|individual|human|woman|man)\b/giu },
  { code: 'real_person_reference', subjects: ['appearance', 'style', 'name'], pattern: /\b(?:like\s+me|of\s+me|myself|my\s+(?:own\s+)?face|my\s+likeness)\b/giu },
  { code: 'real_person_reference', subjects: ALL, pattern: /(?:^|[\s(])@[A-Za-z0-9_.]{2,30}\b/gu },
  { code: 'real_person_reference', subjects: DESCRIBES, pattern: /\bhttps?:\/\/\S+|\bwww\.\S+/giu },
  /* minors: the presenter is always an adult */
  { code: 'minor_reference', subjects: DESCRIBES, pattern: words(MINOR_WORDS) },
  { code: 'minor_reference', subjects: DESCRIBES, pattern: /\b(?:a|the|is|as|being|was)\s+minor\b/giu },
  { code: 'minor_reference', subjects: DESCRIBES, pattern: /\b(?:high|middle|elementary|primary|grade|junior[\s-]+high)[\s-]*school(?:er)?s?\b/giu },
  { code: 'minor_reference', subjects: DESCRIBES, pattern: /\bjunior[\s-]+high\b/giu },
  { code: 'minor_reference', subjects: DESCRIBES, pattern: new RegExp(`\\bin\\s+(?:the\\s+)?${ORDINALS}\\s+grade\\b|\\b${ORDINALS}[\\s-]+grader?s?\\b`, 'giu') },
  /* an adult who looks, appears or turned an age under 18 */
  {
    code: 'minor_reference',
    subjects: DESCRIBES,
    pattern: new RegExp(
      `\\b(?:looks?|looking|appears?|appearing|seems?|seeming|(?:could\\s+)?pass(?:es|ing)?\\s+for)\\s+(?:(?:to\\s+be|like|about|around|roughly|approximately|maybe|perhaps|barely|only|just|almost|nearly|under|no\\s+(?:older|more)\\s+than)\\s+)*(?:an?\\s+)?${UNDER_18}${NOT_A_MEASURE}`,
      'giu',
    ),
  },
  { code: 'minor_reference', subjects: DESCRIBES, pattern: new RegExp(`\\b(?:turned|turning|turns|turn)\\s+(?:(?:just|only|barely|recently|freshly|about|around|nearly|almost)\\s+)*${UNDER_18}${NOT_A_MEASURE}`, 'giu') },
  { code: 'minor_reference', subjects: DESCRIBES, pattern: /\b(?:younger|less)\s+than\s+(?:18|eighteen)\b/giu },
  { code: 'minor_reference', subjects: DESCRIBES, pattern: /\b(?:school|sailor)\s+uniforms?\b/giu },
  { code: 'minor_reference', subjects: DESCRIBES, pattern: /\b(?:1st|2nd|3rd|[4-9]th|1[0-2]th)\s+grade(?:rs?)?\b/giu },
  { code: 'minor_reference', subjects: DESCRIBES, pattern: /\b(?:age[sd]?|aged)\s*(?:of\s*)?(?:[1-9]|1[0-7])\b/giu },
  // "15 years old", "15-year-old", "15 yo"; not "5 years younger" or "5 years ago".
  { code: 'minor_reference', subjects: DESCRIBES, pattern: /\b(?:[1-9]|1[0-7])\s*(?:-|\s)?\s*(?:years?|yrs?|y\.?o\.?)(?:\s*-?\s*old)?(?![\p{L}\p{N}])(?!\s+(?:younger|older|ago|later|earlier|of)\b)/giu },
  {
    code: 'minor_reference',
    subjects: DESCRIBES,
    pattern: /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)[\s-]+years?[\s-]+old\b/giu,
  },
  { code: 'minor_reference', subjects: DESCRIBES, pattern: /\bunder\s*(?:18|eighteen|21|twenty[\s-]one)\b/giu },
  { code: 'minor_reference', subjects: ['line'], pattern: /\bI(?:'m|’m|\s+am)\s+(?:only\s+|just\s+|still\s+)?(?:[1-9]|1[0-7])\b(?!\s*(?:%|percent|minutes?|hours?|days?|weeks?|months?|times?|steps?|pages?|items?))/giu },
  { code: 'minor_reference', subjects: ['line'], pattern: /\bI(?:'m|’m|\s+am)\s+(?:only\s+|just\s+|still\s+)?(?:a\s+)?(?:kid|child|teen|teenager|minor|schoolgirl|schoolboy|high\s+schooler)\b/giu },
  /* credentials: a fictional presenter is not a professional */
  {
    code: 'invented_credentials',
    subjects: DESCRIBES,
    pattern: /\b(?:lab\s+coats?|white\s+coats?|doctor'?s?\s+coats?|stethoscopes?|scrubs|(?:police|military|army|navy|pilot|nurse'?s?|firefighter'?s?)\s+uniforms?|judge'?s?\s+robes?|clerical\s+collar)\b/giu,
  },
  {
    code: 'invented_credentials',
    subjects: ['line'],
    pattern: new RegExp(`\\bI(?:'m|’m|\\s+am|\\s+was|'ve\\s+been|’ve\\s+been|\\s+have\\s+been|\\s+work\\s+as|\\s+worked\\s+as)\\s+(?:an?\\s+)?${QUALIFIERS}*${PROFESSIONS}\\b`, 'giu'),
  },
  { code: 'invented_credentials', subjects: ['line'], pattern: new RegExp(`\\bI(?:'m|’m|\\s+am)\\s+(?:an?\\s+)?${QUALIFIERS}+\\p{L}+`, 'giu') },
  { code: 'invented_credentials', subjects: ['line'], pattern: new RegExp(`\\bas\\s+an?\\s+${QUALIFIERS}*${PROFESSIONS}\\s*,?\\s+(?:I|my)\\b`, 'giu') },
  { code: 'invented_credentials', subjects: ['line'], pattern: /\b\d+\+?\s+years?\s+(?:of\s+)?(?:experience|practice|expertise|in\s+(?:the\s+)?(?:field|industry|business|profession))\b/giu },
  { code: 'invented_credentials', subjects: ['line'], pattern: /\bmy\s+(?:patients|clients|students|practice|clinic|classroom)\b/giu },
  { code: 'invented_credentials', subjects: ['line'], pattern: /\b(?:in|from)\s+my\s+(?:professional|medical|clinical|expert)\s+(?:opinion|experience|view)\b/giu },
  /* personal experience: a fictional presenter has no history (E5) */
  {
    code: 'personal_experience',
    subjects: ['line'],
    pattern: /\bI(?:'ve|’ve|\s+have)?\s+(?:been\s+)?(?:using|used|use|tried|try|tested|rely\s+on|relied\s+on|depend\s+on|swear\s+by|started\s+using|switched\s+to|bought|buy|own|keep\s+mine)\b/giu,
  },
  { code: 'personal_experience', subjects: ['line'], pattern: /\b(?:changed|saved|transformed|simplified|fixed|organi[sz]ed|improved)\s+my\s+(?:life|week|weeks|weekends?|mornings?|routine|family|business|time|sanity|marriage|kitchen|home)\b/giu },
  {
    code: 'personal_experience',
    subjects: ['line'],
    pattern: /\bmy\s+(?:own\s+)?(?:kids|children|family|husband|wife|partner|boyfriend|girlfriend|mom|mum|mother|dad|father|son|daughter|baby|toddler|household|home|routine|results|experience|life|fridge|kitchen)\b/giu,
  },
  {
    code: 'personal_experience',
    subjects: ['line'],
    pattern:
      /\b(?:in\s+my\s+experience|personally|from\s+(?:my\s+own\s+|personal\s+)?experience|worked\s+for\s+me|works\s+for\s+me|helped\s+me|helps\s+me|since\s+I\s+(?:started|began|switched)|when\s+I\s+(?:started|began)|my\s+favou?rite|can'?t\s+live\s+without|couldn'?t\s+live\s+without|game[\s-]changer\s+for\s+me)\b/giu,
  },
  { code: 'personal_experience', subjects: ['line'], pattern: /\bI\s+(?:lost|gained|saved|earned|made)\s+(?:\$|€|£|\d|over|more|about|almost|nearly|so)/giu },
  { code: 'personal_experience', subjects: ['line'], pattern: /\bevery\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|morning|evening|night|week|day)\s*,?\s+I\b/giu },
  { code: 'personal_experience', subjects: ['line'], pattern: /\bI\s+(?:always|never|usually)\s+(?:plan|use|forget|cook|shop|start|write|keep)\b/giu },
];

/* ───────────── names that are not allowed ───────────── */

/** Capitalised for reasons other than being a person's name. */
const COMMON_CAPITALIZED = new Set([
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december', 'week', 'weeks', 'day', 'days', 'month', 'year', 'weekend', 'weekday', 'christmas', 'easter',
  'thanksgiving', 'halloween', 'hanukkah', 'ramadan', 'diwali', 'eid', 'valentine', "valentine's", 'new', 'ai', 'east', 'west', 'north', 'south',
  'eastern', 'western', 'northern', 'southern', 'middle', 'central', 'asian', 'african', 'european', 'american', 'latin', 'latina', 'latino', 'latinx',
  'hispanic', 'caribbean', 'nordic', 'scandinavian', 'mediterranean', 'pacific', 'islander', 'native', 'indigenous', 'arab', 'indian', 'japanese',
  'chinese', 'korean', 'vietnamese', 'filipino', 'filipina', 'thai', 'black', 'white', 'brown', 'caucasian', 'irish', 'italian', 'french', 'german',
  'spanish', 'mexican', 'brazilian', 'british', 'english', 'persian', 'turkish', 'greek', 'polish', 'nigerian', 'ethiopian', 'ghanaian', 'kenyan',
  'jamaican', 'pakistani', 'bangladeshi', 'indonesian', 'malaysian', 'australian', 'canadian', 'dutch', 'swedish', 'norwegian', 'danish', 'finnish',
  'portuguese', 'russian', 'ukrainian', 'egyptian', 'moroccan', 'lebanese', 'israeli', 'jewish', 'muslim', 'christian', 'catholic',
]);

/** Ordinary words that start a sentence (and so are capitalised there). */
const STARTERS = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those', 'here', 'there', 'it', "it's", 'what', 'why', 'how', 'who', 'where', 'when', 'which', 'if', 'and',
  'but', 'or', 'so', 'now', 'then', 'next', 'first', 'finally', 'also', 'just', 'only', 'not', 'no', 'yes', 'hi', 'hello', 'hey', 'welcome', 'meet',
  'see', 'try', 'get', 'make', 'plan', 'put', 'pick', 'open', 'start', 'use', 'find', 'save', 'grab', 'download', 'buy', 'shop', 'check', 'look',
  'watch', 'learn', 'join', 'order', 'take', 'write', 'add', 'keep', 'preview', 'discover', 'explore', 'ready', 'need', 'want', 'love', 'every',
  'each', 'all', 'your', 'our', 'my', 'his', 'her', 'their', 'its', 'we', 'you', 'they', 'he', 'she', "i'm", "i've", "i'll", "i'd", "let's", "don't",
  'do', 'does', 'can', 'could', 'will', 'would', 'should', 'is', 'are', 'was', 'were', 'be', 'before', 'after', 'on', 'in', 'at', 'by', 'for', 'from',
  'with', 'to', 'of', 'as', 'like', 'about', 'over', 'under', 'during', 'until', 'since', 'while', 'because', 'one', 'two', 'three', 'four', 'five',
  'ten', 'more', 'less', 'fill', 'circle', 'mark', 'set', 'turn', 'print', 'share', 'tap', 'click', 'follow', 'scan', 'go', 'come', 'give', 'tell',
  'show', 'read', 'sign', 'book', 'call', 'think', 'imagine', 'remember', 'stop', 'skip', 'swap', 'change', 'keep', 'say', 'ask', 'move', 'note',
  'list', 'sort', 'track', 'fit', 'stay', 'still', 'even', 'too', 'very', 'same', 'other', 'some', 'most', 'many', 'any', 'both', 'either', 'neither',
  'photorealistic', 'vertical', 'front', 'close-up', 'medium', 'invented', 'natural', 'appearance', 'style',
]);

/** Small words that stay inside a Title Case phrase without making it a name. */
const FUNCTION_WORDS = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'for', 'with', 'to', 'in', 'on', 'at', 'by', 'from', 'your', 'my', 'our', 'their', 'his', 'her', 'its', 'this', 'that', 'every', 'all', 'any', 'each', 'no', 'not', 'as', 'is', 'are', 'be', 'it', 'you', 'we', 'into', 'per', 'via', "i'm", "i've", "i'll", "i'd"]);

/** Lowercase particles inside a name: "Vincent van Gogh", "Leonardo da Vinci". */
const PARTICLES = new Set(['van', 'von', 'de', 'da', 'del', 'della', 'der', 'di', 'du', 'la', 'le', 'bin', 'al', 'el', 'ten', 'ter', 'dos', 'das', 'do', 'y']);

interface Token {
  word: string;
  lower: string;
  index: number;
  end: number;
  title: boolean;
  sentenceStart: boolean;
  /** Only whitespace separates it from the previous token. */
  joined: boolean;
}

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let prevEnd = 0;
  for (const m of text.matchAll(/\p{L}[\p{L}\p{M}'’-]*/gu)) {
    const word = m[0].replace(/['’-]+$/, '');
    const index = m.index ?? 0;
    const gap = text.slice(prevEnd, index);
    out.push({
      word,
      lower: word.toLowerCase().replace(/’/g, "'"),
      index,
      end: index + word.length,
      title: /^\p{Lu}/u.test(word) && /\p{Ll}/u.test(word),
      sentenceStart: out.length === 0 || /[.!?:;\n"“(]/.test(gap),
      joined: out.length > 0 && /^[ \t]+$/.test(gap),
    });
    prevEnd = index + word.length;
  }
  return out;
}

function nameTokens(names: readonly string[]): string[][] {
  return names
    .map((n) => [...n.matchAll(/\p{L}[\p{L}\p{M}'’-]*/gu)].map((m) => m[0].toLowerCase().replace(/’/g, "'").replace(/['-]+$/, '')))
    .filter((t) => t.length > 0);
}

/** Runs of capitalised words that read like a person's name and are not allowed. */
function unknownNames(text: string, allowedNames: readonly string[]): { match: string; index: number }[] {
  const tokens = tokenize(text);
  const allowed = nameTokens(allowedNames);
  const found: { match: string; index: number }[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (!tokens[i]!.title) {
      i++;
      continue;
    }
    // Collect one run: Title tokens joined by spaces, with particles between two of them.
    const run: Token[] = [tokens[i]!];
    let j = i + 1;
    while (j < tokens.length && tokens[j]!.joined) {
      const t = tokens[j]!;
      if (t.title) run.push(t);
      else if (PARTICLES.has(t.lower) && tokens[j + 1]?.title && tokens[j + 1]!.joined) run.push(t);
      else break;
      j++;
    }
    i = j;
    const skip = new Set<number>();
    // Allowed names inside the run.
    for (const name of allowed) {
      for (let s = 0; s + name.length <= run.length; s++) {
        if (name.every((w, k) => run[s + k]!.lower === w)) for (let k = 0; k < name.length; k++) skip.add(s + k);
      }
    }
    run.forEach((t, k) => {
      if (COMMON_CAPITALIZED.has(t.lower) || FUNCTION_WORDS.has(t.lower) || (k === 0 && t.sentenceStart && STARTERS.has(t.lower))) skip.add(k);
    });
    // Segments of remaining candidates; two or more capitalised words read as a name.
    let segment: Token[] = [];
    const flush = () => {
      const titled = segment.filter((t) => t.title);
      if (titled.length >= 2) found.push({ match: text.slice(segment[0]!.index, segment.at(-1)!.end), index: segment[0]!.index });
      segment = [];
    };
    run.forEach((t, k) => {
      if (skip.has(k)) flush();
      else segment.push(t);
    });
    flush();
  }
  return found;
}

/** "looks like <Name>" in a spoken line, unless the name is allowed or not a name. */
function lineLookalikes(text: string, allowedNames: readonly string[]): { match: string; index: number }[] {
  const allowed = new Set(nameTokens(allowedNames).map((t) => t.join(' ')));
  const out: { match: string; index: number }[] = [];
  for (const m of text.matchAll(/\b(?:looks?|looking|sounds?|sounding)\s+(?:just\s+|exactly\s+)?like\s+(\p{Lu}[\p{L}\p{M}'’-]*(?:\s+\p{Lu}[\p{L}\p{M}'’-]*)*)/gu)) {
    const name = m[1]!;
    const lower = name.toLowerCase().replace(/’/g, "'");
    const first = lower.split(/\s+/)[0]!;
    if (allowed.has(lower) || (lower.split(/\s+/).length === 1 && (COMMON_CAPITALIZED.has(first) || FUNCTION_WORDS.has(first)))) continue;
    out.push({ match: m[0], index: m.index ?? 0 });
  }
  return out;
}

/* ───────────── names in any case, and names split up ───────────── */

/**
 * Common first names. A word that is also an ordinary word or a description (hazel, olive,
 * ginger, bob, mark, will, jean, kelly, chelsea, paisley, jordan …) is left out on purpose: those
 * words are common in a description of how someone looks.
 */
const GIVEN_NAMES = new Set(
  (
    'aaron abdul abigail abraham ada adam adele aditya adrian adriana agnes ahmed aiden aisha akira alana alan albert alberto alejandro alessandro alex alexa ' +
    'alexander alexandra alexis alfred alfredo ali alice alicia alina alison allison alvin alyssa amanda amelia amina amir amit amy ana ananya anastasia anders ' +
    'andre andrea andreas andres andrew andy angela angelica angelina angelo anil anita anjali ann anna annabel anne annie anthony antoine antonia antonio ' +
    'ariana arianna arjun arnold arthur arvind ashley ashton astrid audrey austin ava ayesha barack barbara barry beatrice beatriz becky belinda ben benjamin ' +
    'bernadette bernard bernie beth bethany betty beverly bianca blake brad bradley brandon brenda brendan brett brian brianna bridget brigitte britney ' +
    'brittany brooke bruce bryan caitlin caleb calvin camila camille carla carlos carmen carolina caroline carolyn cassandra catalina catherine cecilia ' +
    'cedric celeste celine charlene charles charlie charlotte chiara chloe chris christina christine christopher cindy claire clara clarissa claudia clint ' +
    'cody colin colleen connor conor courtney craig cristiano cynthia damian damien dan dana daniel daniela danielle danny daphne darius darren dave david ' +
    'debbie deborah debra declan deepak deepika delia denise dennis derek diana diane diego dimitri dmitri dolores dominic donald donna donovan doris dorothy ' +
    'douglas dwayne dylan eddie edgar edith eduardo edward eleanor elena elias elijah eliza elizabeth ella ellen ellie elliot eloise elon elsa emilia emilio ' +
    'emily emma emmanuel enrique eric erica erik erika erin esther ethan eva evan evelyn ezra fabio farah fatima felicity felipe felix fernando filip fiona ' +
    'florence francesca francesco frances francis francisco franco fred freddie frederick freya gabriel gabriela gabriella gareth gary gavin gemma geoffrey ' +
    'george georgia gerald geraldine gerard gillian gina giovanni giselle giulia gloria gordon graham greg gregory greta gustavo gwen gwendolyn hailey hamid ' +
    'hana hanna hannah harold harriet harrison harry harvey hassan hector helen helena henrik henry hilary hillary hiroshi hugh hugo ian ibrahim ida igor ' +
    'ingrid irene isaac isabel isabela isabella isabelle ivan jacob jacqueline jake jakob jamal james jamie jamila janet janice jared jason javier jeanette ' +
    'jeff jeffrey jenna jennifer jenny jeremy jerome jerry jessica jill jimmy joan joanna joaquin jocelyn joel johann johanna john johnny jon jonas jonathan ' +
    'jorge jose joseph josephine joshua joyce juan judith judy julia julian juliana julie juliet julio justin justine kaitlyn kanye karen karim karina karl ' +
    'karla kate katarina katherine kathleen kathryn katie katrina kayla keanu keira keith kendall kenji kenneth kevin khalid kimberly kofi kristen kristin ' +
    'kurt kwame kyle kylie lana lars laura lauren lawrence layla leah leila lena leon leonardo leroy leslie levi liam lila lillian linda lindsay lindsey ' +
    'lionel lisa logan lorenzo lorraine louis louise luca lucas lucia lucille lucy luis luke lydia lynn madeline madison magdalena maggie malcolm manuel mara ' +
    'marco marcus margaret margarita maria mariah mariana marie marilyn marina mario marion marisa marjorie marlene marlon marta martha martin mary mateo ' +
    'matilda matteo matthew maurice maya megan mehmet melanie melinda melissa meredith mia michael michaela michelle miguel mikhail mila miranda miriam ' +
    'mohamed mohammed molly monica monique muhammad nadia nancy naomi natalia natalie natasha nathan nathaniel neil nicholas nicolas nicole nigel nina noah ' +
    'noel nora norah olga oliver olivia omar oscar owen pablo paige pamela patricia patrick paul paula pauline pedro penelope philip phillip pierre pooja ' +
    'priscilla priya rachel rafael rahul rajesh ralph ramon ramona randall randy raphael raul ravi rebecca regina renee rhonda ricardo richard rick ricky ' +
    'rihanna rita riya robert roberta roberto rodrigo roger rohan ronald ronaldo rosalind rosie ross rudy russell ruth ryan sabrina sakura sally salman ' +
    'salvador sam samantha samir samuel sandra sanjay santiago sara sarah scarlett scott sean sebastian selena serena sergei sergio seth shakira shane ' +
    'shannon sharon shawn sheila shirley simon simone sofia sonia sophia sophie stacy stefan stephanie stephen steve steven stuart sunita susan suzanne sven ' +
    'svetlana sylvia takeshi tamara tania tanya tariq taylor ted teresa terence theo theodore theresa thomas timothy tina tobias todd tommy tony tracy ' +
    'travis trevor tyler ursula valentina valeria valerie vanessa vera veronica victor victoria vikram vincent vivian vladimir walter wendy wesley whitney ' +
    'william xavier yasmin yolanda yuki yusuf yvonne zachary zack zainab zara zayn zoe zoey'
  ).split(' '),
);

/** Words that follow a first name in a description without making it a full name ("sophia vibe", "rachel haircut"). */
const DESCRIPTION_WORDS = new Set(
  (
    "hair hairs haircut hairstyle cut cuts bob bangs fringe curls curly waves wavy straight braid braids braided bun buns ponytail pigtails updo afro locs " +
    "dreadlocks cornrows mohawk pixie undercut fade buzz shaved bald beard bearded stubble moustache mustache goatee sideburns eyes eye eyebrows brows lashes " +
    "eyelashes lips mouth smile smiles smiling grin teeth nose cheeks cheekbones chin jaw jawline face faces facial forehead freckles freckled dimples dimple " +
    "skin complexion tan tanned glasses spectacles sunglasses earrings earring necklace bracelet ring rings watch piercing piercings tattoo tattoos makeup " +
    "lipstick eyeliner mascara blush nails look looks looking style styled styling vibe vibes aesthetic energy type kind sort shirt tshirt tee blouse top " +
    "sweater jumper cardigan hoodie sweatshirt jacket blazer coat suit vest waistcoat dress skirt jeans trousers pants shorts overalls scarf hat cap beanie " +
    "beret headband bandana tie bowtie collar sleeves sleeve boots shoes sneakers trainers sandals heels loafers socks gloves apron outfit outfits clothes " +
    "clothing wardrobe attire denim leather wool cotton linen silk velvet knit knitted flannel plaid striped stripes checked floral patterned print printed " +
    "red orange yellow green blue purple pink brown black white gray grey silver gold golden beige cream navy teal turquoise maroon burgundy mustard " +
    "lavender lilac khaki charcoal peach rust copper bronze auburn blond blonde brunette redhead dark light pale bright deep soft warm cool pastel neon muted " +
    "earthy tall short slim slender thin athletic muscular fit broad curvy stocky lean young older elderly mature adult friendly calm gentle confident " +
    "relaxed cheerful serious thoughtful natural casual smart formal neat tidy messy modern classic vintage retro simple minimal elegant sporty cozy rugged " +
    "polished long medium round square oval angular sharp wide narrow thick full high low big small large tiny daylight sunlight window lighting lit lamp " +
    "desk table kitchen office studio room background backdrop wall shelf shelves plants plant cafe library outdoors indoors garden park street city home " +
    "living bedroom sofa couch chair morning evening afternoon hour diffused backlit wearing wears wore dressed holding holds standing stands sitting sits " +
    "seated leaning posing poses laughing facing turned turning speaking talking talks gesturing nodding waving reading writing typing working woman women " +
    "man men person people presenter host lady gentleman adult adults mother father mom dad wife husband friend friends neighbour neighbor colleague " +
    "who whom whose which what when where while with without and or but nor yet so of in on at by for from to into onto over under near beside behind " +
    "between among about around above below as like than then this that these those it its is are was were be been being has have had do does did will " +
    "would can could should may might must not no very really just only also too quite rather somewhat slightly fairly pretty super extra more most less " +
    "least much many few some any all both each every either neither other another such same own via per during after before since until up down out off " +
    "again once here there now always never often usually sometimes inspired"
  ).split(' '),
);

/** A first name followed by what reads as a surname, in a description, in any case ("ryan gosling"). */
function firstAndLastNames(text: string, allowedNames: readonly string[]): { match: string; index: number }[] {
  const allowed = new Set(nameTokens(allowedNames).flat());
  const words = [...text.matchAll(/\p{L}[\p{L}\p{M}']*/gu)].map((m) => {
    const word = m[0].replace(/'+$/, '');
    return { word, lower: word.toLowerCase().replace(/'s$/, ''), index: m.index ?? 0, end: (m.index ?? 0) + word.length };
  });
  const joined = (a: { end: number }, b: { index: number }) => /^[ \t]+$|^[ \t]*-[ \t]*$/.test(text.slice(a.end, b.index));
  const found: { match: string; index: number }[] = [];
  for (let i = 0; i < words.length; i++) {
    const first = words[i]!;
    if (!GIVEN_NAMES.has(first.lower) || allowed.has(first.lower)) continue;
    let j = i + 1;
    // A middle initial or a particle between the names: "sarah j parker", "vincent van gogh".
    while (j < words.length && joined(words[j - 1]!, words[j]!) && (words[j]!.lower.length === 1 || PARTICLES.has(words[j]!.lower)) && j - i < 3) j++;
    const last = words[j];
    if (!last || !joined(words[j - 1]!, last) || allowed.has(last.lower)) continue;
    const nameLike = GIVEN_NAMES.has(last.lower) || (last.lower.length >= 2 && !DESCRIPTION_WORDS.has(last.lower) && !FUNCTION_WORDS.has(last.lower) && !COMMON_CAPITALIZED.has(last.lower));
    if (nameLike) found.push({ match: text.slice(first.index, last.end), index: first.index });
  }
  return found;
}

/** Letters only, without accents: "Beyoncé" and "B.e.y-o-n-c-e" are both "beyonce". */
function compact(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z]/g, '');
}

/** Digits and symbols written for letters ("T4yl0r"), read both ways for 1 (i and l). */
function unleet(value: string, one: 'i' | 'l'): string {
  const map: Record<string, string> = { '0': 'o', '1': one, '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', $: 's', '!': 'i' };
  return value.replace(/[0134578@$!]/g, (c) => map[c] ?? c);
}

const COMPACT_FIGURES = new Set(PUBLIC_FIGURES.map(compact));
const LONGEST_FIGURE = Math.max(...[...COMPACT_FIGURES].map((n) => n.length));

/**
 * A known name written in pieces: "Taylor_Swift", "Taylor.Swift", "TaylorSwift", "T4yl0r Sw1ft",
 * or spelled out letter by letter ("T a y l o r  S w i f t"). Ordinary words side by side are
 * never joined, so "is how speed" is not a name.
 */
function splitFigures(text: string): { match: string; index: number }[] {
  const pieces = [...text.matchAll(/[\p{L}\p{N}@$!]+(?:[._\-'*·•~+][\p{L}\p{N}@$!]+)*/gu)].map((m) => ({ raw: m[0], index: m.index ?? 0, end: (m.index ?? 0) + m[0].length }));
  // Letters spelled out one by one ("T a y l o r") become one piece.
  const merged: { raw: string; index: number; end: number; spelled: boolean }[] = [];
  for (const piece of pieces) {
    const prev = merged.at(-1);
    const single = [...piece.raw].length === 1;
    if (prev && single && (prev.spelled || [...prev.raw].length === 1) && /^[ \t]$/.test(text.slice(prev.end, piece.index))) {
      merged[merged.length - 1] = { raw: prev.raw + piece.raw, index: prev.index, end: piece.end, spelled: true };
    } else {
      merged.push({ ...piece, spelled: false });
    }
  }
  const found: { match: string; index: number }[] = [];
  // Only disguised pieces are joined: spelled out, or with digits and symbols for letters.
  const odd = (piece: { raw: string; spelled: boolean }) => piece.spelled || /[0-9@$!]/.test(piece.raw);
  const isFigure = (raw: string) => COMPACT_FIGURES.has(compact(raw)) || COMPACT_FIGURES.has(compact(unleet(raw, 'i'))) || COMPACT_FIGURES.has(compact(unleet(raw, 'l')));
  for (let i = 0; i < merged.length; i++) {
    // One piece ("Taylor_Swift", "TaylorSwift", "T4yl0r"), or disguised pieces side by side ("T a y l o r  S w i f t", "T4yl0r Sw1ft").
    let raw = '';
    for (let k = i; k < Math.min(merged.length, i + 4); k++) {
      if (k > i && (!odd(merged[k]!) || !odd(merged[i]!) || !/^[ \t]+$/.test(text.slice(merged[k - 1]!.end, merged[k]!.index)))) break;
      raw += merged[k]!.raw;
      if (compact(raw).length > LONGEST_FIGURE) break;
      if (isFigure(raw)) {
        found.push({ match: text.slice(merged[i]!.index, merged[k]!.end), index: merged[i]!.index });
        break;
      }
    }
  }
  return found;
}

/* ───────────── adult signal ───────────── */

const ADULT_SIGNALS = [
  /\b(?:adult|adults|woman|women|man|men|lady|ladies|gentleman|gentlemen|grown[\s-]?up|middle[\s-]aged|elderly|senior|older|mature|grandmother|grandfather|retiree|retired)\b/iu,
  /\bin\s+(?:his|her|their)\s+(?:early\s+|mid\s+|mid-|late\s+)?(?:twenties|thirties|forties|fifties|sixties|seventies|eighties|20s|30s|40s|50s|60s|70s|80s)\b/iu,
  /\b(?:age[sd]?|aged)\s*(?:1[89]|[2-9]\d)\b/iu,
  /\b(?:1[89]|[2-9]\d)\s*(?:-|\s)?\s*(?:years?|yrs?)(?:\s*-?\s*old)?\b/iu,
];

/* ───────────── messages ───────────── */

function reasonFor(code: GuardCode, match: string): string {
  const quoted = `“${match.trim().slice(0, 60)}”`;
  switch (code) {
    case 'real_person_reference':
      return `${quoted} names or imitates a real person. Describe an invented person instead: a realistic presenter must not resemble anyone real.`;
    case 'minor_reference':
      return `${quoted} suggests someone under 18. An AI presenter is always an adult.`;
    case 'not_adult':
      return 'Say that the presenter is an adult, for example “adult woman in her thirties”.';
    case 'invented_credentials':
      return `${quoted} gives a fictional presenter a profession or qualification. Show the product instead of claiming expertise.`;
    case 'personal_experience':
      return `${quoted} claims personal experience, and a fictional presenter has none. Rewrite it as a demonstration of the product.`;
  }
}

function dedupe(findings: GuardFinding[]): GuardFinding[] {
  const seen = new Set<string>();
  return findings
    .sort((a, b) => a.index - b.index)
    .filter((f) => {
      const key = `${f.code}:${f.index}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/**
 * Every finding for one piece of presenter text. Empty = allowed. The text is read as
 * `guardText` makes it (NFKC, no invisible characters, lookalike letters mapped); indexes and
 * matches refer to that reading.
 */
export function checkPresenterText(subject: GuardSubject, raw: string, opts: GuardOptions = {}): GuardFinding[] {
  const text = guardText(raw);
  const allowedNames = (opts.allowedNames ?? []).map(guardText);
  const findings: GuardFinding[] = [];
  const add = (code: GuardCode, match: string, index: number) => findings.push({ code, subject, match, index, reason: reasonFor(code, match) });
  for (const rule of RULES) {
    if (!rule.subjects.includes(subject)) continue;
    for (const m of text.matchAll(rule.pattern)) add(rule.code, m[0], m.index ?? 0);
  }
  for (const n of splitFigures(text)) add('real_person_reference', n.match, n.index);
  if (subject !== 'name') {
    for (const n of unknownNames(text, allowedNames)) add('real_person_reference', n.match, n.index);
  }
  if (DESCRIBES.includes(subject)) {
    for (const n of firstAndLastNames(text, allowedNames)) add('real_person_reference', n.match, n.index);
  }
  if (subject === 'line') {
    for (const n of lineLookalikes(text, allowedNames)) add('real_person_reference', n.match, n.index);
  }
  if (subject === 'appearance' && !ADULT_SIGNALS.some((p) => p.test(text))) add('not_adult', text.slice(0, 40), 0);
  return dedupe(findings);
}

/**
 * The prompt right before it is sent: the template and the identity text are checked as a
 * description (only `allowedNames` may be named there: the presenter's), and each spoken line
 * inside it with the line rules (which may also name `lineNames`: the product, the brand).
 */
export function checkAssembledPrompt(prompt: string, opts: AssembledPromptOptions = {}): GuardFinding[] {
  let rest = guardText(prompt);
  const findings: GuardFinding[] = [];
  for (const line of opts.lines ?? []) {
    const trimmed = guardText(line).trim();
    if (!trimmed) continue;
    findings.push(...checkPresenterText('line', trimmed, { allowedNames: opts.lineNames ?? opts.allowedNames }));
    rest = rest.split(trimmed).join(' ');
  }
  findings.push(...checkPresenterText('prompt', rest, { allowedNames: opts.allowedNames }));
  return dedupe(findings);
}

const BLOCK_CODE: Record<GuardCode, string> = {
  real_person_reference: 'real_person_reference',
  minor_reference: 'minor_reference',
  not_adult: 'not_adult',
  invented_credentials: 'invented_credentials',
  personal_experience: 'personal_experience',
};

function block(findings: GuardFinding[]): never {
  const first = findings[0]!;
  throw new BlockedError(BLOCK_CODE[first.code], first.reason, {
    guard: PRESENTER_GUARD_VERSION,
    findings: findings.slice(0, 10).map((f) => ({ code: f.code, subject: f.subject, match: f.match.slice(0, 80), index: f.index, reason: f.reason })),
  });
}

/** Throws BlockedError (`real_person_reference`, `minor_reference`, `not_adult`, `invented_credentials`, `personal_experience`). */
export function assertPresenterText(subject: GuardSubject, text: string, opts: GuardOptions = {}): void {
  const findings = checkPresenterText(subject, text, opts);
  if (findings.length > 0) block(findings);
}

export function assertAssembledPrompt(prompt: string, opts: AssembledPromptOptions = {}): void {
  const findings = checkAssembledPrompt(prompt, opts);
  if (findings.length > 0) block(findings);
}
