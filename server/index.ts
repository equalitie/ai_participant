import express, { type NextFunction, type Request, type Response } from "express";
import { Readable } from "node:stream";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { config, providerStatus, type Provider } from "./config.js";
import { PROMPT_VERSION, systemPrompt, userContent, type RespondInput } from "./prompt.js";
import { RefusalError, streamResponse } from "./llm.js";
import { audioProvider, audioStatus, listVoices, synthesize, transcribe } from "./audio.js";
import { logEvent, logFile } from "./log.js";

const app = express();
const here = path.dirname(fileURLToPath(import.meta.url));

// --- Single moderator account: HTTP Basic auth with APP_PASSWORD (any user name).
function auth(req: Request, res: Response, next: NextFunction) {
  if (!config.password) return next();
  const header = req.headers.authorization ?? "";
  const [, b64] = header.split(" ");
  const pass = Buffer.from(b64 ?? "", "base64").toString().split(":").slice(1).join(":");
  const a = Buffer.from(pass);
  const b = Buffer.from(config.password);
  if (a.length === b.length && timingSafeEqual(a, b)) return next();
  res.set("WWW-Authenticate", 'Basic realm="AI Participant"').status(401).send("Auth required");
}

// --- Minimal per-route rate limit (single operator; protects against runaway loops).
function rateLimit(perMinute: number) {
  const hits: number[] = [];
  return (_req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    while (hits.length && now - hits[0] > 60_000) hits.shift();
    if (hits.length >= perMinute) return res.status(429).json({ error: "Too many requests" });
    hits.push(now);
    next();
  };
}

app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.use(auth);
app.use(express.static(path.join(here, "../public")));

app.get("/api/config", async (_req, res) => {
  const audio = audioStatus();
  let voices: { id: string; name: string }[] = [];
  let voicesError: string | null = null;
  try { voices = await listVoices(); } catch (e) { voicesError = errMsg(e, "voices"); }
  res.json({
    providers: providerStatus(),
    stt: audio.stt,
    tts: { ...audio.tts, voices, voicesError, defaultVoice: audioProvider === "elevenlabs" ? config.elDefaultVoice : null },
    avatar: {
      available: Boolean(config.simliKey) && audioProvider === "elevenlabs",
      reason: !config.simliKey ? "SIMLI_API_KEY is not set on the server" : audioProvider !== "elevenlabs" ? "The video avatar needs ElevenLabs speech" : null,
      defaultFace: config.simliFace,
    },
    promptVersion: PROMPT_VERSION,
    authEnabled: Boolean(config.password),
  });
});

// --- STT: one finished audio segment per request (raw body, Content-Type = recorder mime).
app.post(
  "/api/transcribe",
  rateLimit(120),
  express.raw({ type: () => true, limit: "25mb" }),
  async (req, res) => {
    try {
      const mime = String(req.headers["content-type"] ?? "audio/webm").split(";")[0];
      const language = typeof req.query.language === "string" ? req.query.language : undefined;
      const prompt = typeof req.query.prompt === "string" ? req.query.prompt.slice(0, 800) : undefined;
      const text = await transcribe(req.body as Buffer, mime, language, prompt);
      res.json({ text });
    } catch (e) {
      res.status(502).json({ error: errMsg(e, "stt"), stage: "stt" });
    }
  },
);

// --- Reasoning: streams the response text as SSE. Client disconnect cancels generation.
const seenRequests = new Map<string, number>();

app.post("/api/respond", rateLimit(30), express.json({ limit: "2mb" }), async (req, res) => {
  const body = req.body as RespondInput & { provider: Provider; model: string; requestId: string };
  const status = providerStatus();

  if (!body?.requestId) return res.status(400).json({ error: "requestId is required" });
  if (seenRequests.has(body.requestId)) return res.status(409).json({ error: "Duplicate request rejected" });
  for (const [id, t] of seenRequests) if (Date.now() - t > 3_600_000) seenRequests.delete(id);
  seenRequests.set(body.requestId, Date.now());

  const prov = status[body.provider];
  if (!prov?.available) return res.status(400).json({ error: prov?.reason ?? "Unknown provider" });
  if (!prov.models.includes(body.model)) return res.status(400).json({ error: "Model is not in the allowlist" });
  if (!["TURN", "QUESTION", "COMMENT", "ANSWER"].includes(body.command)) return res.status(400).json({ error: "Unknown command" });
  if (body.command === "ANSWER" && !body.question?.trim()) return res.status(400).json({ error: "Question is required" });

  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const send = (data: object) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  const ac = new AbortController();
  res.on("close", () => ac.abort());

  const { text: user, reduced } = userContent(body, config.maxContextChars);
  if (reduced) send({ type: "context_reduced" });

  try {
    const text = await streamResponse(body.provider, body.model, systemPrompt(body.settings), user, {
      signal: ac.signal,
      onDelta: (delta) => send({ type: "delta", delta }),
    });
    send({ type: "done", text });
  } catch (e) {
    if (!ac.signal.aborted) {
      if (e instanceof RefusalError) logEvent("warn", "llm", e.message);
      send({ type: "error", stage: "llm", error: e instanceof RefusalError ? e.message : errMsg(e, "llm") });
    }
  }
  res.end();
});

