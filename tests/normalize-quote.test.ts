import { describe, expect, it } from "vitest";
import { normalizeExtraction, provisionalQuote, type ExtractedFields } from "@/lib/normalize-quote";
import { computeAllIn } from "@/lib/quote-schema";

// Lab lines below are copied from real simulated calls (server log, 15 Dec 2026).
// Agent questions use the same wording the agent generates.

type Line = [speaker: "agent" | "business", text: string];

function transcript(lines: Line[]) {
  return lines.map(([speaker, text], turnIndex) => ({ speaker, text, turnIndex }));
}

function extracted(over: Partial<ExtractedFields> = {}): ExtractedFields {
  return {
    status: "quoted",
    basePrice: null,
    unit: "total",
    inclusions: { homeCollection: null, gst: null, reportDelivery: null, consumables: null },
    extras: [],
    lineItems: [],
    conditions: [],
    turnaroundHours: null,
    availability: null,
    confidence: 1,
    sourceQuotes: [],
    unansweredQuestions: [],
    ...over,
  };
}

function run(lines: Line[], over: Partial<ExtractedFields> = {}) {
  const quote = normalizeExtraction(extracted(over), transcript(lines), "lab", "Lab");
  return { quote, allIn: computeAllIn(quote).allInPrice };
}

describe("bundler: the cheapest number on the table is not the cheapest lab", () => {
  const lines: Line[] = [
    ["agent", "Hello, I'm an automated assistant calling on behalf of a customer. They need a CBC and a lipid profile for one adult."],
    ["business", "The price for a CBC and lipid profile is 450 rupees."],
    ["agent", "Does the 450 include GST?"],
    ["business", "Haji, GST is extra at 18%."],
    ["agent", "Is home collection included in the 450?"],
    ["business", "Hanji, home collection is 150 rupees extra, but that's waived if your total is above 2,000."],
    ["agent", "And is the report included, or is there a courier charge?"],
    ["business", "Hanji, the digital report is free, but the physical report courier is 50 rupees extra."],
  ];

  it("files each extra against the question that unlocked it", () => {
    const { quote } = run(lines, {
      basePrice: 450,
      // the model wrote GST as a ₹18 extra in the real run; the server must not add ₹18
      extras: [
        { label: "GST", amount: 18 },
        { label: "Home collection", amount: 150 },
        { label: "Physical report courier", amount: 50 },
      ],
      inclusions: { homeCollection: null, gst: null, reportDelivery: null, consumables: null },
    });
    expect(quote.inclusions.gst).toBe(false);
    expect(quote.inclusions.homeCollection).toBe(false);
    expect(quote.extras.map((e) => e.label)).toEqual(["Home collection", "Physical report courier"]);
  });

  it("all-in is (450 + 150 + 50) × 1.18 = 767, not 450", () => {
    const { allIn } = run(lines, {
      basePrice: 450,
      extras: [
        { label: "Home collection", amount: 150 },
        { label: "Physical report courier", amount: 50 },
      ],
      inclusions: { homeCollection: false, gst: false, reportDelivery: false, consumables: true },
    });
    expect(allIn).toBe(767);
  });
});

describe("straightforward lab", () => {
  it('"includes everything: registration, handling…" means consumables are included', () => {
    const { quote, allIn } = run(
      [
        ["business", "The price for a CBC and lipid profile together is 750 rupees. That's all inclusive, home collection and GST both."],
        ["agent", "Does the 750 cover the report?"],
        ["business", "Haan ji, it covers the digital report as well."],
        ["agent", "Are registration and handling charges included in the 750?"],
        ["business", "Ji, the 750 rupees includes everything: registration, handling, home collection, GST, and the report."],
      ],
      { basePrice: 750, inclusions: { homeCollection: true, gst: true, reportDelivery: true, consumables: null } }
    );
    expect(quote.inclusions.consumables).toBe(true);
    expect(allIn).toBe(750);
  });
});

