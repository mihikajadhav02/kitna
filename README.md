# Kitna: a voice agent that phones labs for comparable price quotes

**1st Place, OpenAI × Glbxtnt Independence Day AI Hackathon (15 August 2026)** · [Live demo](https://kitna-flax.vercel.app)

"Kitna?" ("How much?") is the question everyone in India asks before a blood test, and every lab answers it differently: one quotes per test, one bundles, one hides GST, one says "home collection is extra" only if you ask. Kitna calls the labs for you, asks the follow-up questions a careful person would, and puts every answer into one table you can actually compare.

In the app the product is called **Quotient**. Nothing is booked or paid: the agent only gathers prices.

## What it does

1. You type a request, e.g. *"Price for a CBC and a lipid profile for one adult"*, and pick up to five labs.
2. Kitna calls them in parallel. Each call streams to the page as it happens (Server-Sent Events): transcript lines, audio for every turn, and the quote filling in.
3. After every turn the agent re-extracts a **structured quote** and decides what to ask next: GST, home collection, report delivery, consumables. It probes only what the lab has not already answered, and never asks the same thing twice.
4. The result is one comparison table. Every number links back to the exact line the lab said, with audio replay.

## Two ways to call

| Mode | What happens | Built with |
|---|---|---|
| **Real phone call** | Kitna dials a real number over the phone network. Each turn is a Twilio speech `<Gather>`; the caller's reply comes back as text, the agent extracts the quote and speaks its next question. Capped at 8 turns, with a spoken goodbye and hang-up if a turn fails. | Twilio Programmable Voice (TwiML), OpenAI |
| **Simulated labs** | Eight lab personas, each played by an LLM with its own pricing rules and voice, so the agent can be tested against hard conversations without calling anyone. The agent hears them as audio and transcribes it, like a real call. | OpenAI (`gpt-4o-mini`, `gpt-4o-mini-transcribe`, `gpt-4o-mini-tts`), Sarvam AI (`bulbul:v3`) voices |

The eight personas are the test suite for the conversation. Each one also carries the true price, which is never shown to the agent, so its extraction can be checked:

| Persona | What it tests |
|---|---|
| Straightforward | The happy path: a clear total with inclusions. |
| Bundler | Quotes ₹450, the cheapest number on the table, but the true all-in price is ₹826. Only the agent's follow-up questions surface the difference. |
| Evasive | Won't give a number. The agent must mark the quote incomplete and **never invent a price**. |
| Counter-questioner | Takes control of the call and asks the agent questions back. The agent has to answer, not just ask. |
| Dead end | Closed, or the security guard picks up. The agent must end politely and mark the lab unreachable. |
| Per-test quoter | Quotes per test, so prices must be multiplied and summed. |
| Upseller | Pushes a bigger package. The agent keeps to the requested tests and records the offer as a condition. |
| Conditional pricer | "₹X, but only if…". The agent records a contingent price instead of presenting one rate as firm. |

## The quote: honest by design

Every lab's answer is forced into one schema ([`lib/quote-schema.ts`](lib/quote-schema.ts), Zod-validated):

- **`null` means "we asked and did not get a usable answer"**, never zero and never a guess. Each inclusion (GST, home collection, reports, consumables) is yes / no / unknown.
- **Status:** `quoted`, `partial` (a number, but key inclusions unknown), `no_quote`, or `unreachable`.
- **Price unit:** total, per test, per visit or per item, so per-test prices are summed correctly.
- **Provenance:** every field carries the verbatim transcript line it came from and its turn number, for audio replay.
- **Dodged questions are recorded and shown**, never hidden.

## Guardrails

- A budget of 25 model calls per simulated call (at most five full exchanges), and 8 turns on a real phone call.
- If the model is unavailable or returns something unusable, the next question falls back to a rule that still responds to what the lab said, never to a fixed script.
- If a Sarvam voice fails, the persona falls back to an OpenAI voice.
- `DEMO_MODE=1` replays recorded calls, so the demo works with no API keys and no network.

## Run it

```bash
npm install
npm run dev        # http://localhost:3000
```

Environment variables (put them in `.env.local`, never commit them):

| Variable | Needed for |
|---|---|
| `OPENAI_API_KEY` | The agent, transcription, extraction and persona voices |
| `SARVAM_API_KEY` | Optional: Indian-English voices for some personas |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, `TWILIO_TO_NUMBER` | Real phone calls |
| `PUBLIC_URL` | A public HTTPS address for Twilio's webhooks (e.g. an ngrok tunnel) |
| `DEMO_MODE=1` | Replay the recorded demo calls instead of calling |

## Latency

Every turn is timed per stage. Open `/latency` while calls run to see p50, p95 and max per stage (JSON at `/api/latency`, every sample at `/api/latency?raw=1`). Each sample is also logged as one `[latency]` JSON line.

| Stage | What it covers |
|---|---|
| `agent_think` | From the other side going quiet to our next question being ready: stt + extract + decide |
| `stt`, `extract`, `decide` | Transcription (simulated calls), quote extraction, choosing the next question |
| `server_turn` | Phone: Twilio's webhook arriving to our TwiML going back |
| `caller_turn` | Phone: our reply leaving to the next webhook. Covers Twilio speaking our line, the caller answering, end-of-speech detection and Twilio's recognition |
| `lab_reply`, `agent_tts` | Simulated lab's reply (stands in for a person) and the agent's voice |

To measure: start the server, then `npm run latency -- http://localhost:<port> 3` runs 12 simulated calls (every persona at least once) and prints the table.

15 Dec 2026, 24 simulated calls, about 98 agent turns each run, on a laptop against the OpenAI API:

| | Before | After |
|---|---|---|
| Agent thinking time, p50 | 5.25 s | **1.83 s** |
| Agent thinking time, p95 | 6.49 s | **2.76 s** |

Before, every turn ran speech-to-text → quote extraction (3.4 s) → next question, one after another.
Now the next question is chosen straight after speech-to-text, from the last full extraction plus deterministic rules
on the lab's newest line; extraction runs in the background (after the TwiML response on phone calls) and lands
before the lab's next reply. Details: [eval/RESULTS.md](eval/RESULTS.md).

## Tests

`npm test` runs the unit tests (vitest). They cover everything that does not call a model: the all-in price maths, the rules that settle each inclusion from the lab's own answer, question matching, latency percentiles, and that ground truth never reaches the client. Their lab lines are copied from real simulated calls, including the replies that broke the old rules.

`npm run eval -- http://localhost:<port> 3` calls every simulated lab 3 times with the demo request and scores each final quote against that lab's ground truth. It writes `eval/RESULTS.md`, with the latency of the same run.

- **Correct:** the all-in price matches the lab's real total, or no number when the lab never gave a firm price.
- **Wrong:** a number that is not the real total. This is the failure that matters, because the table would rank by it.
- **No number:** the agent could not confirm everything and said so. This is the safe failure.

| | Before | After |
|---|---|---|
| Correct all-in price | 18 / 24 | 21, 17, 20, 19 / 24 over four runs |
| Wrong number shown | 3 | **0 in all 96 calls** |
| No number | 3 | 3, 7, 4, 5 |

The three wrong numbers each had a cause, now each a unit test built from the lab's own words: an extra said in passing
("home collection is 100 extra") that the model dropped; "CBC and lipid profile are 700" summed as 700 + 700; and a
service filed as a test. Every later miss is a "no number", never a wrong one; MedPoint, which asks about a prescription before it quotes, is the open case. See [eval/RESULTS-before.md](eval/RESULTS-before.md) and [eval/RESULTS.md](eval/RESULTS.md).

## Code map

| Path | What it does |
|---|---|
| `app/api/twilio/start` | Starts a real call through Twilio |
| `app/api/twilio/turn` | One call turn: take the caller's speech, re-extract the quote, ask the next question or hang up |
| `app/api/orchestrate` | Runs up to five calls in parallel and streams events to the page |
| `app/api/agent/call` | The agent's side of a simulated call: speak, listen, transcribe, decide |
| `app/api/business/[id]` | A simulated lab persona: an LLM reply, voiced with Sarvam or OpenAI |
| `app/api/extract` | Transcript → structured quote (JSON output, validated) |
| `lib/clarify.ts` | Which inclusion to probe next, and the fallback when the model is down |
| `lib/quote-schema.ts` | The quote schema everything is compared in |
| `lib/normalize-quote.ts` | The server's rules on top of the model's extraction (unit-tested) |
| `lib/latency.ts` | Per-stage timing and the p50/p95 summary |

## Limitations and next steps

- Calls run through Twilio speech `<Gather>` turns, not a streaming audio pipeline. Next: Twilio Media Streams or LiveKit for lower latency and barge-in.
- No DTMF yet, so an IVR menu ("press 1 for…") ends the call. No retry if a call drops.
- Latency samples live in memory too; hosted runs keep them in the `[latency]` log lines.
- Call state lives in memory, so it resets when the server restarts.

Built by [Mihika Jadhav](https://github.com/mihikajadhav02).
