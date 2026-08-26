import twilio from "twilio";
import { z } from "zod";
import {
  createTwilioCallSession,
  deleteTwilioCallSession,
} from "@/lib/twilio-call-store";

export const runtime = "nodejs";

const RequestSchema = z.object({
  request: z.string().min(1).optional(),
});

const DEFAULT_REQUEST = "Price for a CBC and a lipid profile for one adult.";

function requiredEnv(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured.`);
  return value;
}

export async function POST(request: Request) {
  let callId: string | undefined;

  try {
    let payload: unknown = {};
    try {
      payload = await request.json();
    } catch {
      // The endpoint also supports an empty POST and uses the demo request.
    }
    const body = RequestSchema.parse(payload);
    const accountSid = requiredEnv("TWILIO_ACCOUNT_SID");
    const authToken = requiredEnv("TWILIO_AUTH_TOKEN");
    const from = requiredEnv("TWILIO_FROM_NUMBER");
    const to = requiredEnv("TWILIO_TO_NUMBER");
    const publicUrl = requiredEnv("PUBLIC_URL").replace(/\/$/, "");

    callId = crypto.randomUUID();
    createTwilioCallSession(callId, body.request ?? DEFAULT_REQUEST);

    const client = twilio(accountSid, authToken);
    const call = await client.calls.create({
      from,
      to,
      url: `${publicUrl}/api/twilio/turn?callId=${encodeURIComponent(callId)}`,
    });

    return Response.json({ callId, twilioCallSid: call.sid });
  } catch (error) {
    if (callId) deleteTwilioCallSession(callId);
    console.error("Twilio call start failed (full error object):", error);
    return Response.json(
      { message: error instanceof Error ? error.message : "Unable to start phone call." },
      { status: 500 }
    );
  }
}
