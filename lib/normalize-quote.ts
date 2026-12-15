import { z } from "zod";
import { inclusionForLabel, Quote } from "@/lib/quote-schema";
import { fieldAskedByQuestion, type InclusionField, type TranscriptTurn } from "@/lib/clarify";

/** What the extraction model returns, before the server's own rules run. */
export const ExtractedFields = Quote.pick({
  status: true,
  basePrice: true,
  unit: true,
  inclusions: true,
  extras: true,
  lineItems: true,
  conditions: true,
  turnaroundHours: true,
  availability: true,
  confidence: true,
  sourceQuotes: true,
  unansweredQuestions: true,
});
export type ExtractedFields = z.infer<typeof ExtractedFields>;

/**
 * Same four fields the agent probes. The question-to-field matcher lives in
 * lib/clarify.ts and is imported rather than re-implemented: the agent now
 * phrases each question freely, so if the two sides disagreed about what a
 * question was asking, the answer would be filed against the wrong inclusion.
 */
type InclusionKey = InclusionField;

function serviceIsIncluded(text: string, field: InclusionKey) {
  const service =
    field === "homeCollection"
      ? "home.*collection"
      : field === "reportDelivery"
      ? "report|courier"
      : field === "consumables"
      ? "consumable|registration|handling"
      : "gst";
  return new RegExp(
    "(?:" + service + ").{0,50}(?:included|inclusive|free|no charge)|(?:included|inclusive|free|no charge).{0,50}(?:" + service + ")",
    "i"
  ).test(text);
}

function servicePattern(field: InclusionKey) {
  if (field === "homeCollection") return "(?:home|at home).{0,50}(?:collection|sample|phlebotomist|technician)|(?:collection|sample).{0,50}(?:home|at home)";
  if (field === "reportDelivery") return "report|courier|whatsapp|email|portal";
  if (field === "consumables") return "consumable|registration|handling|kit|disposable";
  return "gst";
}

/** Words that say a thing is part of the price. A price next to these is the total, not a charge. */
const INCLUSION_WORDS =
  /\b(?:includ(?:e|es|ed|ing)|inclusive|covers?|covered|free|no (?:extra|additional) charges?|no charge|nothing extra)\b/i;

