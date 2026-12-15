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
  /\b(?:includ(?:es|ed|ing)|inclusive|covers?|covered|free|no (?:extra|additional) charges?|no charge|nothing extra)\b/i;

/** The lab talked about the item without answering: "we'll see when you come", "depends". */
const DODGE =
  /\b(?:when you (?:come|visit)|visit the lab|in person|will see|discuss|clarif(?:y|ied)|depends|need to confirm|let me (?:check|confirm)|not sure|can'?t say|cannot say)\b/i;

/** "It does not cover the report": says what a charge is not, not whether the item is in the price. */
const NEGATED_COVERAGE = /\b(?:does ?n[o']t|do ?n[o']t|is ?n[o']t|not)\s+(?:cover|include)/i;

export function answerSaysServiceIsExtra(text: string, field: InclusionKey) {
  const service = servicePattern(field);
  const explicitExtra = "(?:extra|not included|additional|separate|chargeable|excluded)";
  const hasCharge = "(?:₹|rs\\.?|rupees?)\\s*\\d+|\\d+\\s*(?:₹|rs\\.?|rupees?)|\\d+\\s*%";
  const near = (what: string) =>
    new RegExp(`(?:${service}).{0,50}(?:${what})|(?:${what}).{0,50}(?:${service})`, "i").test(text);
  if (near(explicitExtra)) return true;
  // "750 rupees includes everything: registration, handling…" names a price beside the item, but as the total.
  return near(hasCharge) && !INCLUSION_WORDS.test(text);
}

export function answerImpliesServiceIncluded(text: string, field: InclusionKey) {
  if (/\b(?:all[ -]?inclusive|no (?:extra|additional) charges?|no charge|nothing extra|that'?s all)\b/i.test(text)) {
    return true;
  }
  if (/\b(?:it'?s|that'?s|just)?\s*₹?\s*\d+(?:\.\d+)?\s*(?:rupees?)?\s+only\b/i.test(text)) {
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
  for (const sentence of line.split(/(?<=[.!?])\s+|\s+but\s+/i)) {
    if (!answerSaysServiceIsExtra(sentence, field)) continue;
    const match = new RegExp(`(?:${servicePattern(field)})[^.?!]{0,40}?(\\d[\\d,]*)`, "i").exec(sentence);
    if (match) return Number(match[match.length - 1].replace(/,/g, ""));
  }
  return null;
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
  const lineItemTotal =
    tests.length > 0 &&
    priced.length === tests.length &&
    priced.every((item) => pricedByName(item, tests.map((t) => t.test).filter((t) => t !== item.test), businessLines))
      ? priced.reduce((total, item) => total + item.price, 0)
      : null;
  const basePrice = lineItemTotal ?? extracted.basePrice;
  const unit = lineItemTotal === null ? extracted.unit : "total";

  const extras = [...extracted.extras, ...serviceExtras].filter((extra) => !/\bgst\b/i.test(extra.label));
  const { inclusions, inclusionAnswers } = settleInclusions(extracted.inclusions, transcript, extras);

  // An extra the lab priced out loud but the model left out.
  for (const field of ["homeCollection", "reportDelivery", "consumables"] as const) {
    if (inclusions[field] !== false || extras.some((extra) => inclusionForLabel(extra.label) === field)) continue;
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

  const normalized = {
    ...extracted,
    basePrice,
    unit,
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