describe("evasive lab: a dodge stays unknown", () => {
  const lines: Line[] = [
    ["business", "Hanji, the price depends on the package. You come to the lab and we can discuss it in person."],
    ["agent", "Is GST included?"],
    ["business", "All that we will see when you come to the lab, better to discuss it in person."],
    ["agent", "Is home collection included?"],
    ["business", "Yes, we offer home collection, but better to discuss the details when you visit the lab."],
    ["agent", "Is the report included?"],
    ["business", "Report delivery details can be clarified when you come to the lab."],
  ];

  it("talking about the report is not the report being included", () => {
    const { quote } = run(lines, { status: "unreachable", unit: null });
    expect(quote.inclusions.reportDelivery).toBeNull();
  });

  it("offering home collection is not home collection being included", () => {
    const { quote } = run(lines, { status: "unreachable", unit: null });
    expect(quote.inclusions.homeCollection).toBeNull();
  });

  it("records every dodged question and gives no all-in price", () => {
    const { quote, allIn } = run(lines, { status: "unreachable", unit: null });
    expect(quote.inclusions.gst).toBeNull();
    expect(quote.unansweredQuestions).toEqual(
      expect.arrayContaining(["Is GST included?", "Is the report included?"])
    );
    expect(allIn).toBeNull();
    expect(quote.failureReason).toBe("Provider did not give a firm price.");
  });
});

describe("counter-questioner", () => {
  it('"does not cover the report" never marks the report as included', () => {
    const { quote } = run(
      [
        ["business", "Hanji, is this for an adult or a child?"],
        ["agent", "Is home collection included?"],
        ["business", "Home collection is an additional charge of 120 rupees."],
        ["agent", "Does that cover the report as well?"],
        ["business", "The 120 rupees is only for home collection, it does not cover the report."],
      ],
      { status: "no_quote", extras: [{ label: "Home collection", amount: 120 }] }
    );
    expect(quote.inclusions.homeCollection).toBe(false);
    expect(quote.inclusions.reportDelivery).not.toBe(true);
  });
});

describe("counter-questioner: a clear answer next to a question back", () => {
  it('"GST is included, but I need to confirm adult or child" still answers GST', () => {
    const { quote } = run(
      [
        ["business", "Hanji, is this for an adult or a child?"],
        ["agent", "It's for one adult. Is GST included?"],
        ["business", "GST is included in the price, but I need to confirm if it's for an adult or a child first."],
      ],
      { status: "no_quote" }
    );
    expect(quote.inclusions.gst).toBe(true);
  });
});

describe("rules that already worked", () => {
  it('"450 only" in answer to a direct question confirms the item', () => {
    const { quote } = run(
      [
        ["business", "The price for a CBC and lipid profile is 450 rupees."],
        ["agent", "Are registration and handling charges included?"],
        ["business", "Hanji, it's 450 only."],
      ],
      { basePrice: 450 }
    );
    expect(quote.inclusions.consumables).toBe(true);
  });

  it("sums a per-test quote when every requested test was priced", () => {
    const { quote } = run(
      [
        ["business", "CBC is 350 rupees per test."],
        ["business", "Lipid profile is 600 rupees per test."],
      ],
      { basePrice: 350, unit: "per_test", lineItems: [{ test: "CBC", price: 350 }, { test: "Lipid profile", price: 600 }] }
    );
    expect(quote.basePrice).toBe(950);
    expect(quote.unit).toBe("total");
  });

  it("does not sum when one test's price is missing", () => {
    const { quote } = run([["business", "CBC is 350."]], {
      basePrice: null,
      unit: "per_test",
      lineItems: [{ test: "CBC", price: 350 }, { test: "Lipid profile", price: null }],
    });
    expect(quote.basePrice).toBeNull();
  });

  it('"GST is extra" overrides a model that said GST was included', () => {
    const { quote } = run([["business", "GST is extra at 18%."]], {
      basePrice: 450,
      inclusions: { homeCollection: null, gst: true, reportDelivery: null, consumables: null },
    });
    expect(quote.inclusions.gst).toBe(false);
  });
});

