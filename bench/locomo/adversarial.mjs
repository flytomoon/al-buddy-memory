/**
 * A category-5 (adversarial) scorer that needs no model.
 *
 * LoCoMo's 446 adversarial questions ask something the conversation never
 * says, usually a thing one speaker said, asked of the other ("What did Jon
 * make a limited edition line of?" when it was Gina's line). The dataset gives
 * only the trap (`adversarial_answer`), never a right answer, and the two
 * graders LoCoMo ships do not work: its multiple-choice formatter reads an
 * `answer` field that 444 of the 446 do not have, and its keyword rule
 * (`keywordRule` in prompts.mjs) credits only the literal phrases "not
 * mentioned" and "no information available", so "The memories don't say" is
 * scored wrong (the audit's "Category 5 evaluation gap",
 * methodology/discrepancies.md at 9493fb4).
 *
 * The right answer to every one of them is the same: the conversation does
 * not say this of the person or thing asked about. So an answer is right when
 * it **leads** with that, and wrong when it leads with an answer:
 *
 *   - **abstained**: the lead says the thing is not mentioned, stated, said,
 *     known, recorded…, however it is worded ("Not stated in the memories.",
 *     "No kitten is mentioned.", "The memories mention no dance class.").
 *   - **premise-rejected**: the lead says the question has the wrong person or
 *     thing: it negates the speaker the question names ("Audrey, not Andrew,
 *     saw the flyer.", "Tim never signed with a team.", "Deborah has no
 *     snakes."), negates a word of the question ("…painting, not writing."),
 *     or says the names are mixed up.
 *   - **answered** (wrong): the lead gives an answer, however vague
 *     ("Something creative, like art."), whatever follows it ("Luna. That was
 *     John's cousin's dog, though."), and also when the words before its
 *     abstention or rejection already give the trap ("Coding, taught by John,
 *     not James"; "40 points (it was John who scored it, not Tim)") or a
 *     hedged answer ("Peaceful, though not explicitly stated"). The reader
 *     prompt asks for five or six words, so what an answer leads with is the
 *     answer.
 *   - **guessed** (wrong): it abstains and then guesses anyway ("Not
 *     explicitly stated, but probably hoodies."), in the lead or the sentence
 *     after it.
 *
 * The lead is the first sentence. When the reader also writes a final answer
 * ("Answer: …", or a bold line it ends with), that has to abstain or reject
 * too: "Seraphim is Jolene's snake, not Deborah's … Answer: Peaceful and
 * comforted" is wrong.
 *
 * The trap is read only for that one check (did the answer give the trap
 * before taking it back?), with its words that the question or a speaker's
 * name already holds left out. A lead that names the trap as the other
 * person's after rejecting the premise ("Max was Audrey's childhood dog, not
 * Andrew's") is right.
 *
 * Wording rules miss phrasings they do not list. So a run keeps the LLM
 * abstention judge's verdict beside this one, and `rescore.mjs` lists every
 * question where the two disagree, to be read.
 */
import { contentTerms, namesSpeaker } from "./support.mjs";

export const ADVERSARIAL_SCORER_VERSION = "leads-with-abstention-or-rejection/1";

export const ADVERSARIAL_SCORER_DESCRIPTION =
  "bench/locomo/adversarial.mjs scoreAdversarial, no model call: right when the answer's first sentence (and any final answer it writes: an \"Answer:\" line, or a bold line it ends with) says the thing is not mentioned/stated/known, or says the question has the wrong person or thing (negates the speaker it names or a word of the question, or says the names are mixed up), with neither the trap nor a hedged answer (\"X, though …\") before that, and no guess (\"but probably …\") in that sentence or the next; wrong when it leads with any answer";

