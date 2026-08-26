import { getTwilioCallSession } from "@/lib/twilio-call-store";

export async function GET(request: Request) {
  const callId = new URL(request.url).searchParams.get("callId");
  const session = callId ? getTwilioCallSession(callId) : undefined;

  if (!session) {
    return Response.json({ message: "Call session not found." }, { status: 404 });
  }

  return Response.json({
    callId: session.callId,
    transcript: session.transcript,
    quote: session.quote,
    complete: session.complete,
  });
}
