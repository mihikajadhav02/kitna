"use client";

import { useEffect, useState } from "react";

type Row = { mode: string; stage: string; n: number; p50: number | null; p95: number | null; max: number | null };

const LABEL: Record<string, string> = {
  caller_turn: "Caller's turn (Twilio speaks our line, caller answers, end of speech + recognition)",
  server_turn: "Our server turn (webhook in → TwiML out)",
  lab_reply: "Simulated lab reply (stands in for a person; not the agent)",
  stt: "Speech-to-text",
  extract: "Quote extraction",
  decide: "Next question",
  agent_think: "Agent thinking time (after the other side stops)",
  agent_tts: "Agent text-to-speech",
};

const ms = (v: number | null) => (v == null ? "–" : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${v} ms`);

export default function LatencyPage() {
  const [data, setData] = useState<{ calls: number; stages: Row[] } | null>(null);

  const [version, setVersion] = useState(0);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/latency", { cache: "no-store" })
        .then((response) => response.json())
        .then((next) => {
          if (alive) setData(next);
        })
        .catch(() => {});
    load();
    const timer = setInterval(load, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [version]);

  async function reset() {
    await fetch("/api/latency", { method: "DELETE" });
    setVersion((v) => v + 1);
  }

  return (
    <main className="min-h-screen bg-[#0b0f14] px-5 py-12 text-zinc-100">
      <div className="mx-auto max-w-4xl">
        <h1 className="text-3xl font-semibold tracking-tight">Where the time goes</h1>
        <p className="mt-3 max-w-2xl text-zinc-400">
          Per-stage latency for the calls made since the server started ({data?.calls ?? 0} calls). Make a few calls,
          then read p50 and p95 here. It updates every 3 seconds.
        </p>
        <table className="mt-8 w-full border-collapse text-left text-sm">
          <thead className="text-zinc-400">
            <tr className="border-b border-zinc-800">
              <th className="py-2 pr-3">Mode</th>
              <th className="py-2 pr-3">Stage</th>
              <th className="py-2 pr-3 text-right">Samples</th>
              <th className="py-2 pr-3 text-right">p50</th>
              <th className="py-2 pr-3 text-right">p95</th>
              <th className="py-2 text-right">Max</th>
            </tr>
          </thead>
          <tbody>
            {(data?.stages ?? []).map((row) => (
              <tr key={`${row.mode}-${row.stage}`} className="border-b border-zinc-900">
                <td className="py-2 pr-3 text-zinc-400">{row.mode}</td>
                <td className="py-2 pr-3">{LABEL[row.stage] ?? row.stage}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{row.n}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{ms(row.p50)}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{ms(row.p95)}</td>
                <td className="py-2 text-right tabular-nums">{ms(row.max)}</td>
              </tr>
            ))}
            {data && data.stages.length === 0 && (
              <tr>
                <td colSpan={6} className="py-6 text-zinc-500">No calls measured yet. Start a call from the home page.</td>
              </tr>
            )}
          </tbody>
        </table>
        <button onClick={reset} className="mt-6 border border-zinc-700 px-4 py-2 text-sm hover:bg-zinc-900">
          Start a fresh run
        </button>
        <p className="mt-6 text-sm text-zinc-500">
          Raw samples: <a className="underline" href="/api/latency?raw=1">/api/latency?raw=1</a>. Samples reset when the server restarts.
        </p>
      </div>
    </main>
  );
}
