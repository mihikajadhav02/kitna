import type { TranscriptTurn } from "@/lib/clarify";
import type { Quote } from "@/lib/quote-schema";

export type TwilioCallSession = {
  callId: string;
  request: string;
  transcript: TranscriptTurn[];
  quote: Quote | null;
  started: boolean;
  complete: boolean;
  /** When our last TwiML response left (ms since epoch), to time the caller's turn. */
  lastResponseAt?: number;
  /** How many transcript turns the stored quote was extracted from. */
  quoteTurns?: number;
};

const sessions = new Map<string, TwilioCallSession>();

export function createTwilioCallSession(callId: string, request: string) {
  const session: TwilioCallSession = {
    callId,
    request,
    transcript: [],
    quote: null,
    started: false,
    complete: false,
  };
  sessions.set(callId, session);
  return session;
}

export function getTwilioCallSession(callId: string) {
  return sessions.get(callId);
}

export function deleteTwilioCallSession(callId: string) {
  sessions.delete(callId);
}

export function appendTwilioTurn(
  session: TwilioCallSession,
  speaker: TranscriptTurn["speaker"],
  text: string
) {
  session.transcript.push({
    speaker,
    text,
    turnIndex: session.transcript.length,
    hasAudio: false,
  });
}
