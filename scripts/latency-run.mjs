// Runs a batch of simulated calls against a running Kitna server and prints p50/p95 per stage.
//
//   npm run dev            (in one terminal; DEMO_MODE must be off, OPENAI_API_KEY set)
//   node scripts/latency-run.mjs http://localhost:3001 3
//
// Arguments: the server's address (default http://localhost:3001) and the number of rounds
// (default 3). Each round calls four of the eight simulated labs in parallel, the way the app
// does, so 3 rounds = 12 calls covering every persona at least once.

const base = (process.argv[2] ?? "http://localhost:3001").replace(/\/$/, "");
const rounds = Number(process.argv[3] ?? 3);

const LABS = ["sanjeevani", "healthfirst", "shree", "medpoint", "citycare", "apex", "wellness", "metrolab"];
const REQUESTS = [
  "Price for a CBC and a lipid profile for one adult.",
  "TSH only, one adult.",
  "Thyroid panel for two adults.",
  "Vitamin D and B12 for one adult.",
];

async function runRound(round) {
  const start = (round * 4) % LABS.length;
  const businessIds = [0, 1, 2, 3].map((i) => LABS[(start + i) % LABS.length]);
  const request = REQUESTS[round % REQUESTS.length];
  const response = await fetch(`${base}/api/orchestrate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ businessIds, request }),
  });
  if (!response.ok || !response.body) throw new Error(`orchestrate returned ${response.status}`);

  let done = 0;
  let failed = 0;
  let buffered = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffered += decoder.decode(chunk, { stream: true });
    const events = buffered.split("\n\n");
    buffered = events.pop() ?? "";
    for (const event of events) {
      const line = event.split("\n").find((part) => part.startsWith("data: "));
      if (!line) continue;
      const status = JSON.parse(line.slice(6));
      if (status.type === "done") done += 1;
      if (status.type === "error") {
        failed += 1;
        console.log(`  ${status.businessId}: ${status.message}`);
      }
    }
  }
  console.log(`Round ${round + 1}/${rounds}: "${request}" → ${done} quotes, ${failed} failed`);
}

const fmt = (ms) => (ms == null ? "-" : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`);

await fetch(`${base}/api/latency`, { method: "DELETE" });
for (let round = 0; round < rounds; round += 1) await runRound(round);

const { calls, stages } = await (await fetch(`${base}/api/latency`)).json();
console.log(`\n${calls} calls measured\n`);
console.log(["mode", "stage", "n", "p50", "p95", "max"].join("\t"));
for (const s of stages) console.log([s.mode, s.stage, s.n, fmt(s.p50), fmt(s.p95), fmt(s.max)].join("\t"));
if (stages.some((s) => s.stage === "agent_think")) {
  console.log("\nagent_think = from the lab going quiet to our next question being ready.");
}
