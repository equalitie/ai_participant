# AI Participant — pilot

Voice participant for a live panel (see `ai-participant-spec.md`). Pilot scope: one pipeline
**speech-to-text → Claude or GPT → text-to-speech**, speaking only on the moderator's command.

## Run

```bash
npm install
cp .env.example .env   # fill in keys
npm start              # http://localhost:3000, desktop Chrome
```

## How it works

- The browser captures the selected input (mixer → USB interface), cuts it into phrases on pauses
  and sends each phrase to `/api/transcribe` (OpenAI `/v1/audio/transcriptions`). Silence-only
  phrases are not sent.
- **Question / Comment / Answer**: finishes the current phrase, waits for pending transcripts,
  sends a frozen transcript snapshot to `/api/respond` (streamed text), then `/api/tts` (mp3) and plays it.
- **Stop / Esc** aborts generation, synthesis and playback; the cancelled reply is excluded from
  the AI's history. A 45 s watchdog also stops speech.
- *Show text and wait for "Speak"*: the operator approves each reply before it is spoken.
- *Mute input while AI speaks*: fallback when the venue has no mix-minus (the journal marks the gap).
- The journal lives in browser memory only; export with **Export Markdown**. Nothing is stored on the server.

## Code

| File | Purpose |
| --- | --- |
| `server/index.ts` | Express routes, Basic auth, rate limits, request-id dedup |
| `server/config.ts` | Env config and model/voice allowlists |
| `server/prompt.ts` | System prompt (spec §6) and bounded transcript context |
| `server/llm.ts` | Streaming Claude (Messages API) and GPT (Responses API) |
| `server/audio.ts` | STT / TTS adapters (OpenAI); replace here for another vendor |
| `public/` | Dashboard (plain HTML/JS, no build step) |

## Known limits

- OpenAI marks `gpt-4o-mini-tts` deprecated, shutting down **2027-01-06**; change `TTS_MODEL` / `server/audio.ts` before then.
- No speaker recognition, no automatic reconnect of in-flight requests (by design: never replays a command).
- Audio leaves to OpenAI even when Claude is selected; the dashboard discloses this.