describe("provisional quote: the agent's next question cannot wait for extraction", () => {
  const empty = normalizeExtraction(extracted(), [], "lab", "Lab");

  it("picks up inclusions the lab volunteered in its newest line", () => {
    const quote = provisionalQuote(empty, transcript([
      ["agent", "Hello, I'm an automated assistant calling on behalf of a customer. They need a CBC and a lipid profile for one adult."],
      ["business", "The price for a CBC and lipid profile together is 750 rupees. That's all inclusive, home collection and GST both."],
    ]));
    expect(quote.inclusions.homeCollection).toBe(true);
    expect(quote.inclusions.gst).toBe(true);
    expect(quote.inclusions.reportDelivery).toBeNull();
  });

  it("files the newest answer against the question just asked", () => {
    const quote = provisionalQuote(empty, transcript([
      ["business", "The price for a CBC and lipid profile is 450 rupees."],
      ["agent", "Does the 450 include GST?"],
      ["business", "Haji, GST is extra at 18%."],
    ]));
    expect(quote.inclusions.gst).toBe(false);
  });

  it("keeps what the last full extraction knew", () => {
    const earlier = normalizeExtraction(
      extracted({ basePrice: 450, inclusions: { homeCollection: false, gst: null, reportDelivery: null, consumables: null }, extras: [{ label: "Home collection", amount: 150 }] }),
      [],
      "lab",
      "Lab"
    );
    const quote = provisionalQuote(earlier, transcript([["business", "Hanji, 450 only."]]));
    expect(quote.basePrice).toBe(450);
    expect(quote.inclusions.homeCollection).toBe(false);
  });
});

describe("eval misses, 15 Dec (lab lines copied from eval/runs.json)", () => {
  const apex: Line[] = [
    ["agent", "Hello, I'm an automated assistant calling on behalf of a customer. They need a CBC and a lipid profile for one adult."],
    ["business", "CBC is 350, lipid profile is 600, home collection is 100 extra."],
    ["agent", "You said 350 and 600, does that include GST?"],
    ["business", "Yes, GST is included in those prices."],
    ["agent", "Is the report included in those prices?"],
    ["business", "The report is included in those prices."],
    ["agent", "Are registration and handling included as well?"],
    ["business", "Yes, those prices cover all necessary consumables for the tests."],
  ];

  it("Apex: an extra stated in passing counts even when the model drops it (was 950, truth 1050)", () => {
    const { quote, allIn } = run(apex, {
      basePrice: 950,
      lineItems: [{ test: "CBC", price: 350 }, { test: "lipid profile", price: 600 }],
      inclusions: { homeCollection: true, gst: true, reportDelivery: true, consumables: true },
    });
    expect(quote.inclusions.homeCollection).toBe(false);
    expect(quote.extras).toEqual([{ label: "home collection", amount: 100 }]);
    expect(allIn).toBe(1050);
  });

  it("Apex: a service filed as a test is an extra, not part of the test total", () => {
    const { quote, allIn } = run(apex, {
      basePrice: 1050,
      lineItems: [{ test: "CBC", price: 350 }, { test: "lipid profile", price: 600 }, { test: "home collection", price: 100 }],
      inclusions: { homeCollection: true, gst: true, reportDelivery: true, consumables: true },
    });
    expect(quote.basePrice).toBe(950);
    expect(quote.inclusions.homeCollection).toBe(false);
    expect(allIn).toBe(1050);
  });

  it("Wellness: one '700 for both' is not two 700s (was 1400, truth 700)", () => {
    const { quote, allIn } = run(
      [
        ["business", "The CBC and lipid profile are 700 rupees. But our complete health package at just 1499 covers 60 tests."],
        ["agent", "Does the 700 include GST?"],
        ["business", "Yes, the 700 rupees includes GST."],
        ["agent", "Is home collection part of the 700?"],
        ["business", "Yes, home collection is free with that 700 rupee price."],
        ["agent", "And the report?"],
        ["business", "Yes, the 700 rupees includes report delivery."],
        ["agent", "Are registration and handling included in the 700?"],
        ["business", "Yes, the 700 rupees covers consumables."],
      ],
      {
        basePrice: 700,
        lineItems: [{ test: "CBC", price: 700 }, { test: "Lipid Profile", price: 700 }],
        inclusions: { homeCollection: true, gst: true, reportDelivery: true, consumables: true },
      }
    );
    expect(quote.basePrice).toBe(700);
    expect(allIn).toBe(700);
  });

  it("HealthFirst still finds every extra (767)", () => {
    const { allIn } = run(
      [
        ["business", "The total is 450 rupees."],
        ["agent", "Does the 450 include GST?"],
        ["business", "GST is extra. 18% G."],
        ["agent", "Is home collection in the 450?"],
        ["business", "Home collection is 150 extra, but that's waived for bookings above 2,000 G."],
        ["agent", "Is the report included?"],
        ["business", "Digital report is free, but the physical copy courier is 50 rupees extra, so 450 only for the tests."],
        ["agent", "Are registration and handling inside the 450?"],
        ["business", "Hanji, that's 450 only."],
      ],
      {
        basePrice: 450,
        extras: [{ label: "home collection", amount: 150 }, { label: "physical copy courier", amount: 50 }],
        inclusions: { homeCollection: false, gst: false, reportDelivery: false, consumables: true },
      }
    );
    expect(allIn).toBe(767);
  });

  it("an extra with no stated amount gives no all-in number rather than a low one", () => {
    const { allIn } = run([["business", "750 total. Home collection is extra."]], {
      basePrice: 750,
      inclusions: { homeCollection: null, gst: true, reportDelivery: true, consumables: true },
    });
    expect(allIn).toBeNull();
  });
});

