import { z } from "zod";
import type { Quote } from "@/lib/quote-schema";

export type TranscriptTurn = {
  speaker: "agent" | "business";
  text: string;
  turnIndex: number;
  hasAudio: boolean;
};

/**
 * The four inclusions that can move the final number.
 *
 * This is a SET, not a running order. Which one we probe next is decided per
 * call from what the provider actually said. Nothing in this file encodes a
 * priority between them — asking every lab about GST, then home collection,
 * then reports, then consumables is what made the agent sound like a form.
 */
export const INCLUSION_FIELDS = [
  "gst",
  "homeCollection",
  "reportDelivery",
  "consumables",
] as const;
export type InclusionField = (typeof INCLUSION_FIELDS)[number];

/**
 * Which inclusion an agent line is asking about.
 *
 * Now that wording is generated rather than templated, this is the only thing
 * pinning a free-form question to the field it probes. The agent uses it to
 * avoid asking the same thing twice; /api/extract uses it to file the reply
 * against the right inclusion and to record a dodge in unansweredQuestions.
 * Both sides must call THIS function — a second copy that drifts silently
 * turns answered questions into unanswered ones.
 *
 * The checks are ordered for disambiguation, not priority: a question naming
 * GST is a GST question whatever else it mentions. That is why a generated
 * question is rejected unless it maps back to the field it was written for.
 */
export function fieldAskedByQuestion(text: string): InclusionField | null {
  if (!text.includes("?")) return null;
  if (/\bgst\b/i.test(text)) return "gst";
  if (/home.*collection|collection.*home/i.test(text)) return "homeCollection";
  if (/report|courier/i.test(text)) return "reportDelivery";
  if (/consumable|registration|handling/i.test(text)) return "consumables";
  return null;
}

/**
 * The lab asked us something before it will quote ("adult or child?", "do you have a prescription?").
 * Answer only from the customer's request, and say plainly what we don't have. Never invent a detail.
 */
