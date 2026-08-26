import twilio from "twilio";
import { nextClarification } from "@/lib/clarify";
import { Quote } from "@/lib/quote-schema";
import {
  appendTwilioTurn,
  getTwilioCallSession,
  type TwilioCallSession,
} from "@/lib/twilio-call-store";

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

async function extractQuote(request: Request, session: TwilioCallSession) {
  const response = await fetch(`${publicUrl(request)}/api/extract`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      transcript: session.transcript,
      providerId: "twilio-phone",
      providerName: "Phone call",
    }),
  });
  if (!response.ok) throw new Error("Quote extraction failed.");
  session.quote = Quote.parse(await response.json());
  return session.quote;
}

async function endCall(request: Request, session: TwilioCallSession) {
  if (!session.quote) await extractQuote(request, session);
  session.complete = true;
  const response = new twilio.twiml.VoiceResponse();
  response.say("Thank you for your time. Goodbye.");
  response.hangup();
  return xml(response);
}

export async function POST(request: Request) {
  try {
    const callId = new URL(request.url).searchParams.get("callId");
    const session = callId ? getTwilioCallSession(callId) : undefined;
    if (!session) {
      return new Response("Unknown call session.", { status: 404 });
    }

    if (!session.started) {
      session.started = true;
      const opening = `Hello, I'm an automated assistant calling on behalf of a customer. They need ${testsOnly(session.request)}.`;
      appendTwilioTurn(session, "agent", opening);
      return gatherResponse(request, session, opening);
    }

    const speechResult = String((await request.formData()).get("SpeechResult") ?? "").trim();
    if (speechResult) appendTwilioTurn(session, "business", speechResult);

    const businessTurns = session.transcript.filter((turn) => turn.speaker === "business").length;
    const quote = await extractQuote(request, session);
    if (businessTurns >= MAX_BUSINESS_TURNS) return endCall(request, session);

    const question = await nextClarification(session.transcript, quote);
    if (!question) return endCall(request, session);

    appendTwilioTurn(session, "agent", question);
    return gatherResponse(request, session, question);
  } catch (error) {
    console.error("Twilio turn failed:", error);
    const response = new twilio.twiml.VoiceResponse();
    response.say("Sorry, we could not continue this call. Goodbye.");
    response.hangup();
    return xml(response);
  }
}
