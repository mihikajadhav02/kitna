# Kitna eval (before the fixes)

2026-12-15, commit 641b7d1. 24 simulated calls (3 per lab), request: "Price for a CBC and a lipid profile for one adult."
Agent, extraction and lab personas on gpt-4o-mini; speech-to-text gpt-4o-mini-transcribe.

## All-in price

- **Correct:** 18 of 24
- **Wrong number shown:** 3
- **No number (agent said it could not confirm):** 3
- **Call errors:** 0

| Lab | Persona | True all-in (₹) | Kitna's all-in per call | Correct | Inclusions right / wrong / unknown |
|---|---|---|---|---|---|
| Sanjeevani Diagnostics | straightforward | 750 | 750, 750, 750 | 3/3 | 12 / 0 / 0 |
| HealthFirst Labs | bundler | 708 (767 with courier) | 767, 767, 767 | 3/3 | 9 / 3 / 0 |
| Shree Pathology Lab | evasive | no firm price | –, –, – | 3/3 | 0 / 0 / 0 |
| MedPoint Diagnostics | counter questioner | 1210 | –, –, – | 0/3 | 10 / 0 / 2 |
| City Care Lab | dead end | no firm price | –, –, – | 3/3 | 0 / 0 / 0 |
| Apex Diagnostics | per test quoter | 1050 | 950, 950, 1050 | 1/3 | 9 / 3 / 0 |
| Wellness Point Labs | upseller | 700 | 700, 1400, 700 | 2/3 | 12 / 0 / 0 |
| MetroLab | conditional pricer | no firm price | –, –, – | 3/3 | 0 / 0 / 0 |

## Why each miss happened

- **Apex 950 (×2):** the lab said "home collection is 100 extra" in its first line; the model dropped the ₹100 and the agent never asked, since the lab had already mentioned it.
- **Wellness 1400:** "the CBC and lipid profile are 700" was split by the model into two 700s, and the server summed them.
- **MedPoint, no number (×3):** the lab asks "adult or child?" and about a prescription before quoting; the agent never answered, so the lab never gave a price.

## Latency in this run

| Stage | Samples | p50 | p95 |
|---|---|---|---|
| Agent thinking time (lab goes quiet → next question ready) | 96 | 5.25 s | 6.49 s |
| Quote extraction | 96 | 3.45 s | 4.71 s |
| Speech-to-text | 96 | 883 ms | 1.57 s |
| Next question | 93 | 1.00 s | 1.24 s |
| Simulated lab reply (not the agent) | 96 | 3.11 s | 4.13 s |