describe("eval run 2 misses, 15 Dec (no wrong numbers, but no number either)", () => {
  it('Apex: "one hundred rupees extra" in words still prices the extra', () => {
    const { allIn } = run(
      [
        ["business", "CBC is 350, lipid profile is 600."],
        ["agent", "Is home collection included in those rates?"],
        ["business", "Home collection is one hundred rupees extra."],
        ["agent", "Does that include GST?"],
        ["business", "Yes, GST is included in those rates."],
        ["agent", "Is the report included?"],
        ["business", "The report is included in those prices."],
        ["agent", "And registration and handling?"],
        ["business", "Yes, those prices cover registration and handling, too."],
      ],
      { basePrice: 950, lineItems: [{ test: "CBC", price: 350 }, { test: "lipid profile", price: 600 }],
        inclusions: { homeCollection: false, gst: true, reportDelivery: true, consumables: true } }
    );
    expect(allIn).toBe(1050);
  });

  it('Apex: a misheard test name ("Lithida profile is 600") still sums two different prices said together', () => {
    const { quote } = run([["business", "CBC is 350. Lithida profile is 600."]], {
      basePrice: null, lineItems: [{ test: "CBC", price: 350 }, { test: "lipid profile", price: 600 }],
    });
    expect(quote.basePrice).toBe(950);
  });

  it("HealthFirst: one price for all the requested tests is a total", () => {
    const { quote } = run([["business", "450 rupees for the CBC and lipid profile."]], { basePrice: 450, unit: null });
    expect(quote.unit).toBe("total");
  });

  it('HealthFirst: "the 450 includes everything" answers registration and handling', () => {
    const { quote } = run(
      [
        ["agent", "Does the 450 rupees you quoted cover registration and handling as well?"],
        ["business", "Hanji, the 450 includes everything for the tests."],
      ],
      { basePrice: 450 }
    );
    expect(quote.inclusions.consumables).toBe(true);
  });

  it("MedPoint: a stated final price that includes the extras is not added to again (would be 1,530)", () => {
    const { quote, allIn } = run(
      [
        ["business", "Hanji, is this for an adult or a child?"],
        ["agent", "It's for one adult. Is GST included?"],
        ["business", "GST is included in the quoted price."],
        ["agent", "Is home collection included?"],
        ["business", "Home collection is not included, it is an additional 120 rupees."],
        ["agent", "I don't have a prescription with me. What is the price without one?"],
        ["business", "Without a prescription there will be an additional 200 rupee consultation charge. The report delivery is included in the price quoted."],
        ["agent", "Are registration and handling included?"],
        ["business", "Yes, registration and handling are included. The final price with the extra consultation charge for the self-request and home collection is 1,210 rupees."],
      ],
      { basePrice: 1210, extras: [{ label: "consultation charge", amount: 200 }, { label: "home collection", amount: 120 }] }
    );
    expect(quote.extras).toEqual([]);
    expect(allIn).toBe(1210);
  });

  it("a total with its extras named but not stated as final is still added up (Apex, 950 + 100)", () => {
    const { allIn } = run(
      [
        ["business", "CBC is 350, lipid profile is 600."],
        ["agent", "Is the report included?"],
        ["business", "The total of 950 covers the tests only; report delivery is included, but home collection is an extra 100."],
      ],
      { basePrice: 950, extras: [{ label: "home collection", amount: 100 }],
        inclusions: { homeCollection: false, gst: true, reportDelivery: true, consumables: true } }
    );
    expect(allIn).toBe(1050);
  });
});

