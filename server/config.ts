import "dotenv/config";

// Server-side allowlists. The dashboard can only pick from these.
export const config = {
  port: Number(process.env.PORT ?? 3000),
  password: process.env.APP_PASSWORD ?? "",

  anthropicKey: process.env.ANTHROPIC_API_KEY ?? "",
  openaiKey: process.env.OPENAI_API_KEY ?? "",

  models: {
    anthropic: (process.env.ANTHROPIC_MODELS ?? "claude-opus-5-5,claude-sonnet-5-5").split(","),
    openai: (process.env.OPENAI_MODELS ?? "gpt-6.1-terra,gpt-6.2-sol,gpt-6.2-astra").split(","),
  },
  // Lower effort = faster first word. Voice answers are short, so "low" is the default.
  anthropicEffort: (process.env.ANTHROPIC_EFFORT ?? "low") as "low" | "medium" | "high",
  openaiReasoningEffort: (process.env.OPENAI_REASONING_EFFORT ?? "low") as "low" | "medium" | "high",

  sttModel: process.env.STT_MODEL ?? "gpt-4o-transcribe",
  ttsModel: process.env.TTS_MODEL ?? "gpt-4o-mini-tts",
  voices: (process.env.TTS_VOICES ?? "marin,cedar,coral,sage,ash,verse").split(","),

  // ElevenLabs speech services (used instead of OpenAI audio when the key is set).
  elevenlabsKey: process.env.ELEVENLABS_API_KEY ?? "",
  elSttModel: process.env.ELEVENLABS_STT_MODEL ?? "scribe_v2",
  elTtsModel: process.env.ELEVENLABS_TTS_MODEL ?? "eleven_flash_v2_5",
  elDefaultVoice: process.env.ELEVENLABS_DEFAULT_VOICE ?? "pFZP5JQG7iQjIQuC4Bku", // Lily
  // "Name:voice_id,..." — used when set, so the key needs no voices_read permission.
  elVoices: (process.env.ELEVENLABS_VOICES ?? "")
    .split(",").map((x) => x.trim()).filter(Boolean)
    .map((x) => { const i = x.lastIndexOf(":"); return i > 0 ? { name: x.slice(0, i), id: x.slice(i + 1) } : { name: x, id: x }; }),

  // Simli talking-head avatar (Stage window). Faces are fictional preset avatars.
  simliKey: process.env.SIMLI_API_KEY ?? "",
  simliFace: process.env.SIMLI_FACE_ID ?? "1d032d8b-0cff-4156-9f0d-f001f0738d9c", // Margaret
  // A panel can be long and the avatar is mostly silent; the Stage window reconnects when a session ends.
  simliMaxSession: Number(process.env.SIMLI_MAX_SESSION_S ?? 3600),

  // Bound on transcript text sent to the model (characters, newest kept).
  maxContextChars: Number(process.env.MAX_CONTEXT_CHARS ?? 120_000),
};

export type Provider = "anthropic" | "openai";

export function providerStatus() {
  return {
    anthropic: {
      available: Boolean(config.anthropicKey),
      reason: config.anthropicKey ? null : "ANTHROPIC_API_KEY is not set on the server",
      models: config.models.anthropic,
    },
    openai: {
      available: Boolean(config.openaiKey),
      reason: config.openaiKey ? null : "OPENAI_API_KEY is not set on the server",
      models: config.models.openai,
    },
  };
}
