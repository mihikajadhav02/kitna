import { allSamples, clearSamples, summary } from "@/lib/latency";

export const runtime = "nodejs";

/** p50 / p95 / max per stage for the calls made since the server started. Add ?raw=1 for every sample. */
export async function GET(request: Request) {
  const raw = new URL(request.url).searchParams.get("raw") === "1";
  return Response.json({ ...summary(), ...(raw ? { samples: allSamples() } : {}) });
}

/** Start a fresh measurement run. */
export async function DELETE() {
  clearSamples();
  return Response.json({ cleared: true });
}