/** The lab talked about the item without answering: "we'll see when you come", "depends". */
const DODGE =
  /\b(?:when you (?:come|visit)|visit the lab|in person|will see|discuss|clarif(?:y|ied)|depends|need to confirm|let me (?:check|confirm)|not sure|can'?t say|cannot say)\b/i;

/** "It does not cover the report": says what a charge is not, not whether the item is in the price. */
const NEGATED_COVERAGE = /\b(?:does ?n[o']t|do ?n[o']t|is ?n[o']t|not)\s+(?:cover|include)/i;

const UNITS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

/** "one hundred rupees" → "100 rupees", "two thousand" → "2000": speech-to-text writes some amounts as words. */
export function numberWordsToDigits(text: string) {
  return text.replace(
    /\b(?:(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)(?:[\s-]+(?:and\s+)?)?)+\b/gi,
    (phrase) => {
      const words = phrase.toLowerCase().trim().split(/[\s-]+/).filter((w) => w !== "and");
      // "four fifty", "eight ninety": said prices in Indian English mean 450 and 890.
      if (words.length === 2 && UNITS[words[0]] >= 1 && UNITS[words[0]] <= 9 && UNITS[words[1]] >= 20 && UNITS[words[1]] % 10 === 0) {
        return `${UNITS[words[0]] * 100 + UNITS[words[1]]}${/\s$/.test(phrase) ? " " : ""}`;
      }
      let total = 0;
      let current = 0;
      for (const word of words) {
        if (word in UNITS) current += UNITS[word];
        else if (word === "hundred") current = (current || 1) * 100;
        else if (word === "thousand") {
          total += (current || 1) * 1000;
          current = 0;
        }
      }
      const value = total + current;
      // Leave lone small words alone ("one adult", "for two"); only amounts become digits.
      return value >= 20 ? `${value}${/\s$/.test(phrase) ? " " : ""}` : phrase;
    }
  );
}

/** Split at clause boundaries so "report is included, but home collection is extra" is two claims. */
function clauses(text: string) {
  return text.split(/[;.!?]\s*|,?\s+but\s+|,\s+(?=\w+(?:\s\w+)?\s+(?:is|are)\b)/i).filter((c) => c.trim());
}

export function answerSaysServiceIsExtra(text: string, field: InclusionKey): boolean {
  const parts = clauses(numberWordsToDigits(text));
  if (parts.length > 1) return parts.some((part) => answerSaysServiceIsExtra(part, field));
  text = parts[0] ?? text;
  const service = servicePattern(field);
  // "no extra charges" says the opposite of extra.
  const explicitExtra = "(?<!\\bno\\s)(?<!\\bnot\\s)(?<!\\bwithout\\s)(?<!\\bany\\s)(?:extra|additional|separate|chargeable)|not included|excluded";
  const hasCharge = "(?:₹|rs\\.?|rupees?)\\s*\\d+|\\d+\\s*(?:₹|rs\\.?|rupees?)|\\d+\\s*%";
  const near = (what: string) =>
    new RegExp(`(?:${service}).{0,50}(?:${what})|(?:${what}).{0,50}(?:${service})`, "i").test(text);
  if (near(explicitExtra)) return true;
  // "750 rupees includes everything: registration, handling…" names a price beside the item, but as the total.
  return near(hasCharge) && !INCLUSION_WORDS.test(text);
}

export function answerImpliesServiceIncluded(text: string, field: InclusionKey) {
  if (/\b(?:all[ -]?inclusive|no (?:extra|additional) charges?|no charge|nothing extra|that'?s all|(?:includes|covers|cover) (?:everything|it all)|everything is (?:included|covered))\b/i.test(text)) {
    return true;
  }
  if (/\b(?:it'?s|that'?s|just)?\s*₹?\s*\d+(?:\.\d+)?\s*(?:rupees?)?,?\s+only\b/i.test(text)) {
    return true;
  }
  // Naming how it is delivered ("reports come on WhatsApp") with no charge confirms it.
  return new RegExp(servicePattern(field), "i").test(text);
}

/** How the lab's direct answer settles an inclusion: false, true, or unknown (null). undefined = no opinion. */
export function settleFromAnswer(answer: string, field: InclusionKey): boolean | null | undefined {
  if (answerSaysServiceIsExtra(answer, field)) return false;
  if (serviceIsIncluded(answer, field)) return true; // "GST is included, but I need to confirm the age" answers GST
  if (DODGE.test(answer) || NEGATED_COVERAGE.test(answer)) return null;
  if (answerImpliesServiceIncluded(answer, field)) return true;
  return undefined;
}

type Turn = Pick<TranscriptTurn, "speaker" | "text" | "turnIndex">;

const FIELD_LABEL = { homeCollection: "home collection", reportDelivery: "report", consumables: "registration and handling" } as const;

/** The amount the lab put on an extra in this line: "home collection is 100 extra" → 100. */
export function statedCharge(line: string, field: keyof typeof FIELD_LABEL) {
  for (const sentence of numberWordsToDigits(line).split(/(?<=[.!?])\s+|\s+but\s+/i)) {
    if (!answerSaysServiceIsExtra(sentence, field)) continue;
    const match = new RegExp(`(?:${servicePattern(field)})[^.?!]{0,40}?(\\d[\\d,]*)`, "i").exec(sentence);
    if (match) return Number(match[match.length - 1].replace(/,/g, ""));
  }
  return null;
}

function numbersIn(text: string) {
  return (text.replace(/(\d),(\d)/g, "$1$2").match(/\d+/g) ?? []).map(Number);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Did the lab put this price on this test? "CBC is 350, lipid profile is 600" prices both;
 * "CBC and lipid profile are 700" prices neither on its own, so 700 + 700 is never summed.
 */
function pricedByName(item: { test: string; price: number }, others: string[], lines: string[]) {
  const pattern = new RegExp(`${escape(item.test)}([^\\d]{0,30}?)${item.price}(?!\\d)`, "i");
  return lines.some((line) => {
    const match = pattern.exec(line.replace(/(\d),(\d)/g, "$1$2"));
    return match !== null && !others.some((other) => match[1].toLowerCase().includes(other.toLowerCase()));
  });
}

/**
 * Settle each inclusion from what the lab actually said: things it volunteered as included,
 * its direct answer to the question about each item (a dodge stays unknown), priced extras,
 * and "GST is extra". Pure and fast, so the agent can use it before the model's extraction lands.
 */
export function settleInclusions(
  start: Quote["inclusions"],
  transcript: Turn[],
  extras: { label: string }[] = []
) {
  const businessLines = transcript.filter((turn) => turn.speaker === "business").map((turn) => turn.text);
  const inclusionAnswers = transcript.flatMap((turn, index) => {
    const field = turn.speaker === "agent" ? fieldAskedByQuestion(turn.text) : null;
    const answer = transcript[index + 1];
    return field && answer?.speaker === "business" ? [{ field, question: turn.text, answer: answer.text }] : [];
  });
  const inclusions = { ...start };

  for (const line of businessLines) {
    (["gst", "homeCollection", "reportDelivery", "consumables"] as const).forEach((field) => {
      if (serviceIsIncluded(line, field)) inclusions[field] = true;
    });
  }

  // "…home collection is 100 extra" said in passing settles it, asked about or not.
  for (const line of businessLines) {
    (["homeCollection", "reportDelivery", "consumables"] as const).forEach((field) => {
      if (answerSaysServiceIsExtra(line, field)) inclusions[field] = false;
    });
  }

  // The lab's direct answer to the question about an item wins, including a dodge:
  // if they talked around it, it stays unknown even when the model guessed.
  for (const { field, answer } of inclusionAnswers) {
    const settled = settleFromAnswer(answer, field);
    if (settled !== undefined) inclusions[field] = settled;
  }

  for (const extra of extras) {
    const field = inclusionForLabel(extra.label);
    if (field) inclusions[field] = false;
  }

  if (businessLines.some((line) => /\bgst\b.*\b(extra|18\s*%)/i.test(line))) inclusions.gst = false;

  return { inclusions, inclusionAnswers };
}

/**
 * The last full extraction, brought up to date with the lab's newest lines by the rules above.
 * Lets the agent pick its next question without waiting seconds for the model to re-extract.
 */
export function provisionalQuote(latest: Quote, transcript: Turn[]): Quote {
  return { ...latest, inclusions: settleInclusions(latest.inclusions, transcript, latest.extras).inclusions };
}

/**
 * The server's deterministic rules on top of the model's extraction: sum stated line items,
 * settle each inclusion from the lab's own answer to the question that asked about it,
 * and keep GST out of extras. No model calls, so every rule here is unit-tested.
 */
export function normalizeExtraction(
  extracted: ExtractedFields,
  transcript: Turn[],
  providerId: string,
  providerName: string
): Quote {
  const businessLines = transcript.filter((turn) => turn.speaker === "business").map((turn) => turn.text);

  // A service the model filed as a "test" (home collection: 100) is an extra, not part of the test total.
  const isService = (label: string) => {
    const field = inclusionForLabel(label);
    return field !== null && field !== "gst";
  };
  const tests = extracted.lineItems.filter((item) => !isService(item.test));
  const serviceExtras = extracted.lineItems
    .filter((item) => isService(item.test))
    .map((item) => ({ label: item.test, amount: item.price }));

  // A per-test provider can state every requested rate without volunteering their sum. Adding
  // them is arithmetic, not invention, but only when the lab really said each price.
  const priced = tests.filter((item): item is { test: string; price: number } => item.price !== null);
  const spoken = businessLines.map((line) => numbersIn(numberWordsToDigits(line)));
  const eachPriced =
    priced.every((item) => pricedByName(item, tests.map((t) => t.test).filter((t) => t !== item.test), businessLines)) ||
    // Speech-to-text can mangle a name ("Lithida profile is 600"). Different prices said in one line still
    // count; one price said once ("700 for both") never becomes two.
    (new Set(priced.map((item) => item.price)).size === priced.length &&
      spoken.some((said) => priced.every((item) => said.includes(item.price))));
  const lineItemTotal =
    tests.length > 1 && priced.length === tests.length && eachPriced
      ? priced.reduce((total, item) => total + item.price, 0)
      : null;
  const basePrice = lineItemTotal ?? extracted.basePrice;
  // "450 rupees for the CBC and lipid profile": one price for all the requested tests is their total.
  const coversAllTests = (line: string) =>
    (line.match(/\bcbc\b|lipid|\btsh\b|\bt3\b|\bt4\b|vitamin|hba1c|liver|kidney|thyroid/gi) ?? []).length >= 2 ||
    /\b(?:total|together|both|bundle|combined)\b/i.test(line);
  const unit =
    lineItemTotal !== null
      ? "total"
      : extracted.unit === null && basePrice !== null &&
          businessLines.some((line) => numbersIn(numberWordsToDigits(line)).includes(basePrice) && coversAllTests(line))
        ? "total"
        : extracted.unit;

  let extras = [...extracted.extras, ...serviceExtras].filter((extra) => !/\bgst\b/i.test(extra.label));

  // "The final price with the consultation charge and home collection is 1,210": those extras are
  // already inside the price. Adding them again would show 1,530.
  const finalSentences = businessLines
    .flatMap((line) => numberWordsToDigits(line).replace(/(\d),(\d)/g, "$1$2").split(/(?<=[.!?;])\s+/))
    .filter((sentence) => basePrice !== null && numbersIn(sentence).includes(basePrice) &&
      /\b(?:final|all[- ]in|altogether|in all|comes to|grand total|everything included)\b/i.test(sentence));
  const absorbed = extras.filter((extra) => {
    const keyword = extra.label.toLowerCase().replace(/\b(?:charge|fee|fees|cost|extra|additional)\b/g, "").trim();
    return keyword.length > 2 && finalSentences.some((sentence) => sentence.toLowerCase().includes(keyword));
  });
  extras = extras.filter((extra) => !absorbed.includes(extra));
  const { inclusions, inclusionAnswers } = settleInclusions(extracted.inclusions, transcript, extras);

  // "The total will be 1,090 plus 120 for home collection", after "a self-request adds 200": a total stated
  // after an extra may already contain it. Accept that only when the arithmetic shows it (890 + 200 = 1,090);
  // otherwise the total is ambiguous and the row gets no number instead of a double count.
  let ambiguousTotal: string | null = null;
  const turnNumbers = businessLines.map((line) => numbersIn(numberWordsToDigits(line)));
  const totalTurn = basePrice === null ? -1 : businessLines.findIndex((line, i) =>
    turnNumbers[i].includes(basePrice) && /\b(?:total|final|comes to|altogether|all[- ]in)\b/i.test(line));
  if (totalTurn !== -1 && basePrice !== null) {
    const totalLine = businessLines[totalTurn].toLowerCase();
    const words = (label: string) =>
      label.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3 && !/^(charge|charges|fee|fees|cost|extra|additional)$/.test(w));
    for (const extra of [...extras]) {
      if (extra.amount === null || words(extra.label).some((w) => totalLine.includes(w))) continue;
      const statedAt = businessLines.findIndex((line, i) =>
        turnNumbers[i].includes(extra.amount!) && words(extra.label).some((w) => line.toLowerCase().includes(w)));
      if (statedAt === -1 || statedAt >= totalTurn) continue;
      const earlier = turnNumbers.slice(0, totalTurn + 1).flat();
      if (earlier.includes(basePrice - extra.amount)) {
        absorbed.push(extra);
        extras = extras.filter((e) => e !== extra);
      } else {
        ambiguousTotal = `Does the ${basePrice} total include the ${extra.label}?`;
      }
    }
  }

  for (const extra of absorbed) {
    const field = inclusionForLabel(extra.label);
    if (field && field !== "gst") inclusions[field] = true;
  }

  const absorbedFields = new Set(absorbed.map((extra) => inclusionForLabel(extra.label)));

  // An extra the lab priced out loud but the model left out.
  for (const field of ["homeCollection", "reportDelivery", "consumables"] as const) {
    if (inclusions[field] !== false || absorbedFields.has(field) || extras.some((extra) => inclusionForLabel(extra.label) === field)) continue;
    const amount = businessLines.map((line) => statedCharge(line, field)).find((n) => n !== null);
    if (amount !== undefined) extras.push({ label: FIELD_LABEL[field], amount });
  }

  const unansweredQuestions = [
    ...new Set([
      ...extracted.unansweredQuestions,
      ...inclusionAnswers
        .filter(({ field }) => inclusions[field] === null)
        .map(({ question }) => question),
    ]),
  ];

  if (ambiguousTotal) unansweredQuestions.push(ambiguousTotal);
  const normalized = {
    ...extracted,
    basePrice: ambiguousTotal ? null : basePrice,
    unit: ambiguousTotal ? null : unit,
    inclusions,
    extras,
    lineItems: tests,
    unansweredQuestions,
  };
  const quote = Quote.parse({
    ...normalized,
    providerId,
    providerName,
    currency: "INR",
    allInPrice: null,
    allInAssumptions: [],
    failureReason:
      basePrice === null &&
      (extracted.status === "no_quote" || extracted.status === "unreachable")
        ? "Provider did not give a firm price."
        : null,
  });
  return quote;
}
