import { beforeEach, describe, expect, it, vi } from "vitest";

// after() needs a live Next request; here we collect the callbacks and run them by hand.
const afterQueue: (() => Promise<void> | void)[] = [];
vi.mock("next/server", () => ({ after: (fn: () => Promise<void> | void) => afterQueue.push(fn) }));

import { POST } from "@/app/api/twilio/turn/route";
import { createTwilioCallSession, getTwilioCallSession } from "@/lib/twilio-call-store";
import { emptyQuote } from "@/lib/quote-schema";
import { allSamples, clearSamples } from "@/lib/latency";

const extractCalls: { turns: number }[] = [];

function turn(callId: string, speech?: string) {
  const body = new URLSearchParams(speech ? { SpeechResult: speech } : {});
  return POST(
    new Request(`http://localhost/api/twilio/turn?callId=${callId}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    })
  );
}

async function runAfter() {
  while (afterQueue.length) await afterQueue.shift()!();
}

beforeEach(() => {
  afterQueue.length = 0;
  extractCalls.length = 0;
  clearSamples();
  delete process.env.OPENAI_API_KEY; // the question falls back to deterministic wording, no network
  process.env.PUBLIC_URL = "http://localhost";
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { transcript } = JSON.parse(String(init.body));
    extractCalls.push({ turns: transcript.length });
    return Response.json({ ...emptyQuote("twilio-phone", "Phone call"), status: "quoted", basePrice: 450, unit: "total" });
  });
});

describe("phone turn", () => {
  it("answers Twilio with the next question before extraction runs", async () => {
    createTwilioCallSession("c1", "Price for a CBC and a lipid profile for one adult.");
    const opening = await (await turn("c1")).text();
    expect(opening).toContain("They need a CBC and a lipid profile");

    const reply = await (await turn("c1", "The price for a CBC and lipid profile is 450 rupees.")).text();
    expect(reply).toContain("<Gather");
    expect(reply).toMatch(/\?/);
    expect(extractCalls).toHaveLength(0); // nothing blocked the response

    await runAfter();
    expect(extractCalls).toEqual([{ turns: 2 }]); // the lab's line, not our new question
    expect(getTwilioCallSession("c1")!.quote?.basePrice).toBe(450);
  });

  it("never asks about something the caller settled in the line it just said", async () => {
    // No extraction has run yet: only the rules on the newest line know GST is extra.
    for (let i = 0; i < 5; i += 1) {
      createTwilioCallSession(`c2-${i}`, "CBC and lipid profile");
      await turn(`c2-${i}`);
      const reply = await (await turn(`c2-${i}`, "450 rupees. GST is extra at 18%, home collection is included.")).text();
      expect(reply).not.toMatch(/GST|home collection/i);
    }
  });

  it("answers the lab's question before asking its own", async () => {
    createTwilioCallSession("c5", "Price for a CBC and a lipid profile for one adult.");
    await turn("c5");
    const reply = await (await turn("c5", "Hanji, is this for an adult or a child? Do you have a prescription?")).text();
    expect(reply).toContain("It's for one adult. I don't have a prescription with me. What is the price without one?");
  });

  it("marks the call complete only after the final extraction", async () => {
    createTwilioCallSession("c3", "CBC");
    await turn("c3");
    const session = getTwilioCallSession("c3")!;
    // eight answers end the call
    for (let i = 0; i < 8; i += 1) await turn("c3", "Hanji, 450 only.");
    const last = await (await turn("c3", "Hanji.")).text();
    expect(last).toContain("<Hangup");
    expect(session.complete).toBe(false);
    await runAfter();
    expect(session.complete).toBe(true);
    expect(session.quote).not.toBeNull();
  });

  it("times the agent's thinking on every turn", async () => {
    createTwilioCallSession("c4", "CBC");
    await turn("c4");
    await turn("c4", "450 rupees.");
    const stages = allSamples().map((s) => s.stage);
    expect(stages).toEqual(expect.arrayContaining(["decide", "agent_think", "server_turn"]));
  });
});

describe("one question at a time", () => {
  it("asking for the price without a prescription is the whole turn", async () => {
    createTwilioCallSession("c6", "Price for a CBC and a lipid profile for one adult.");
    await turn("c6");
    const reply = await (await turn("c6", "Is this a self-request or prescribed by a doctor?")).text();
    expect(reply).toContain("What is the price without one?");
    const said = /<Say>([^<]*)<\/Say>/.exec(reply)![1];
    expect((said.match(/\?/g) ?? []).length).toBe(1);
  });
});

describe("never hang up without the price", () => {
  it("asks for the total once before ending a call that never heard one", async () => {
    createTwilioCallSession("c7", "Price for a CBC and a lipid profile for one adult.");
    await turn("c7");
    const said: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const reply = await (await turn("c7", "Yes, that is included in the price.")).text();
      said.push(reply);
      if (reply.includes("<Hangup")) break;
    }
    const asked = said.filter((reply) => reply.includes("What would the total be?"));
    expect(asked).toHaveLength(1);
    expect(said.at(-1)).toContain("<Hangup");
  });
});
