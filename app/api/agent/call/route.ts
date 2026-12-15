import { z } from "zod";
import { nextClarification, type TranscriptTurn } from "@/lib/clarify";
import { emptyQuote, Quote, type Quote as QuoteType } from "@/lib/quote-schema";
import { storeTurnAudio } from "@/lib/call-store";
import { record, timed } from "@/lib/latency";
import { provisionalQuote } from "@/lib/normalize-quote";
import { answerLabQuestion } from "@/lib/clarify";

const RequestSchema = z.object({
  businessId: z.string().min(1),
  providerName: z.string().min(1).optional(),
  request: z.string().min(1),
  stream: z.boolean().optional(),
  callId: z.string().min(1).optional(),
  liveAudioBusinessId: z.string().min(1).optional(),
});

const BusinessResponseSchema = z.object({ audioBase64: z.string().min(1) });
const TranscriptionSchema = z.object({ text: z.string().min(1) });

type CallInput = z.infer<typeof RequestSchema>;
type CallResult = { quote: QuoteType; transcript: TranscriptTurn[] };
type TurnListener = (turn: TranscriptTurn) => void;

function testsOnly(request: string) {
  const testMatchers: [RegExp, string][] = [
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
  const tests = testMatchers
    .filter(([matcher]) => matcher.test(request))
    .map(([, label]) => label);
  return tests.length > 0 ? tests.join(" and ") : "the requested diagnostic tests";
}

function cannotHelp(text: string) {
  return /call back|closed|only security|don'?t know.*price|cannot.*quote/i.test(text);
}

function addTurn(
  transcript: TranscriptTurn[],
  speaker: TranscriptTurn["speaker"],
  text: string,
  hasAudio: boolean,
  onTurn?: TurnListener
) {
  const turn = { speaker, text, hasAudio, turnIndex: transcript.length };
  transcript.push(turn);
  onTurn?.(turn);
}

async function postJson(url: string, body: unknown) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Request failed: ${response.status}`);
  return response.json();
}

async function transcribe(audioBase64: string) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is not configured.");

  const audio = new Blob([Buffer.from(audioBase64, "base64")], {
    type: "audio/mpeg",
  });
  const formData = new FormData();
  formData.append("model", "gpt-4o-mini-transcribe");
  formData.append("file", audio, "business-reply.mp3");

  const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: formData,
  });
  if (!response.ok) throw new Error("Transcription failed.");
  return TranscriptionSchema.parse(await response.json()).text;
}

async function synthesizeAgentLine(text: string) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is not configured.");

  const response = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini-tts",
      voice: "ash",
      input: text,
      response_format: "mp3",
    }),
  });
  if (!response.ok) throw new Error("Agent speech generation failed.");
  return Buffer.from(await response.arrayBuffer());
}

async function runCall(
  {
    businessId,
    providerName = businessId,
    request: customerRequest,
    callId = crypto.randomUUID(),
    liveAudioBusinessId,
  }: CallInput,
  onTurn?: TurnListener,
  origin?: string
): Promise<CallResult> {
  if (!origin) throw new Error("Call origin is unavailable.");
  // One orchestrated run shares a callId across labs; latency counts each lab call separately.
  const sampleId = `${callId}:${businessId}`;
  const transcript: TranscriptTurn[] = [];
  let nextMessage = `Hello, I'm an automated assistant calling on behalf of a customer. They need ${testsOnly(customerRequest)}.`;
  const quote = emptyQuote(
    businessId,
    providerName,
    "Call ended before a quote was extracted."
  );
  let modelCalls = 0;
  // Extractions finish out of order in principle; keep the one that saw the most transcript.
  const latest = { quote, turns: 0 };
  let pending: Promise<void> | null = null;
  const startExtraction = (seen: TranscriptTurn[]) => {
    const turnIndex = seen.length - 1;
    const run = timed(sampleId, "simulated", turnIndex, "extract", () =>
      postJson(`${origin}/api/extract`, { transcript: seen, providerId: businessId, providerName })
    ).then((result) => {
      if (seen.length >= latest.turns) {
        latest.quote = Quote.parse(result);
        latest.turns = seen.length;
      }
    });
    // A failed extraction leaves the previous quote in place; the call goes on.
    pending = Promise.all([pending, run.catch(() => undefined)]).then(() => undefined);
  };

  // At most five complete exchanges fit the 25-call model budget. Five is
  // sufficient for the opening plus the four required inclusion questions.
  while (transcript.filter((turn) => turn.speaker === "business").length < 6) {
    if (modelCalls + 5 > 25) break;

    const agentTurnIndex = transcript.length;
    const agentAudio =
      businessId === liveAudioBusinessId
        ? await timed(sampleId, "simulated", agentTurnIndex, "agent_tts", () => synthesizeAgentLine(nextMessage))
        : undefined;
    if (agentAudio) {
      storeTurnAudio(callId, businessId, agentTurnIndex, agentAudio);
    }
    addTurn(transcript, "agent", nextMessage, Boolean(agentAudio), onTurn);
    const business = BusinessResponseSchema.parse(
      await timed(sampleId, "simulated", agentTurnIndex, "lab_reply", () => postJson(
        `${origin}/api/business/${encodeURIComponent(businessId)}`,
        {
          history: transcript.map((turn) => ({
            role: turn.speaker === "agent" ? "user" : "assistant",
            content: turn.text,
          })),
        }
      ))
    );
    modelCalls += 2;

    // Deliberately ignore business.text: agent knowledge comes only from
    // synthesized audio that is transcribed below.
    const businessAudio = Buffer.from(business.audioBase64, "base64");
    // The agent's turn starts here: the lab has finished speaking.
    const businessTurnIndex = transcript.length;
    const thinkStart = performance.now();
    const businessText = await timed(sampleId, "simulated", businessTurnIndex, "stt", () => transcribe(business.audioBase64));
    modelCalls += 1;
    storeTurnAudio(callId, businessId, businessTurnIndex, businessAudio);
    addTurn(transcript, "business", businessText, true, onTurn);

    // Full extraction takes seconds, and the next question does not need to wait for it:
    // it runs in the background and lands well before the lab finishes its next reply.
    startExtraction([...transcript]);
    modelCalls += 1;

    if (cannotHelp(businessText)) {
      record(sampleId, "simulated", businessTurnIndex, "agent_think", performance.now() - thinkStart);
      break;
    }

    // The newest full extraction, brought up to date with what the lab just said.
    const question = await timed(sampleId, "simulated", businessTurnIndex, "decide", () =>
      nextClarification(transcript, provisionalQuote(latest.quote, transcript))
    );
    record(sampleId, "simulated", businessTurnIndex, "agent_think", performance.now() - thinkStart);
    modelCalls += 1;

    // A lab that asks "adult or child?" will not quote until it hears back.
    const reply = answerLabQuestion(businessText, customerRequest);
    // A reply that already asks for the price is the whole turn: two questions at once get one answer.
    const followUp = reply && /price/i.test(reply) ? null : question ?? (reply && latest.quote.basePrice === null && !/price/i.test(reply) ? "What would the total be?" : null);
    if (!reply && !followUp) break;
    nextMessage = [reply, followUp].filter(Boolean).join(" ");
  }

  // The table shows the extraction of the whole call, so wait for the last one.
  if (pending) await pending;
  return { quote: latest.quote, transcript };
}

function sse(data: unknown) {
  return `data: ${JSON.stringify(data)}\n\n`;
}

export async function POST(request: Request) {
  try {
    const input = RequestSchema.parse(await request.json());

    if (!input.stream) {
      return Response.json(await runCall(input, undefined, new URL(request.url).origin));
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        try {
          const result = await runCall(
            input,
            (turn) => controller.enqueue(encoder.encode(sse({ type: "turn", turn }))),
            new URL(request.url).origin
          );
          controller.enqueue(encoder.encode(sse({ type: "done", ...result })));
        } catch (error) {
          controller.enqueue(
            encoder.encode(
              sse({
                type: "error",
                message: error instanceof Error ? error.message : "Call failed.",
              })
            )
          );
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    console.error("Agent call failed:", error);
    return Response.json({ message: "Unable to complete the call." }, { status: 500 });
  }
}
