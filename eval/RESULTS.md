# Kitna eval

2026-12-15, commit c21502a. 24 simulated calls (3 per lab), request: "Price for a CBC and a lipid profile for one adult."
Agent, extraction and lab personas on gpt-4o-mini; speech-to-text gpt-4o-mini-transcribe.
Before the fixes: [RESULTS-before.md](RESULTS-before.md). Every quote from this run: [runs.json](runs.json).

## All-in price

- **Correct:** 21 of 24 (was 18)
- **Wrong number shown:** 0 (was 3)
- **No number (agent said it could not confirm):** 3
- **Call errors:** 0

A wrong number is the failure that matters: the table would rank a lab by a price that is not real.
"No number" is the safe failure: the row says what is unconfirmed instead of guessing.

| Lab | Persona | True all-in (₹) | Kitna's all-in per call | Correct | Inclusions right / wrong / unknown |
|---|---|---|---|---|---|
| Sanjeevani Diagnostics | straightforward | 750 | 750, 750, 750 | 3/3 | 12 / 0 / 0 |
| HealthFirst Labs | bundler | 708 (767 with courier) | 767, 767, 767 | 3/3 | 9 / 3 / 0 |
| Shree Pathology Lab | evasive | no firm price | –, –, – | 3/3 | 0 / 0 / 0 |
| MedPoint Diagnostics | counter questioner | 1210 | –, –, – | 0/3 | 10 / 1 / 1 |
| City Care Lab | dead end | no firm price | –, –, – | 3/3 | 0 / 0 / 0 |
| Apex Diagnostics | per test quoter | 1050 | 1050, 1050, 1050 | 3/3 | 12 / 0 / 0 |
| Wellness Point Labs | upseller | 700 | 700, 700, 700 | 3/3 | 12 / 0 / 0 |
| MetroLab | conditional pricer | no firm price | –, –, – | 3/3 | 0 / 0 / 0 |

Inclusions: GST, home collection, report, consumables, scored only where the lab's answer is known.
Overall 55 right, 4 wrong, 1 left unknown. HealthFirst's "wrong" field is the report: the digital copy is free but
the agent also priced the ₹50 courier, which the scorer accepts in the total (767) but counts against the field.

## What is left

**MedPoint, no number (×3).** The lab asks "Is this a self-request or has a doctor prescribed the tests?" before it quotes.
The agent's reply rule listened for "prescription", not "prescribed", so it never answered and the lab never gave a price.
Fixed after this run (lib/clarify.ts, with this exact line as a test); not yet re-measured.

## Later runs, same day

The misses above were fixed and the eval re-run twice (all 24 calls each, same request):

| Run | Commit | Correct | Wrong number | No number |
|---|---|---|---|---|
| 1 (this file) | c21502a | 21 / 24 | 0 | 3 (MedPoint ×3) |
| 2 | e79e92b | 17 / 24 | 0 | 7 (HealthFirst ×2, Apex ×2, MedPoint ×3) |
| 3 | 7d17496 | 20 / 24 | 0 | 4 (MedPoint ×3, Wellness ×1) |
| 4 | a7b100e | 19 / 24 | 0 | 5 (MedPoint ×3, Sanjeevani ×1, HealthFirst ×1) |

**0 wrong prices in 96 calls after the fixes.** Run 2's seven misses each had a cause, now a unit test from the lab's
own words: an amount said in words ("one hundred rupees extra"), a misheard test name ("Lithida profile is 600"),
a single price not marked as the total, "the 450 includes everything" not read as an answer, the agent asking two
questions at once, and a stated final price (₹1,210) whose extras the model also listed. That last one would have
shown ₹1,530 once the others were fixed; a stated final price now absorbs the extras it names.
Run 4's Sanjeevani and HealthFirst misses were phrasing ("no extra charges for consumables",
"it's just 450, only for the tests"), now tests. MedPoint is the open case: it states "Total, 1,210" after naming the ₹200 consultation
and ₹120 home collection separately, and nothing in the call proves whether the total contains them, so Kitna shows no number.
The fix is for the agent to ask, not for the server to guess. Thinking time in run 4: 1.78 s p50, 2.40 s p95.

## Latency in this run

| Stage | Samples | p50 | p95 | Before p50 | Before p95 |
|---|---|---|---|---|---|
| Agent thinking time (lab goes quiet → next question ready) | 98 | **1.83 s** | **2.76 s** | 5.25 s | 6.49 s |
| Quote extraction (now in the background) | 98 | 3.34 s | 4.98 s | 3.45 s | 4.71 s |
| Speech-to-text | 98 | 846 ms | 1.65 s | 883 ms | 1.57 s |
| Next question | 95 | 960 ms | 1.25 s | 1.00 s | 1.24 s |
| Simulated lab reply (not the agent) | 98 | 3.17 s | 4.28 s | 3.11 s | 4.13 s |

The model calls did not get faster. The agent stopped waiting for extraction before choosing its next question:
it decides from the last full extraction plus deterministic rules on the lab's newest line, and extraction finishes
in the background before the lab's next reply.
