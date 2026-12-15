// Scores Kitna against the ground truth of its eight simulated labs.
//
//   npm run dev -- -p 3001          (one terminal; OPENAI_API_KEY set, DEMO_MODE off)
//   npm run eval -- http://localhost:3001 3
//
// Arguments: the server's address and how many calls per lab (default 3).
// Every call uses the demo request, because that is what the ground truth covers.
// Writes eval/RESULTS.md (the summary) and eval/runs.json (every quote).

import { mkdirSync, writeFileSync } from "node:fs";
import { BUSINESSES, DEMO_REQUEST } from "@/lib/businesses";
import type { Quote } from "@/lib/quote-schema";

const base = (process.argv[2] ?? "http://localhost:3001").replace(/\/$/, "");
const perLab = Number(process.argv[3] ?? 3);
const FIELDS = ["gst", "homeCollection", "reportDelivery", "consumables"] as const;

type Truth = {
  trueAllIn: number | null;
  trueAllInWithCourier?: number;
  inclusions: Record<(typeof FIELDS)[number], boolean | null>;
};

type Run = { lab: string; quote: Quote | null; error?: string; seconds: number };

async function callLabs(ids: string[]): Promise<Run[]> {
  const started = Date.now();
  const response = await fetch(`${base}/api/orchestrate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ businessIds: ids, request: DEMO_REQUEST }),
  });
  if (!response.ok || !response.body) throw new Error(`orchestrate returned ${response.status}`);

  const runs = new Map<string, Run>();
  const decoder = new TextDecoder();
  let buffered = "";
  const reader = response.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    const events = buffered.split("\n\n");
    buffered = events.pop() ?? "";
    for (const event of events) {
      const line = event.split("\n").find((part) => part.startsWith("data: "));
      if (!line) continue;
      const status = JSON.parse(line.slice(6));
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      if (status.type === "done") runs.set(status.businessId, { lab: status.businessId, quote: status.quote, seconds });
      if (status.type === "error") runs.set(status.businessId, { lab: status.businessId, quote: null, error: status.message, seconds });
    }
  }
  return ids.map((id) => runs.get(id) ?? { lab: id, quote: null, error: "no result", seconds: 0 });
}

function score(run: Run, truth: Truth) {
  const price = run.quote?.allInPrice ?? null;
  const accepted = [truth.trueAllIn, truth.trueAllInWithCourier].filter((v): v is number => typeof v === "number");
  // A lab with no firm price is scored correct only when the agent also gives no number.
  const priceResult =
    run.quote === null ? "error"
    : truth.trueAllIn === null ? (price === null ? "correct" : "invented")
    : price === null ? "no number"
    : accepted.includes(price) ? "correct"
    : "wrong";

  const fields = { right: 0, wrong: 0, unknown: 0 };
  for (const field of FIELDS) {
    const expected = truth.inclusions[field];
    if (expected === null || !run.quote) continue;
    const got = run.quote.inclusions[field];
    if (got === null) fields.unknown += 1;
    else if (got === expected) fields.right += 1;
    else fields.wrong += 1;
  }
  return { priceResult, price, fields };
}

async function main() {
  const labs = BUSINESSES.map((lab) => lab.id);
  const runs: Run[] = [];

  await fetch(`${base}/api/latency`, { method: "DELETE" });
  for (let round = 0; round < perLab; round += 1) {
    for (let i = 0; i < labs.length; i += 4) {
      const batch = labs.slice(i, i + 4);
      const results = await callLabs(batch);
      runs.push(...results);
      for (const r of results) {
        const shown = r.error ? `error: ${r.error}` : `all-in ${r.quote?.allInPrice ?? "none"}`;
        console.log(`round ${round + 1}  ${r.lab.padEnd(12)} ${shown}`);
      }
    }
  }

  const latency = await (await fetch(`${base}/api/latency`)).json();

  // ---- summary ----
  const rows: string[] = [];
  const totals = { calls: 0, correct: 0, wrong: 0, invented: 0, noNumber: 0, errors: 0, right: 0, fieldWrong: 0, unknown: 0 };
  const scored = runs.map((run) => {
    const lab = BUSINESSES.find((b) => b.id === run.lab)!;
    return { run, lab, ...score(run, lab.priceStructure as unknown as Truth) };
  });

  for (const lab of BUSINESSES) {
    const mine = scored.filter((s) => s.lab.id === lab.id);
    const truth = lab.priceStructure as unknown as Truth;
    const count = (r: string) => mine.filter((s) => s.priceResult === r).length;
    const prices = mine.map((s) => (s.run.error ? "err" : s.price ?? "–")).join(", ");
    const f = mine.reduce((a, s) => ({ right: a.right + s.fields.right, wrong: a.wrong + s.fields.wrong, unknown: a.unknown + s.fields.unknown }), { right: 0, wrong: 0, unknown: 0 });
    rows.push(
      `| ${lab.name} | ${lab.role.replaceAll("_", " ")} | ${truth.trueAllIn === null ? "no firm price" : truth.trueAllInWithCourier ? `${truth.trueAllIn} (${truth.trueAllInWithCourier} with courier)` : truth.trueAllIn} | ${prices} | ${count("correct")}/${mine.length} | ${f.right} / ${f.wrong} / ${f.unknown} |`
    );
    totals.calls += mine.length;
    totals.correct += count("correct");
    totals.wrong += count("wrong");
    totals.invented += count("invented");
    totals.noNumber += count("no number");
    totals.errors += count("error");
    totals.right += f.right;
    totals.fieldWrong += f.wrong;
    totals.unknown += f.unknown;
  }

  const fmt = (ms: number | null) => (ms == null ? "–" : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`);
  const LATENCY_LABEL: Record<string, string> = {
    agent_think: "Agent thinking time (lab goes quiet → next question ready)",
    stt: "Speech-to-text",
    extract: "Quote extraction",
    decide: "Next question",
    lab_reply: "Simulated lab reply (not the agent)",
    agent_tts: "Agent text-to-speech",
  };
  const latencyRows = (latency.stages as { mode: string; stage: string; n: number; p50: number; p95: number }[])
    .filter((s) => s.mode === "simulated")
    .map((s) => `| ${LATENCY_LABEL[s.stage] ?? s.stage} | ${s.n} | ${fmt(s.p50)} | ${fmt(s.p95)} |`);

  const date = new Date().toISOString().slice(0, 10);
  const md = `# Kitna eval

  ${date}. ${totals.calls} simulated calls (${perLab} per lab), request: "${DEMO_REQUEST}"
  Agent, extraction and lab personas on gpt-4o-mini; speech-to-text gpt-4o-mini-transcribe.

  ## All-in price

  - **Correct:** ${totals.correct} of ${totals.calls}
  - **Wrong number shown:** ${totals.wrong}${totals.invented ? `, plus ${totals.invented} number(s) invented for a lab that never gave a firm price` : ""}
  - **No number (agent said it could not confirm):** ${totals.noNumber}
  - **Call errors:** ${totals.errors}

  A wrong number is the failure that matters: the table would rank a lab by a price that is not real.
  "No number" is the safe failure: the row says what is unconfirmed instead of guessing.

  | Lab | Persona | True all-in (₹) | Kitna's all-in per call | Correct | Inclusions right / wrong / unknown |
  |---|---|---|---|---|---|
  ${rows.join("\n")}

  Inclusions: GST, home collection, report, consumables, scored only where the lab's answer is known.
  Overall ${totals.right} right, ${totals.fieldWrong} wrong, ${totals.unknown} left unknown.

  ## Latency in this run

  | Stage | Samples | p50 | p95 |
  |---|---|---|---|
  ${latencyRows.join("\n")}
  `;

  mkdirSync("eval", { recursive: true });
  writeFileSync("eval/RESULTS.md", md.replace(/^ {2}/gm, ""));
  writeFileSync("eval/runs.json", JSON.stringify({ date, perLab, runs: scored.map((s) => ({ lab: s.lab.id, priceResult: s.priceResult, price: s.price, fields: s.fields, seconds: s.run.seconds, error: s.run.error, quote: s.run.quote })), latency }, null, 2));
  console.log(`\n${totals.correct}/${totals.calls} correct, ${totals.wrong} wrong, ${totals.invented} invented, ${totals.noNumber} no number, ${totals.errors} errors`);
  console.log("Wrote eval/RESULTS.md and eval/runs.json");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
