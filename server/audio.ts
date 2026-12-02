import { toFile } from "openai";
import { config } from "./config.js";
import { openai } from "./llm.js";

// STT and TTS adapters. ElevenLabs is used when ELEVENLABS_API_KEY is set, otherwise OpenAI.

const EL_BASE = "https://api.elevenlabs.io";
export interface Voice { id: string; name: string }

export const audioProvider = config.elevenlabsKey ? "elevenlabs" : "openai";

export function audioStatus() {
  const el = audioProvider === "elevenlabs";
  const available = el || Boolean(config.openaiKey);
  return {
    stt: { service: el ? "ElevenLabs" : "OpenAI", model: el ? config.elSttModel : config.sttModel, available },
    tts: { service: el ? "ElevenLabs" : "OpenAI", model: el ? config.elTtsModel : config.ttsModel, available },
  };
}

// ---------- Voices ----------
let voiceCache: Voice[] | null = null;

export async function listVoices(): Promise<Voice[]> {
  if (audioProvider === "openai") return config.voices.map((v) => ({ id: v, name: v }));
  if (config.elVoices.length) return config.elVoices;
  if (voiceCache) return voiceCache;
  const r = await fetch(`${EL_BASE}/v2/voices?page_size=100`, { headers: { "xi-api-key": config.elevenlabsKey } });
  if (!r.ok) throw new Error(`ElevenLabs voices: ${r.status} ${await r.text()}`);
  const data = (await r.json()) as { voices: { voice_id: string; name: string; category?: string }[] };
  voiceCache = data.voices.map((v) => ({ id: v.voice_id, name: v.name + (v.category ? ` (${v.category})` : "") }));
  return voiceCache;
}

// ---------- STT ----------
export async function transcribe(audio: Buffer, mime: string, language?: string, prompt?: string) {
  const ext = mime.includes("ogg") ? "ogg" : mime.includes("mp4") ? "m4a" : "webm";

  if (audioProvider === "elevenlabs") {
    const form = new FormData();
    form.set("model_id", config.elSttModel);
    form.set("file", new Blob([new Uint8Array(audio)], { type: mime }), `segment.${ext}`);
    if (language) form.set("language_code", language);
    form.set("tag_audio_events", "false");
    const r = await fetch(`${EL_BASE}/v1/speech-to-text`, {
      method: "POST",
      headers: { "xi-api-key": config.elevenlabsKey },
      body: form,
    });
    if (!r.ok) throw new Error(`ElevenLabs STT ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const data = (await r.json()) as { text?: string };
    return (data.text ?? "").trim();
  }

  if (!openai) throw new Error("No key configured for speech recognition");
  const res = await openai.audio.transcriptions.create({
    model: config.sttModel,
    file: await toFile(audio, `segment.${ext}`, { type: mime }),
    ...(language ? { language } : {}),
    ...(prompt ? { prompt } : {}),
  });
  return res.text.trim();
}

// ---------- TTS ----------
/** Returns a fetch Response whose body is mp3 audio, or raw PCM16 16 kHz mono for the avatar. */
export async function synthesize(text: string, voice: string, language: string | undefined, signal: AbortSignal, format: "mp3" | "pcm" = "mp3") {
  const input = text.slice(0, 4096);

  if (audioProvider === "elevenlabs") {
    const voiceId = voice || config.elDefaultVoice || (await listVoices())[0]?.id;
    if (!voiceId) throw new Error("No voices available in the ElevenLabs account");
    const r = await fetch(`${EL_BASE}/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=${format === "pcm" ? "pcm_16000" : "mp3_44100_128"}`, {
      method: "POST",
      signal,
      headers: { "xi-api-key": config.elevenlabsKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        text: input,
        model_id: config.elTtsModel,
        ...(language ? { language_code: language } : {}),
        apply_text_normalization: "on",
      }),
    });
    if (!r.ok) throw new Error(`ElevenLabs TTS ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return r;
  }

  if (!openai) throw new Error("No key configured for speech synthesis");
  if (format === "pcm") throw new Error("The video avatar needs ElevenLabs speech (OpenAI PCM is 24 kHz)");
  return openai.audio.speech.create(
    {
      model: config.ttsModel,
      voice: config.voices.includes(voice) ? voice : config.voices[0],
      input,
      instructions: "Speak naturally and clearly, like a thoughtful panelist at a conference.",
      response_format: "mp3",
    },
    { signal },
  );
}