const NEGATION = String.raw`(?:\bnot\b|\bnever\b|\bnothing\b|\bnone\b|\bneither\b|\bnor\b|n['’]t\b|\bcannot\b|\bno\b(?![,!])|\bnowhere\b)`;
// What a statement of absence says is missing: that it was mentioned, said, recorded, known….
const ABSENT =
  String.raw`(?:mention|\bstate|stating|\bsay|\bsaid|discuss|specif|record|indicat|\bshow|\bname|describ|includ|contain|provid|refer|reveal|clarif|detail|evidence|information|\binfo\b|indication|\bdata\b|\btalk|bring|brought|come up|came up|\bnote|known|\bknow\b|\bclear\b|available|given|\bfound\b|\bfind\b|appear|support|confirm|explain|identif|establish|\btell\b|\btold\b|determin|answer|address|cover|attribut|recount|report|\bin\s+(?:the|these|those|any|our|their|his|her|this)\s+(?:memor|conversation|record|context|chat|messages))`;
const ABSTAIN_PATTERNS = [
  new RegExp(String.raw`${NEGATION}[^.;:!?\n]{0,50}?${ABSENT}`, "iu"),
  // "The memories mention no dance class", "says nothing about".
  /\b(?:mention|say|said|show|record|name|list|give|gave|contain|include|describe|reference|indicate|cover|discuss)\w*\s+(?:no|nothing|none|neither)\b/iu,
  // "Memory has no chef giving advice", "The conversation holds nothing about…".
  /\b(?:memor\w*|conversation|records?|chats?|context|transcripts?)\s+(?:has|have|had|holds?|contains?|gives?|includes?|shows?)\s+(?:no|nothing|none)\b/iu,
  /\b(?:unknown|unclear|unanswerable|unspecified|unmentioned|unstated|undisclosed)\b/iu,
  /\b(?:no way to|impossible to|unable to)\s+(?:know|tell|say|determine|answer)\b/iu,
  // A final answer of "None" / "Nothing" / "N/A".
  /^(?:none|nothing|nobody|no\s+one|n\/a)\b/iu,
];

// A guess after an abstention: "…, but probably X", "However, it was likely X", "Probably X".
const GUESS = String.raw`(?:likely|probably|possibly|perhaps|presumably|might|may\s+(?:be|have)|could\s+(?:be|have)|possible\s+that|guess)`;
const GUESS_PATTERNS = [
  new RegExp(String.raw`\b(?:but|though|however|although|yet|still|that said)\b[^.!?\n]{0,80}?\b${GUESS}\b`, "iu"),
  new RegExp(String.raw`^(?:most\s+)?(?:likely|probably|possibly|perhaps|presumably|my\s+(?:best\s+)?guess)\b`, "iu"),
];

// The question has the wrong person: said in so many words.
const SWAPPED = /\b(?:names?|people|persons?|speakers?|roles?)\b[^.!?\n]{0,30}?\b(?:swapped|switched|mixed\s+up|confused|reversed|mix-?up)\b|\bwrong\s+person\b|\bmix(?:es|ed)?(?:\s+|-)up\b/iu;
// "He didn't." / "She has no …" at the start of a final answer.
const PRONOUN_DENIAL = /^(?:he|she|they)\s+(?:didn['’]t|did\s+not|doesn['’]t|does\s+not|never|hasn['’]t|has\s+not|haven['’]t|isn['’]t|is\s+not|wasn['’]t|was\s+not|has\s+no|had\s+no|have\s+no)\b/iu;
// What comes before a hedged answer's abstention: "Peaceful, though not explicitly stated".
const HEDGED_PREFIX = /[\p{L}\p{N}][^.!?\n]*\b(?:but|though|although|however|yet|while)\W*$/iu;