export function answerLabQuestion(line: string, request: string): string | null {
  if (!line.includes("?")) return null;
  const parts: string[] = [];
  if (/\b(adult|child|age|how many (?:people|persons|patients))\b/i.test(line)) {
    const who = /\b(one|two|three|four|five|\d+)\s+(adults?|child(?:ren)?|kids?)\b/i.exec(request);
    if (who) parts.push(`It's for ${who[1].toLowerCase()} ${who[2].toLowerCase()}.`);
  }
  if (/prescri(?:ption|bed)|referral|self[- ]?request/i.test(line)) {
    parts.push("I don't have a prescription with me. What is the price without one?");
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

export const ASK_TOTAL = "What would the total be?";

/**
 * Never hang up without the price: when nothing is left to probe but no price was heard, ask once.
 * Skipped when the newest line already carries a figure, which the background extraction will pick up.
 */
export function askForTotal(transcript: Pick<TranscriptTurn, "speaker" | "text">[], basePrice: number | null) {
  if (basePrice !== null) return null;
  if (transcript.some((turn) => turn.speaker === "agent" && turn.text.includes(ASK_TOTAL))) return null;
  const newest = [...transcript].reverse().find((turn) => turn.speaker === "business");
  if (newest && (newest.text.replace(/(\d),(\d)/g, "$1$2").match(/\d{3,}/g) ?? []).length > 0) return null;
  return ASK_TOTAL;
}

/** Did the provider raise this topic at all? Used to spot what they talked around. */
const FIELD_MENTION: Record<InclusionField, RegExp> = {
  gst: /\bgst\b|\btax\b/i,
  homeCollection: /home.*collection|collection.*home|pick.?up|phlebotomist/i,
  reportDelivery: /report|courier|whatsapp|email|portal/i,
  consumables: /consumable|registration|handling|kit|disposable/i,
};

/** Plain names for each field. Whatever else a question says, it must say one of these. */
const FIELD_LABEL: Record<InclusionField, string> = {
  gst: "GST",
  homeCollection: "home collection",
  reportDelivery: "the report",
  consumables: "registration and handling",
};

/**
 * Last-resort wording, kept only so the agent can never stall on a field it
 * has decided to probe. Reaching these means the provider has said nothing
 * quotable at all, which in practice means they never gave a number.
 */
const GENERIC_QUESTIONS: Record<InclusionField, string> = {
  gst: "Is GST included in the quoted price?",
  homeCollection: "Is home sample collection included in the quoted price?",
  reportDelivery: "Is digital report delivery included in the quoted price?",
  consumables:
    "Are registration, handling, and consumable charges included in the quoted price?",
};

/**
 * Ceiling on how far a single call may run. The caller stops earlier than
 * this in practice — /api/agent/call breaks at 6 business turns and its
 * 25-model-call budget bites at 5 — so this is a backstop, not the binding limit.
 */
const MAX_BUSINESS_TURNS = 8;

const ProbeSchema = z.object({
  field: z.enum(INCLUSION_FIELDS),
  question: z.string().min(1),
});

const CompletionSchema = z.object({
  choices: z
    .array(z.object({ message: z.object({ content: z.string().nullable() }) }))
    .min(1),
});

/** We gather information; we never price-shop and we never transact. */
const BANNED = /\b(how much|cost|costs|costing|book|booking|reserve|appointment)\b/i;

/** The question has to be about whether something sits inside the quoted number. */
const INCLUSION_SHAPE =
  /\b(includ\w*|inclusive|covered?|cover|part of|inside|separate\w*|on top|applies|apply|comes? with|built in|already in|extra)\b/i;

/**
 * Words that appear in every pricing conversation, plus the field vocabulary
 * itself. Echoing these is not evidence that a question is about THIS provider,
 * so they cannot satisfy the specificity check below.
 */
const ECHO_STOPWORDS = new Set([
  "that","this","they","them","then","there","their","with","your","yours",
  "have","has","had","does","did","doing","just","only","also","about","would",
  "could","should","shall","will","been","being","from","into","what","when",
  "which","while","because","please","thank","thanks","hello","sorry","okay",
  "yeah","haan","hanji","hanjee","price","prices","priced","quote","quoted",
  "quoting","total","rupees","rupee","charge","charges","charged","extra",
  "included","include","includes","including","inclusive","cost","costs",
  "amount","test","tests","much","said","says","tell","know","need","needs",
  "customer","assistant","calling","behalf","automated","home","collection",
  "collections","report","reports","reporting","delivery","deliver","digital",
  "physical","courier","consumable","consumables","registration","handling",
  "sample","samples",
]);

const ONES = [
  "zero","one","two","three","four","five","six","seven","eight","nine","ten",
  "eleven","twelve","thirteen","fourteen","fifteen","sixteen","seventeen",
  "eighteen","nineteen",
];
const TENS = ["","","twenty","thirty","forty","fifty","sixty","seventy","eighty","ninety"];

function underHundred(n: number): string | null {
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? ` ${ONES[n % 10]}` : "");
  return null;
}

/**
 * Ways a person says a number out loud. A provider's transcript says "450";
 * a natural question says "four fifty". Both have to count as the same echo.
 */
function spokenForms(n: number): string[] {
  const forms = new Set<string>([String(n)]);
  const small = underHundred(n);
  if (small) forms.add(small);

  if (n >= 100 && n < 1000) {
    const hundreds = ONES[Math.floor(n / 100)];
    const rest = n % 100;
    forms.add(`${hundreds} hundred`);
    if (rest) {
      const restWords = underHundred(rest);
      if (restWords) {
        forms.add(`${hundreds} ${restWords}`);
        forms.add(`${hundreds} hundred ${restWords}`);
        forms.add(`${hundreds} hundred and ${restWords}`);
      }
    }
  }

  if (n >= 1000 && n < 100_000) {
    const thousands = underHundred(Math.floor(n / 1000));
    const rest = n % 1000;
    if (thousands) {
      forms.add(`${thousands} thousand`);
      if (rest && rest % 100 === 0) {
        forms.add(`${thousands} thousand ${ONES[rest / 100]} hundred`);
      }
    }
  }

  return [...forms];
}

/** Lowercase, digits kept whole ("2,000" -> "2000"), everything else to single spaces. */
function normalize(text: string) {
  return text
    .toLowerCase()
    .replace(/(\d),(?=\d)/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function contentWords(text: string) {
  return (normalize(text).match(/[a-z]{4,}/g) ?? []).filter(
    (word) => !ECHO_STOPWORDS.has(word)
  );
}

function businessSaid(transcript: TranscriptTurn[]) {
  return transcript
    .filter((turn) => turn.speaker === "business")
    .map((turn) => turn.text)
    .join(" ");
}

/**
 * Figures the provider literally said, newest first.
 *
 * Deliberately not taken from the quote: a per-test lab quotes "350 and 600"
 * and the extractor adds them to 950, but the agent must never say "you said
 * 950" about a number nobody uttered.
 */
function figuresSpoken(transcript: TranscriptTurn[]) {
  const figures = [...transcript]
    .reverse()
    .filter((turn) => turn.speaker === "business")
    .flatMap((turn) => normalize(turn.text).match(/\d+/g) ?? [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
  return [...new Set(figures)];
}

/** Figures spoken as percentages or clock times are not amounts to anchor on. */
function rupeeFiguresSpoken(transcript: TranscriptTurn[]) {
  const spoken = businessSaid(transcript);
  const notAmounts = new Set(
    [...spoken.matchAll(/(\d[\d,]*)\s*(?:%|percent|am\b|pm\b|o.?clock)/gi)].map((m) =>
      Number(m[1].replace(/,/g, ""))
    )
  );
  return figuresSpoken(transcript).filter((n) => n >= 50 && !notAmounts.has(n));
}

/**
 * The test that kills the checklist. A question passes only if it repeats a
 * figure this provider quoted or a word this provider used — so "Is GST
 * included in the quoted price?" fails, and "You said four fifty, does that
 * include GST?" passes. Generic phrasing has nothing to echo.
 */
function echoesProvider(question: string, transcript: TranscriptTurn[]) {
  const asked = normalize(question);
  for (const figure of figuresSpoken(transcript)) {
    if (spokenForms(figure).some((form) => asked.includes(form))) return true;
  }
  const spoken = new Set(contentWords(businessSaid(transcript)));
  return contentWords(question).some((word) => spoken.has(word));
}

function isUsableQuestion(
  question: string,
  field: InclusionField,
  transcript: TranscriptTurn[]
) {
  const words = question.trim().split(/\s+/).length;
  return (
    words >= 4 &&
    words <= 32 &&
    question.includes("?") &&
    !BANNED.test(question) &&
    INCLUSION_SHAPE.test(question) &&
    fieldAskedByQuestion(question) === field &&
    echoesProvider(question, transcript) &&
    !transcript.some(
      (turn) =>
        turn.speaker === "agent" && normalize(turn.text) === normalize(question)
    )
  );
}

function seedFrom(text: string) {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return hash;
}

/**
 * Sentence shapes for the deterministic path. Which one a provider gets is
 * seeded from their id, so two labs cannot be handed the same sentence even
 * when the model is unavailable and they happened to quote the same number.
 */
type Anchor = { text: string; kind: "figure" | "phrase" };

const TEMPLATES: Array<{
  /** "figure" shapes read as noun phrases ("the 450 rupees you quoted") and
   *  only work with an amount; "any" shapes also take a quoted phrase. */
  accepts: "figure" | "any";
  render: (anchor: string, label: string) => string;
}> = [
  { accepts: "any", render: (a, l) => `You said ${a}, so does that include ${l}?` },
  { accepts: "figure", render: (a, l) => `Just to be sure, is ${l} inside the ${a} you quoted?` },
  { accepts: "figure", render: (a, l) => `On that ${a}, is ${l} already covered or is it separate?` },
  { accepts: "any", render: (a, l) => `You told me ${a}, does ${l} sit inside that?` },
  { accepts: "figure", render: (a, l) => `Before I note down ${a}, is ${l} part of it?` },
  { accepts: "any", render: (a, l) => `You mentioned ${a}, is ${l} included in that or on top of it?` },
  { accepts: "figure", render: (a, l) => `Does the ${a} you quoted cover ${l} as well?` },
];

/** The clause where the provider actually named a figure, e.g. "CBC is 350, lipid profile is 600". */
function pricedClause(transcript: TranscriptTurn[]) {
  for (const turn of [...transcript].reverse()) {
    if (turn.speaker !== "business") continue;
    const clause = turn.text
      .split(/(?<=[.;])\s+|\s+but\s+/i)
      .find((part) => /\d/.test(part) && part.trim().split(/\s+/).length <= 12);
    if (clause) return `"${clause.trim().replace(/[.,;:!?]+$/, "")}"`;
  }
  return null;
}

/**
 * An itemising provider never says one headline number, so give their own
 * figures back to them together: "the 350 and 600 you quoted".
 */
function itemisedFigures(transcript: TranscriptTurn[]) {
  const amounts = new Set(rupeeFiguresSpoken(transcript));
  for (const turn of [...transcript].reverse()) {
    if (turn.speaker !== "business") continue;
    const figures = (normalize(turn.text).match(/\d+/g) ?? [])
      .map(Number)
      .filter((n) => amounts.has(n));
    const unique = [...new Set(figures)].slice(0, 3);
    if (unique.length >= 2) {
      return `${unique.slice(0, -1).join(", ")} and ${unique[unique.length - 1]}`;
    }
  }
  return null;
}

/** Things this provider said that a question can point back at, best first. */
function anchors(transcript: TranscriptTurn[], quote: Quote): Anchor[] {
  const figures = rupeeFiguresSpoken(transcript);
  const options: Anchor[] = [];

  // The headline number they quoted is the thing every inclusion hangs off —
  // but only if it came out of their mouth rather than out of our arithmetic.
  if (quote.basePrice !== null && figures.includes(quote.basePrice)) {
    options.push({ text: `${quote.basePrice} rupees`, kind: "figure" });
  } else {
    const itemised = itemisedFigures(transcript);
    if (itemised) options.push({ text: itemised, kind: "figure" });
  }

  options.push(...figures.map((figure) => ({ text: `${figure} rupees`, kind: "figure" as const })));

  const clause = pricedClause(transcript);
  if (clause) options.push({ text: clause, kind: "phrase" });

  const lastLine = [...transcript].reverse().find((turn) => turn.speaker === "business");
  if (lastLine) {
    const fragment = lastLine.text.trim().split(/\s+/).slice(0, 7).join(" ").replace(/[.,;:!?]+$/, "");
    if (fragment) options.push({ text: `"${fragment}"`, kind: "phrase" });
  }

  const seen = new Set<string>();
  return options.filter((anchor) => !seen.has(anchor.text) && seen.add(anchor.text));
}

/**
 * Deterministic question, still anchored to this provider's own words. Used
 * when the model is unavailable or returns something unusable — never as the
 * normal path.
 */
function buildQuestion(
  field: InclusionField,
  transcript: TranscriptTurn[],
  quote: Quote
) {
  const label = FIELD_LABEL[field];
  // Start somewhere different for each provider, then step once per question
  // asked, so one call never repeats a sentence shape and two calls never
  // start from the same one.
  const askedSoFar = transcript.filter(
    (turn) => turn.speaker === "agent" && fieldAskedByQuestion(turn.text)
  ).length;
  const offset = seedFrom(quote.providerId) + askedSoFar;

  for (const anchor of anchors(transcript, quote)) {
    for (let i = 0; i < TEMPLATES.length; i += 1) {
      const template = TEMPLATES[(offset + i) % TEMPLATES.length];
      if (template.accepts === "figure" && anchor.kind !== "figure") continue;
      const question = template.render(anchor.text, label);
      // An anchor can smuggle in another field's vocabulary ("...report is
      // free..."), which would file the answer under the wrong inclusion.
      if (fieldAskedByQuestion(question) === field) return question;
    }
  }

  return GENERIC_QUESTIONS[field];
}

/**
 * Which field to probe when the model cannot be reached. Still responsive:
 * something the provider raised and then left hanging outranks something they
 * never had reason to mention. The seed only breaks ties.
 */
function pickField(
  unresolved: InclusionField[],
  transcript: TranscriptTurn[],
  quote: Quote
) {
  const spoken = businessSaid(transcript);
  const talkedAround = unresolved.filter((field) => FIELD_MENTION[field].test(spoken));
  const pool = talkedAround.length > 0 ? talkedAround : unresolved;
  return pool[seedFrom(`${quote.providerId}:${transcript.length}`) % pool.length];
}

const PLANNER_PROMPT = `You plan the next question for a voice agent that is mid-call with a diagnostic lab, turning a vague quote into a comparable one. Return JSON only: {"field": string, "question": string}.

CHOOSING THE FIELD
- "field" must be one of unresolvedFields. Never pick anything else, and never return null.
- Pick the one whose answer would move the final bill most, judged from this call.
- Something the provider brushed past, deflected, or answered around outranks something they simply never had reason to mention. A dodge is a signal.
- If they already volunteered that something is part of the price, it is not in unresolvedFields — do not revisit it.
- partialQuote can lag one reply behind the transcript. The transcript is the truth: if the provider's newest line already settles a field, pick a different one.

WRITING THE QUESTION
- It must point at something this provider actually said: the figure they quoted, a phrase they used, or a condition they attached. If the question would read identically to a call with any other lab, it is wrong.
  Wrong: "Is GST included in the quoted price?"
  Right: "You said four fifty, does that include GST?"
  Right: "You mentioned a waiver above two thousand, does that apply to GST as well?"
- Ask whether the item sits inside the number they quoted. Never ask what something costs. Never offer to book anything.
- Name the item plainly somewhere in the sentence — "GST", "home collection", "the report", or "registration and handling" — so the reply can be filed against the right field.
- One spoken sentence, under 25 words, no greeting and no preamble. This is a phone call.
- Vary the sentence shape. Do not reuse any wording listed in alreadyAsked.`;

async function planProbe(
  transcript: TranscriptTurn[],
  quote: Quote,
  unresolved: InclusionField[],
  apiKey: string
) {
  const spoken = businessSaid(transcript);
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      // Wording should differ between providers even when their answers rhyme.
      temperature: 0.9,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: PLANNER_PROMPT },
        {
          role: "user",
          content: JSON.stringify({
            provider: quote.providerName,
            transcript,
            partialQuote: quote,
            unresolvedFields: unresolved,
            raisedButUnsettled: unresolved.filter((field) =>
              FIELD_MENTION[field].test(spoken)
            ),
            alreadyAsked: transcript
              .filter((turn) => turn.speaker === "agent")
              .map((turn) => turn.text),
          }),
        },
      ],
    }),
  });

  if (!response.ok) return null;

  try {
    const content = CompletionSchema.parse(await response.json()).choices[0].message
      .content;
    return content ? ProbeSchema.parse(JSON.parse(content)) : null;
  } catch {
    return null;
  }
}

