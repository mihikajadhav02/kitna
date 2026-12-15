import { describe, expect, it } from "vitest";
import { computeAllIn, emptyQuote, type Quote } from "@/lib/quote-schema";
import { fieldAskedByQuestion } from "@/lib/clarify";
import { percentile, summary, type Sample } from "@/lib/latency";
import { BUSINESSES, PUBLIC_BUSINESSES } from "@/lib/businesses";

function quote(over: Partial<Quote>): Quote {
  return {
    ...emptyQuote("lab", "Lab"),
    failureReason: null,
    status: "quoted",
    unit: "total",
    inclusions: { homeCollection: true, gst: true, reportDelivery: true, consumables: true },
    ...over,
  } as Quote;
}

describe("computeAllIn", () => {
  it("adds extras, then 18% GST when GST is extra", () => {
    const q = quote({ basePrice: 450, extras: [{ label: "home collection", amount: 150 }], inclusions: { homeCollection: false, gst: false, reportDelivery: true, consumables: true } });
    expect(computeAllIn(q).allInPrice).toBe(708);
  });

  it("refuses a number while GST is unconfirmed", () => {
    const q = quote({ basePrice: 450, inclusions: { homeCollection: true, gst: null, reportDelivery: true, consumables: true } });
    expect(computeAllIn(q).allInPrice).toBeNull();
  });

  it("refuses a number while any inclusion is unknown", () => {
    const q = quote({ basePrice: 750, inclusions: { homeCollection: true, gst: true, reportDelivery: null, consumables: true } });
    expect(computeAllIn(q)).toEqual({ allInPrice: null, assumptions: ["Unconfirmed: reportDelivery."] });
  });

  it("refuses a number when an extra was mentioned but never priced", () => {
    const q = quote({ basePrice: 750, extras: [{ label: "courier", amount: null }] });
    expect(computeAllIn(q).allInPrice).toBeNull();
  });

  it("multiplies a per-test price by the number of tests", () => {
    const q = quote({ basePrice: 350, unit: "per_test" });
    expect(computeAllIn(q, { testCount: 2 }).allInPrice).toBe(700);
  });

  it("refuses a number when the unit is unclear", () => {
    expect(computeAllIn(quote({ basePrice: 500, unit: null })).allInPrice).toBeNull();
  });

  it("no base price, no number", () => {
    expect(computeAllIn(quote({ basePrice: null })).allInPrice).toBeNull();
  });
});

describe("fieldAskedByQuestion", () => {
  it.each([
    ["Does the 450 include GST?", "gst"],
    ["Is home collection included in the 450?", "homeCollection"],
    ["Is there a courier charge for the report?", "reportDelivery"],
    ["Are registration and handling charges included?", "consumables"],
    ["Is GST charged on home collection too?", "gst"],
  ])("%s → %s", (question, field) => {
    expect(fieldAskedByQuestion(question)).toBe(field);
  });

  it("a statement is not a question", () => {
    expect(fieldAskedByQuestion("GST is included.")).toBeNull();
  });
});

describe("latency summary", () => {
  it("nearest-rank percentiles", () => {
    const ten = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5];
    expect(percentile(ten, 50)).toBe(5);
    expect(percentile(ten, 95)).toBe(10);
    expect(percentile([42], 95)).toBe(42);
    expect(percentile([], 50)).toBeNull();
  });

  it("groups by mode and stage and counts distinct calls", () => {
    const at = "2026-12-15T00:00:00Z";
    const samples: Sample[] = [
      { callId: "a", mode: "simulated", turnIndex: 1, stage: "extract", ms: 3000, at },
      { callId: "b", mode: "simulated", turnIndex: 1, stage: "extract", ms: 1000, at },
      { callId: "b", mode: "phone", turnIndex: 1, stage: "server_turn", ms: 2000, at },
    ];
    const result = summary(samples);
    expect(result.calls).toBe(2);
    expect(result.stages).toEqual([
      { mode: "phone", stage: "server_turn", n: 1, p50: 2000, p95: 2000, max: 2000 },
      { mode: "simulated", stage: "extract", n: 2, p50: 1000, p95: 3000, max: 3000 },
    ]);
  });
});

describe("ground truth stays private", () => {
  it("the public list carries no prompt and no prices", () => {
    for (const lab of PUBLIC_BUSINESSES) expect(Object.keys(lab).sort()).toEqual(["area", "id", "name"]);
  });

  it("every persona has ground truth for scoring", () => {
    expect(BUSINESSES).toHaveLength(8);
    for (const lab of BUSINESSES) expect(lab.priceStructure).toHaveProperty("trueAllIn");
  });
});

import { answerLabQuestion } from "@/lib/clarify";

describe("answering the lab's own questions", () => {
  const request = "Price for a CBC and a lipid profile for one adult.";

  it("adult or child comes from the request", () => {
    expect(answerLabQuestion("Hanji, is this for an adult or a child?", request)).toBe("It's for one adult.");
    expect(answerLabQuestion("For how many people?", "Thyroid panel for two adults.")).toBe("It's for two adults.");
  });

  it("a prescription we don't have is said honestly, and asks for that price", () => {
    expect(answerLabQuestion("Do you have a doctor's prescription?", request)).toBe(
      "I don't have a prescription with me. What is the price without one?"
    );
  });

  it('"self-request or prescribed by a doctor?" (eval 15 Dec: the agent missed this wording)', () => {
    expect(answerLabQuestion("Is this a self-request or has a doctor prescribed the tests?", request)).toBe(
      "I don't have a prescription with me. What is the price without one?"
    );
  });

  it("both in one line", () => {
    expect(answerLabQuestion("Is it for an adult or a child, and do you have a prescription?", request)).toBe(
      "It's for one adult. I don't have a prescription with me. What is the price without one?"
    );
  });

  it("a statement, or a question we can't answer from the request, gets nothing", () => {
    expect(answerLabQuestion("GST is included.", request)).toBeNull();
    expect(answerLabQuestion("Shall I book a slot for tomorrow?", request)).toBeNull();
    expect(answerLabQuestion("Is this for an adult or a child?", "CBC and lipid profile")).toBeNull();
  });
});

import { numberWordsToDigits } from "@/lib/normalize-quote";

describe("amounts said in words", () => {
  it.each([
    ["Home collection is one hundred rupees extra.", "Home collection is 100 rupees extra."],
    ["That's four fifty only.", "That's 450 only."],
    ["Eight ninety for both.", "890 for both."],
    ["It comes to one thousand two hundred ten rupees.", "It comes to 1210 rupees."],
    ["It's for one adult.", "It's for one adult."],
    ["For two adults, twenty five each.", "For two adults, 25 each."],
  ])("%s", (input, output) => {
    expect(numberWordsToDigits(input)).toBe(output);
  });
});
