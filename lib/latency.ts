/**
 * Per-stage latency for every call turn.
 *
 * Where the time goes in one agent turn, after the other side stops talking:
 *
 *   simulated call:  stt → extract → decide           (+ agent_tts when audio is on)
 *   phone call:      [Twilio: endpointing + ASR] → extract → decide → [Twilio: <Say>]
 *
 * "agent_think" is the part this code controls on every turn: stt + extract + decide
 * (no stt on the phone, where Twilio returns text). "caller_turn" on the phone is the
 * gap between our last TwiML response and Twilio's next webhook: Twilio speaking our
 * line, the caller answering, end-of-speech detection and Twilio's recognition. It is
 * measured, but it is not ours to optimise turn by turn.
 *
 * Samples live in memory (they reset when the server restarts) and are also printed
 * as one JSON line each, prefixed "[latency]", so hosted logs keep them.
 */

export type CallMode = "simulated" | "phone";

export type Stage =
  | "agent_tts" // our question → audio (simulated, live-audio lab only)
  | "lab_reply" // the simulated lab's LLM + voice (stands in for a human; not the agent)
  | "stt" // lab audio → text (simulated)
  | "extract" // transcript → structured quote
  | "decide" // quote → next question, or end the call
  | "agent_think" // stt + extract + decide for one turn
  | "server_turn" // phone: webhook in → TwiML out
  | "caller_turn"; // phone: our TwiML out → next webhook in

export type Sample = {
  callId: string;
  mode: CallMode;
  turnIndex: number;
  stage: Stage;
  ms: number;
  at: string;
};

const MAX_SAMPLES = 5000;

const store = globalThis as unknown as { __kitnaLatency?: Sample[] };
function samples() {
  store.__kitnaLatency ??= [];
  return store.__kitnaLatency;
}

export function record(callId: string, mode: CallMode, turnIndex: number, stage: Stage, ms: number) {
  const sample: Sample = { callId, mode, turnIndex, stage, ms: Math.round(ms), at: new Date().toISOString() };
  const all = samples();
  all.push(sample);
  if (all.length > MAX_SAMPLES) all.splice(0, all.length - MAX_SAMPLES);
  if (!process.env.VITEST) console.info("[latency]", JSON.stringify(sample));
  return sample.ms;
}

/** Time one async step and record it. Failed steps are recorded too: slow failures are still slow. */
export async function timed<T>(
  callId: string,
  mode: CallMode,
  turnIndex: number,
  stage: Stage,
  step: () => Promise<T>
): Promise<T> {
  const start = performance.now();
  try {
    return await step();
  } finally {
    record(callId, mode, turnIndex, stage, performance.now() - start);
  }
}

/** Nearest-rank percentile of a list of milliseconds. */
export function percentile(values: number[], p: number) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export type StageSummary = {
  mode: CallMode;
  stage: Stage;
  n: number;
  p50: number | null;
  p95: number | null;
  max: number | null;
};

const ORDER: Stage[] = ["caller_turn", "server_turn", "lab_reply", "stt", "extract", "decide", "agent_think", "agent_tts"];

export function summary(list: Sample[] = samples()): { calls: number; stages: StageSummary[] } {
  const groups = new Map<string, number[]>();
  for (const s of list) {
    const key = `${s.mode}|${s.stage}`;
    const values = groups.get(key) ?? [];
    values.push(s.ms);
    groups.set(key, values);
  }
  const stages: StageSummary[] = [...groups.entries()].map(([key, values]) => {
    const [mode, stage] = key.split("|") as [CallMode, Stage];
    return { mode, stage, n: values.length, p50: percentile(values, 50), p95: percentile(values, 95), max: Math.max(...values) };
  });
  stages.sort((a, b) => a.mode.localeCompare(b.mode) || ORDER.indexOf(a.stage) - ORDER.indexOf(b.stage));
  return { calls: new Set(list.map((s) => s.callId)).size, stages };
}

export function clearSamples() {
  samples().length = 0;
}

export function allSamples() {
  return [...samples()];
}