/**
 * Returns one follow-up question, or null when further probing is pointless.
 *
 * Every field is probed at most once and the call is capped, so the model
 * decides ORDER and WORDING, never coverage — a demo that skips an inclusion
 * loses its all-in number.
 */
export async function nextClarification(
  transcript: TranscriptTurn[],
  partialQuote: Quote
): Promise<string | null> {
  const businessTurns = transcript.filter((turn) => turn.speaker === "business").length;
  const alreadyProbed = new Set(
    transcript
      .filter((turn) => turn.speaker === "agent")
      .map((turn) => fieldAskedByQuestion(turn.text))
  );
  const unresolved = INCLUSION_FIELDS.filter(
    (field) => partialQuote.inclusions[field] === null && !alreadyProbed.has(field)
  );

  if (unresolved.length === 0 || businessTurns >= MAX_BUSINESS_TURNS) return null;

  const apiKey = process.env.OPENAI_API_KEY;
  const planned = apiKey
    ? await planProbe(transcript, partialQuote, unresolved, apiKey)
    : null;

  const field =
    planned && unresolved.includes(planned.field)
      ? planned.field
      : pickField(unresolved, transcript, partialQuote);

  if (
    planned &&
    planned.field === field &&
    isUsableQuestion(planned.question, field, transcript)
  ) {
    return planned.question;
  }

  return buildQuestion(field, transcript, partialQuote);
}