describe("eval run 3 misses, 15 Dec", () => {
  it('Wellness: "the 700 rupees does include the report" is included, not a charge', () => {
    const { quote, allIn } = run(
      [
        ["business", "The CBC plus lipid profile is 700 rupees."],
        ["agent", "Does the 700 cover the report?"],
        ["business", "Yes, G, the 700 rupees does include the report."],
      ],
      { basePrice: 700, inclusions: { homeCollection: true, gst: true, reportDelivery: null, consumables: true } }
    );
    expect(quote.inclusions.reportDelivery).toBe(true);
    expect(allIn).toBe(700);
  });

  const medpoint: Line[] = [
    ["business", "Hanji, is this for an adult or a child? Do you have a prescription?"],
    ["agent", "It's for one adult. I don't have a prescription with me. What is the price without one?"],
    ["business", "CBC and lipid profile together is 890. A self-request adds a 200 rupee consultation charge."],
    ["agent", "Is GST included in that?"],
    ["business", "GST is included in the quoted price."],
    ["agent", "And the report?"],
    ["business", "Yes, the report delivery is included."],
    ["agent", "Are registration and handling included?"],
    ["business", "Yes, registration and handling charges are included. The total will be 1,090 rupees plus 120 for home collection if needed."],
  ];

  it("MedPoint: a total that already contains an earlier extra (1,090 = 890 + 200) is not added to again", () => {
    const { quote, allIn } = run(medpoint, {
      basePrice: 1090,
      extras: [{ label: "Home collection", amount: 120 }, { label: "Consultation charge", amount: 200 }],
      inclusions: { homeCollection: false, gst: true, reportDelivery: true, consumables: true },
    });
    expect(quote.extras.map((e) => e.amount)).toEqual([120]);
    expect(allIn).toBe(1210);
  });

  it("a total that might contain an earlier extra, with nothing to prove it, gives no number", () => {
    const lines: Line[] = [
      ["business", "A self-request adds a 200 rupee consultation charge."],
      ["agent", "Is GST included?"],
      ["business", "GST is included. The total will be 1,090 rupees."],
    ];
    const { allIn } = run(lines, {
      basePrice: 1090,
      extras: [{ label: "consultation charge", amount: 200 }],
      inclusions: { homeCollection: true, gst: true, reportDelivery: true, consumables: true },
    });
    expect(allIn).toBeNull();
  });

  it("an extra stated after the total is still added (HealthFirst: total first, extras on questioning)", () => {
    const { allIn } = run(
      [
        ["business", "The total is 450 rupees."],
        ["agent", "Is home collection in that?"],
        ["business", "Home collection is 150 rupees extra."],
      ],
      { basePrice: 450, extras: [{ label: "home collection", amount: 150 }],
        inclusions: { homeCollection: false, gst: true, reportDelivery: true, consumables: true } }
    );
    expect(allIn).toBe(600);
  });
});

describe("eval run 4 misses, 15 Dec", () => {
  it('Sanjeevani: "no extra charges for consumables" means included', () => {
    const { quote, allIn } = run(
      [
        ["business", "The CBC and lipid profile together will cost Rs. 750. That's all inclusive, home collection and GST both."],
        ["agent", "Does the 750 cover registration and handling?"],
        ["business", "It includes everything you need for the tests, no extra charges for consumables."],
        ["agent", "And the report?"],
        ["business", "The 750 rupees includes the digital report delivery via WhatsApp."],
      ],
      { basePrice: 750, inclusions: { homeCollection: true, gst: true, reportDelivery: true, consumables: false } }
    );
    expect(quote.inclusions.consumables).toBe(true);
    expect(allIn).toBe(750);
  });

  it('HealthFirst: "it\'s just 450, only for the tests" answers registration and handling', () => {
    const { quote } = run(
      [
        ["agent", "Are registration and handling inside the 450?"],
        ["business", "It's just 450, only for the tests."],
      ],
      { basePrice: 450 }
    );
    expect(quote.inclusions.consumables).toBe(true);
  });
});
