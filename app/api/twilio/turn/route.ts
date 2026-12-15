import { after } from "next/server";
import twilio from "twilio";
import { answerLabQuestion, nextClarification } from "@/lib/clarify";
import { emptyQuote, Quote } from "@/lib/quote-schema";
import { provisionalQuote } from "@/lib/normalize-quote";
import {
  appendTwilioTurn,
  getTwilioCallSession,
  type TwilioCallSession,
} from "@/lib/twilio-call-store";
import { record, timed } from "@/lib/latency";

export const runtime = "nodejs";

const MAX_BUSINESS_TURNS = 8;

function publicUrl(request: Request) {
  return (process.env.PUBLIC_URL ?? new URL(request.url).origin).replace(/\/$/, "");
}

function testsOnly(request: string) {
  const tests: [RegExp, string][] = [
    [/\bcbc\b/i, "a CBC"],
    [/lipid/i, "a lipid profile"],
    [/\btsh\b/i, "TSH"],
    [/\bt3\b/i, "T3"],
    [/\bt4\b/i, "T4"],
    [/vitamin\s*d\b/i, "vitamin D"],
    [/vitamin\s*b12\b|\bb12\b/i, "vitamin B12"],
    [/hba1c/i, "HbA1c"],
    [/liver function|\blft\b/i, "liver function"],
    [/kidney function|\bkft\b/i, "kidney function"],
  ];
  const matched = tests.filter(([pattern]) => pattern.test(request)).map(([, name]) => name);
  return matched.length > 0 ? matched.join(" and ") : "the requested diagnostic tests";
}

function xml(response: InstanceType<typeof twilio.twiml.VoiceResponse>) {
  return new Response(response.toString(), {
    headers: { "Content-Type": "text/xml; charset=utf-8" },
  });
}

function gatherResponse(request: Request, session: TwilioCallSession, line: string) {
  const response = new twilio.twiml.VoiceResponse();
  const gather = response.gather({
    input: ["speech"],
    speechTimeout: "auto",
    action: `${publicUrl(request)}/api/twilio/turn?callId=${encodeURIComponent(session.callId)}`,
    method: "POST",
    actionOnEmptyResult: true,
  });
  gather.say(line);
  return xml(response);
}

/**
 * Full quote extraction for the transcript as it stands now. Runs after the TwiML response
 * has gone back to Twilio, so the caller never waits on it; the newest result wins.
 */
async function extractQuote(origin: string, session: TwilioCallSession, seen: TwilioCallSession["transcript"]) {
  const response = await timed(session.callId, "phone", Math.max(0, seen.length - 1), "extract", () =>
    fetch(`${origin}/api/extract`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transcript: seen, providerId: "twilio-phone", providerName: "Phone call" }),
    })
  );
  if (!response.ok) throw new Error("Quote extraction failed.");
  const quote = Quote.parse(await response.json());
  if (seen.length >= (session.quoteTurns ?? 0)) {
    session.quote = quote;
    session.quoteTurns = seen.length;
  }
}

function extractAfterResponse(request: Request, session: TwilioCallSession, onDone?: () => void) {
  const origin = publicUrl(request);
  const seen = [...session.transcript];
  after(async () => {
    try {
      await extractQuote(origin, session, seen);
    } catch (error) {
      console.error("Twilio extraction failed:", error);
    } finally {
      onDone?.();
    }
  });
}

function endCall(request: Request, session: TwilioCallSession) {
  // The call is complete once the final extraction lands, so the page never shows a stale quote.
  extractAfterResponse(request, session, () => {
    session.complete = true;
  });
  const response = new twilio.twiml.VoiceResponse();
  response.say("Thank you for your time. Goodbye.");
  response.hangup();
  return xml(response);
}

/** Stamp the end of a server turn: how long we took, and when our reply left. */
function sent(session: TwilioCallSession, turnStart: number, response: Response) {
  const turnIndex = Math.max(0, session.transcript.length - 1);
  record(session.callId, "phone", turnIndex, "server_turn", performance.now() - turnStart);
  session.lastResponseAt = Date.now();
  return response;
}

export async function POST(request: Request) {
  const turnStart = performance.now();
  try {
    const callId = new URL(request.url).searchParams.get("callId");
    const session = callId ? getTwilioCallSession(callId) : undefined;
    if (!session) {
      return new Response("Unknown call session.", { status: 404 });
    }
    // Twilio spoke our last line, the caller answered, Twilio detected the end of speech and recognised it.
    if (session.lastResponseAt) {
      record(session.callId, "phone", session.transcript.length, "caller_turn", Date.now() - session.lastResponseAt);
    }

    if (!session.started) {
      session.started = true;
      const opening = `Hello, I'm an automated assistant calling on behalf of a customer. They need ${testsOnly(session.request)}.`;
      appendTwilioTurn(session, "agent", opening);
      return sent(session, turnStart, gatherResponse(request, session, opening));
    }

    const speechResult = String((await request.formData()).get("SpeechResult") ?? "").trim();
    if (speechResult) appendTwilioTurn(session, "business", speechResult);

    const businessTurns = session.transcript.filter((turn) => turn.speaker === "business").length;
    const turnIndex = Math.max(0, session.transcript.length - 1);
    if (businessTurns >= MAX_BUSINESS_TURNS) return sent(session, turnStart, endCall(request, session));

    // Decide from the newest full extraction plus the rules applied to what the caller just said.
    // The full extraction for this turn runs after we answer Twilio.
    const latest = provisionalQuote(session.quote ?? emptyQuote("twilio-phone", "Phone call"), session.transcript);
    const question = await timed(session.callId, "phone", turnIndex, "decide", () => nextClarification(session.transcript, latest));
    record(session.callId, "phone", turnIndex, "agent_think", performance.now() - turnStart);

    // A lab that asks "adult or child?" will not quote until it hears back.
    const reply = speechResult ? answerLabQuestion(speechResult, session.request) : null;
    // A reply that already asks for the price is the whole turn: two questions at once get one answer.
    const followUp = reply && /price/i.test(reply) ? null : question ?? (reply && latest.basePrice === null && !/price/i.test(reply) ? "What would the total be?" : null);
    if (!reply && !followUp) return sent(session, turnStart, endCall(request, session));
    const line = [reply, followUp].filter(Boolean).join(" ");

    extractAfterResponse(request, session);
    appendTwilioTurn(session, "agent", line);
    return sent(session, turnStart, gatherResponse(request, session, line));
  } catch (error) {
    console.error("Twilio turn failed:", error);
    const response = new twilio.twiml.VoiceResponse();
    response.say("Sorry, we could not continue this call. Goodbye.");
    response.hangup();
    return xml(response);
  }
}