// --- TTS: returns mp3, streamed through. Client abort cancels upstream synthesis.
app.post("/api/tts", rateLimit(30), express.json(), async (req, res) => {
  const { text, voice, language, format } = req.body as { text: string; voice: string; language?: string; format?: string };
  if (!text?.trim()) return res.status(400).json({ error: "Empty text" });
  const pcm = format === "pcm";
  const ac = new AbortController();
  res.on("close", () => ac.abort());
  try {
    const audio = await synthesize(text, voice, language || undefined, ac.signal, pcm ? "pcm" : "mp3");
    res.set("Content-Type", pcm ? "application/octet-stream" : "audio/mpeg");
    const t0 = Date.now();
    let bytes = 0;
    Readable.fromWeb(audio.body as any)
      .on("data", (c: Buffer) => { bytes += c.length; })
      .on("end", () => logEvent("info", "tts", `${pcm ? "pcm" : "mp3"} ${Math.round(bytes / 1024)} KB in ${((Date.now() - t0) / 1000).toFixed(1)}s`))
      .on("error", (e) => { if (!ac.signal.aborted) errMsg(e, "tts-stream"); res.end(); })
      .pipe(res);
  } catch (e) {
    if (!ac.signal.aborted) res.status(502).json({ error: errMsg(e, "tts"), stage: "tts" });
  }
});

// --- Simli avatar: short-lived session token for the Stage window. The API key stays here.
const SIMLI_API = "https://api.simli.ai";
app.post("/api/avatar/session", rateLimit(10), express.json(), async (req, res) => {
  if (!config.simliKey) return res.status(503).json({ error: "SIMLI_API_KEY is not set on the server" });
  const faceId = String(req.body?.faceId || config.simliFace);
  if (!/^[0-9a-f-]{36}$/i.test(faceId)) return res.status(400).json({ error: "Invalid face id" });
  const key = { "x-simli-api-key": config.simliKey };
  try {
    const [tokenRes, iceRes] = await Promise.all([
      fetch(`${SIMLI_API}/compose/token`, {
        method: "POST",
        headers: { ...key, "Content-Type": "application/json" },
        body: JSON.stringify({
          faceId,
          handleSilence: true, // keeps the face alive between answers
          maxSessionLength: config.simliMaxSession,
          maxIdleTime: config.simliMaxSession,
        }),
      }),
      fetch(`${SIMLI_API}/compose/ice`, { headers: key }),
    ]);
    if (!tokenRes.ok) throw new Error(`Simli token ${tokenRes.status}: ${(await tokenRes.text()).slice(0, 300)}`);
    const { session_token, warnings } = (await tokenRes.json()) as { session_token: string; warnings?: string[] };
    if (warnings?.length) logEvent("warn", "avatar", `Simli warnings: ${warnings.join("; ")}`);
    const iceServers = iceRes.ok ? await iceRes.json() : [{ urls: ["stun:stun.l.google.com:19302"] }];
    logEvent("info", "avatar", `session token issued, face ${faceId}`);
    res.json({ session_token, iceServers });
  } catch (e) {
    res.status(502).json({ error: errMsg(e, "avatar") });
  }
});

// Dashboard-side errors and playback events (browser has no file access).
app.post("/api/log", rateLimit(120), express.json({ limit: "16kb" }), (req, res) => {
  const { level, msg } = req.body as { level?: string; msg?: string };
  const lv = level === "error" || level === "warn" ? level : "info";
  if (msg) logEvent(lv, "browser", String(msg));
  res.status(204).end();
});

function errMsg(e: unknown, source = "server") {
  // Never log or echo request content; only the provider's error message.
  const msg = e instanceof Error ? e.message : String(e);
  logEvent("error", source, msg);
  return msg;
}

// Without a password the dashboard is reachable from this computer only (not from the venue Wi-Fi).
// Set HOST=0.0.0.0 to open it to the network anyway.
const host = process.env.HOST ?? (config.password ? "0.0.0.0" : "127.0.0.1");
app.listen(config.port, host, () => {
  console.log(`AI Participant: http://localhost:${config.port}`);
  if (!config.password) console.log(`No APP_PASSWORD: dashboard open without a password, listening on ${host} only.`);
  const s = providerStatus();
  console.log(`Log file: ${logFile}`);
  logEvent("info", "server", `started, speech: ${audioProvider}, video avatar: ${config.simliKey ? "on" : "off (no SIMLI_API_KEY)"}`);
  console.log(`Anthropic: ${s.anthropic.available ? "ok" : "no key"}, OpenAI: ${s.openai.available ? "ok" : "no key"}, speech: ${audioProvider}`);
});