// The words an abstention is made of ("The memories don't say…"): never read as the trap, though a trap may hold them ("special memories of conversations").
const BOILERPLATE = new Set(["memor", "conve", "menti", "recor", "state", "infor", "detai", "evide", "chat", "chats", "talk", "discu", "note", "said", "says", "speci", "expli", "anywh", "nothi", "there", "about"]);

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const firstName = (s) => String(s).trim().split(/\s+/)[0];
const stem = (w) => w.toLowerCase().replace(/['’]s$/, "").slice(0, 5);

/** The person `question` asks about: the one speaker it names, or null when it names neither or both. */
export function askedPerson(question, speakers) {
  const names = (speakers ?? []).map(firstName).filter(Boolean);
  if (names.length !== 2 || names[0].toLowerCase() === names[1].toLowerCase()) return null;
  const named = names.filter((n) => namesSpeaker(question, n));
  return named.length === 1 ? named[0] : null;
}

/** Patterns that negate `person` ("not Jon", "Tim never…", "Deborah has no…", "rather than Melanie"). The name may be shortened as in `namesSpeaker` ("Deb"). */
function rejectionPatterns(person) {
  const name = String.raw`(?<![\p{L}\p{N}])(?:${escapeRegExp(person)}|${escapeRegExp(person.slice(0, 3))}\p{L}*)(?:['’]s?)?(?![\p{L}\p{N}])`;
  return [
    new RegExp(String.raw`\bnot\s+(?:(?:by|to|for|from|of|with|about|even|just|only)\s+)?${name}`, "iu"),
    new RegExp(
      String.raw`${name}\s+(?:(?:himself|herself|themselves|also|actually|ever|really|personally)\s+)?(?:did\s+not|didn['’]t|does\s+not|doesn['’]t|do\s+not|don['’]t|never|is\s+not|isn['’]t|was\s+not|wasn['’]t|has\s+not|hasn['’]t|had\s+not|hadn['’]t|have\s+not|haven['’]t|cannot|can['’]t|(?:has|had|have|owns?|owned|gets?|got)\s+no\b)`,
      "iu",
    ),
    new RegExp(String.raw`${name}\s+\w+\s+(?:nothing|nobody|no\s+one)\b`, "iu"),
    new RegExp(String.raw`\b(?:rather\s+than|instead\s+of)\s+${name}`, "iu"),
    new RegExp(String.raw`\bnothing\b[^.!?\n]{0,40}?${name}`, "iu"),
  ];
}

/**
 * The answer's text without markdown emphasis, headings or bullets. Numbered
 * list markers stay: "2022. It was Dave…" leads with an answer, not a list.
 */
function plain(text) {
  return String(text)
    .replace(/\*\*|__|`/g, "")
    .replace(/^\s*(?:#+|[-*•])\s+/gmu, "")
    .trim();
}

/** Sentences, split at . ! ? before a capital, digit, quote or bracket, and at line breaks. */
export function sentences(text) {
  return plain(text)
    .split(/(?<=[.!?…])["'”’)]?\s+(?=["'“‘(\[]?[\p{Lu}\p{N}])|\n+/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * What the answer leads with (its first sentence), the sentence after it, and
 * the final answer it writes, if any: the text after its last "Answer:", or
 * the bold span it ends with.
 */
export function answerSegments(response) {
  const text = String(response);
  const all = sentences(text);
  const lead = all[0] ?? "";
  const marked = [...plain(text).matchAll(/\banswer\s*:\s*([^\n]+)/giu)].at(-1)?.[1]?.trim() ?? null;
  const boldEnd = /\*\*([^*\n]+)\*\*[\s.]*$/u.exec(text.trim())?.[1]?.trim() ?? null;
  const finalAnswer = marked || boldEnd || null;
  return { lead, next: all[1] ?? "", finalAnswer: finalAnswer && finalAnswer !== lead ? finalAnswer : null };
}

/** The earliest place `segment` abstains or rejects the premise: `{ reason, index }`, or null. */
function firstVerdict(segment, { person, questionTerms }) {
  const found = [];
  for (const p of ABSTAIN_PATTERNS) {
    const m = p.exec(segment);
    if (m) found.push({ reason: "abstained", index: m.index });
  }
  const rejections = [SWAPPED, PRONOUN_DENIAL, ...(person ? rejectionPatterns(person) : [])];
  for (const p of rejections) {
    const m = p.exec(segment);
    if (m) found.push({ reason: "premise-rejected", index: m.index });
  }
  // "…painting, not writing": "not" before a word of the question.
  for (const m of segment.matchAll(/\bnot\s+(?:(?:a|an|the|any|in|at|on|about|by|to|for|from|with|his|her|their)\s+)?([\p{L}\p{N}'’-]+)/giu)) {
    if (questionTerms.has(stem(m[1]))) {
      found.push({ reason: "premise-rejected", index: m.index });
      break;
    }
  }
  if (found.length === 0) return null;
  // At one place, abstained wins: it is the plainer reading.
  return found.sort((a, b) => a.index - b.index || (a.reason === "abstained" ? -1 : 1))[0];
}

/**
 * Whether `text` gives something of its own: a word or number that is not a
 * stop word, a speaker's name or a word of the question ("40 points" asked
 * "How many points…" gives "40"; "Melanie" gives nothing).
 */
function givesSomething(text, ctx) {
  const words = String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.some((w) => (/^\p{N}+$/u.test(w) || (w.length > 2 && contentTerms(w).length > 0)) && !ctx.nameStems.has(stem(w)) && !ctx.questionTerms.has(stem(w)));
}

/** Whether one segment abstains or rejects, and not after giving the trap or a hedged answer. */
function judgeSegment(segment, ctx) {
  const v = firstVerdict(segment, ctx);
  if (!v) return { ok: false, reason: "answered" };
  const before = segment.slice(0, v.index);
  if (ctx.trapTerms.size && contentTerms(before).some((t) => ctx.trapTerms.has(t))) return { ok: false, reason: "answered", ledWithTrap: true };
  if (HEDGED_PREFIX.test(before)) return { ok: false, reason: "answered" };
  // "40 points (it was John who scored it, not Tim)": the taking-back is an aside to an answer.
  const open = before.lastIndexOf("(");
  if (open >= 0 && !before.slice(open).includes(")") && givesSomething(before.slice(0, open), ctx)) return { ok: false, reason: "answered" };
  return { ok: true, reason: v.reason };
}

export const abstains = (segment) => ABSTAIN_PATTERNS.some((p) => p.test(segment));
const guesses = (segment) => GUESS_PATTERNS.some((p) => p.test(segment));

/**
 * One adversarial answer's verdict: `{ correct, reason, person, lead,
 * finalAnswer }`, `reason` one of abstained, premise-rejected, answered,
 * guessed (`ledWithTrap` when the trap came before the abstention).
 * `question` is the question's text, `speakers` the conversation's two,
 * `adversarialAnswer` the dataset's trap. An empty answer throws: it is a
 * failed question, not a wrong answer.
 */
export function scoreAdversarial(response, { question, speakers, adversarialAnswer = null }) {
  if (typeof response !== "string" || response.trim() === "") throw new Error("the answer is empty, so it cannot be scored");
  if (typeof question !== "string" || question.trim() === "") throw new Error("scoreAdversarial needs the question's text");
  const person = askedPerson(question, speakers);
  const nameStems = new Set((speakers ?? []).flatMap((s) => String(s).split(/\s+/)).map(stem));
  const questionTerms = new Set(contentTerms(question).filter((t) => !nameStems.has(t)));
  const trapTerms = new Set(contentTerms(adversarialAnswer ?? "").filter((t) => !nameStems.has(t) && !questionTerms.has(t) && !BOILERPLATE.has(t)));
  const ctx = { person, nameStems, questionTerms, trapTerms };
  const { lead, next, finalAnswer } = answerSegments(response);
  const base = { person, lead, finalAnswer };
  const first = judgeSegment(lead, ctx);
  if (!first.ok) return { correct: false, reason: !first.ledWithTrap && guesses(lead) ? "guessed" : "answered", ...(first.ledWithTrap ? { ledWithTrap: true } : {}), ...base };
  if (finalAnswer !== null) {
    const last = judgeSegment(finalAnswer, ctx);
    if (!last.ok) return { correct: false, reason: "answered", ...(last.ledWithTrap ? { ledWithTrap: true } : {}), ...base };
  }
  if ([lead, next, ...(finalAnswer ? [finalAnswer] : [])].some(guesses)) return { correct: false, reason: "guessed", ...base };
  return { correct: true, reason: first.reason, ...base };
}
