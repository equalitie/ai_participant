"use strict";

// ---------- Tuning ----------
const VAD_THRESHOLD = 0.012;    // RMS above this counts as speech (for cutting on pauses)
const KEEP_THRESHOLD = 0.004;   // a segment is sent to STT if its peak RMS reaches this (quiet trailing words count)
const SILENCE_CUT_MS = 800;     // cut a segment after this much silence...
const MIN_SEGMENT_MS = 3000;    // ...once the segment is at least this long
const MAX_SEGMENT_MS = 25000;   // hard cut for long monologues
const FLUSH_TIMEOUT_MS = 12000; // max wait for pending transcripts after a command
const WATCHDOG_MS = 45000;      // stop speech after this long
const NO_SIGNAL_MS = 10000;

const $ = (id) => document.getElementById(id);
const nowIso = () => new Date().toISOString();
const hhmmss = (iso) => new Date(iso).toLocaleTimeString("en-GB", { hour12: false });

// ---------- State ----------
let cfg = null;
let state = "idle";
let listenedMs = 0;       // time actually spent capturing room audio in this panel
let lastTick = Date.now();
let current = null;        // { id, ac, command, text, phase }
let pendingApproval = null;
const journal = [];        // { t, kind, text, meta, el }
const sttFailures = [];    // gap descriptions not yet reported to the model

const STATE_LABELS = {
  waiting: "Finishing transcription", generating: "Generating response", synthesizing: "Synthesizing speech",
  speaking: "Speaking", approval: "Waiting for approval", error: "Error",
};

function setState(s) {
  state = s;
  $("state").dataset.state = s;
  $("state").textContent = STATE_LABELS[s] ?? s;
  $("state").hidden = !(s in STATE_LABELS); // shown only while the AI is busy
  const busy = current !== null || pendingApproval !== null;
  const live = s === "listening" || s === "paused";
  for (const id of ["btnTurn", "btnQuestion", "btnComment", "btnAnswer"]) $(id).disabled = !live || busy;
  $("btnStop").disabled = !busy;
  $("btnIntro").disabled = busy;
  $("btnEnd").disabled = !recorder.active && !journal.length;
  $("btnSpeak").hidden = s !== "approval";
  renderListen();
}

// One toggle, one unambiguous indicator for whether room audio is being captured.
function renderListen() {
  const b = $("btnListen");
  const started = recorder.active;
  let mode, title, sub;
  if (!started) {
    mode = "off"; title = "NOT LISTENING";
    sub = journal.length ? "Click to continue this panel" : "Click to start the panel and listen to the room";
  } else if (recorder.paused) {
    mode = "off"; title = "NOT LISTENING"; sub = "Room audio is not being captured. Click to listen again";
  } else if (recorder.suppressed) {
    mode = "auto"; title = "NOT LISTENING · AI SPEAKING"; sub = "Click to interrupt the AI and listen to the room";
  } else if (recorder.noSignal) {
    mode = "nosignal"; title = "LISTENING · NO SIGNAL"; sub = "No sound on the input — check the mixer and cable";
  } else {
    mode = "on"; title = "LISTENING TO THE ROOM"; sub = current ? "Click to interrupt the AI" : "Click to stop listening";
  }
  if (b.dataset.listen !== mode) b.dataset.listen = mode;
  if ($("listenTitle").textContent !== title) $("listenTitle").textContent = title;
  if ($("listenSub").textContent !== sub) $("listenSub").textContent = sub;
  document.title = (mode === "on" || mode === "nosignal" ? "● LISTENING" : "○ NOT LISTENING") + " — AI Participant";
}

async function toggleListen() {
  $("btnListen").blur(); // so Space/Enter can't toggle it by accident later
  if (!recorder.active) return startSession();
  // While the AI is answering, the button interrupts it and makes sure we are listening.
  if (current) {
    stopAll();
    if (recorder.paused) recorder.resume();
    log("system", "AI interrupted by the operator. Listening to the room.");
    setState(baseState());
    return;
  }
  if (recorder.paused) { recorder.resume(); log("system", "Listening to the room."); }
  else { recorder.pause(); log("system", "Not listening: room capture stopped."); }
  setState(current || pendingApproval ? state : baseState());
}

function baseState() { return recorder.paused ? "paused" : recorder.active ? "listening" : "idle"; }

function banner(msg) {
  $("banner").hidden = !msg;
  $("banner").textContent = msg ?? "";
}

// ---------- Server log (logs/app.log) ----------
// Sends only operational events and error messages, never transcripts or AI text.
function report(level, msg) {
  fetch("/api/log", {
    method: "POST", keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ level, msg }),
  }).catch(() => {});
}
window.addEventListener("error", (e) => report("error", `JS error: ${e.message} at ${e.filename}:${e.lineno}`));
window.addEventListener("unhandledrejection", (e) => report("error", `Unhandled promise rejection: ${e.reason?.message ?? e.reason}`));

const REPORT_LEVEL = { error: "error", cancel: "warn", gap: "warn" };

// ---------- Journal ----------
function log(kind, text, meta = {}) {
  if (REPORT_LEVEL[kind]) report(REPORT_LEVEL[kind], `[journal ${kind}] ${text}`);
  const entry = { t: meta.t ?? nowIso(), kind, text, meta };
  const li = document.createElement("li");
  li.className = `k-${kind}` + (meta.pending ? " pending" : "");
  entry.el = li;
  renderEntry(entry);
  // Keep entries ordered by time (transcripts can arrive after later events).
  let i = journal.length;
  while (i > 0 && journal[i - 1].t > entry.t) i--;
  journal.splice(i, 0, entry);
  const list = $("journal");
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  list.insertBefore(li, journal[i + 1]?.el ?? null);
  if (nearBottom) list.scrollTop = list.scrollHeight;
  return entry;
}

const KIND_PREFIX = { command: "Command: ", ai: "AI: ", gap: "⚠ ", cancel: "✕ ", error: "Error: ", system: "" };
function renderEntry(e) {
  e.el.innerHTML = "";
  const t = document.createElement("span");
  t.className = "t";
  t.textContent = hhmmss(e.t);
  e.el.append(t, document.createTextNode((KIND_PREFIX[e.kind] ?? "") + e.text));
}

function updateEntry(e, text, meta = {}) {
  e.text = text;
  Object.assign(e.meta, meta);
  e.el.classList.toggle("pending", Boolean(e.meta.pending));
  if (e.kind !== e.el.className.split(" ")[0].slice(2)) e.el.className = `k-${e.kind}`;
  renderEntry(e);
}

function removeEntry(e) {
  const i = journal.indexOf(e);
  if (i >= 0) journal.splice(i, 1);
  e.el.remove();
}

// ---------- Settings ----------
function settings() {
  const [code, name] = $("language").value.split("|");
  return {
    title: $("title").value.trim(),
    topic: $("topic").value.trim(),
    participants: $("participants").value.trim(),
    instructions: $("instructions").value.trim(),
    digest: $("digest").value.trim(),
    language: name,
    languageCode: code,
  };
}

const PERSIST = ["title", "topic", "participants", "instructions", "digest", "language", "provider", "voice", "approveMode", "muteWhileSpeaking", "avatarFace", "stageCaptions"];
function saveSettings() {
  try {
    const o = {};
    for (const id of PERSIST) o[id] = $(id).type === "checkbox" ? $(id).checked : $(id).value;
    o.model = $("model").value;
    o.defaultsVersion = DEFAULTS_VERSION;
    localStorage.setItem("aip-settings", JSON.stringify(o));
  } catch {}
}
// Bump when the default voice/face change, so saved choices from before give way to the new defaults once.
const DEFAULTS_VERSION = 2;
function loadSettings() {
  try {
    const o = JSON.parse(localStorage.getItem("aip-settings") ?? "{}");
    if ((o.defaultsVersion ?? 1) < DEFAULTS_VERSION) { delete o.voice; delete o.avatarFace; }
    for (const id of PERSIST) if (id in o) $(id).type === "checkbox" ? ($(id).checked = o[id]) : ($(id).value = o[id]);
    return o;
  } catch { return {}; }
}

async function loadConfig() {
  const r = await fetch("/api/config");
  cfg = await r.json();
  const prov = $("provider");
  prov.innerHTML = "";
  for (const [key, label] of [["anthropic", "Anthropic (Claude)"], ["openai", "OpenAI (GPT)"]]) {
    const p = cfg.providers[key];
    const o = new Option(label + (p.available ? "" : " — unavailable"), key);
    o.disabled = !p.available;
    prov.add(o);
  }
  for (const v of cfg.tts.voices) $("voice").add(new Option(v.name, v.id));
  if (cfg.tts.defaultVoice && cfg.tts.voices.some((v) => v.id === cfg.tts.defaultVoice)) $("voice").value = cfg.tts.defaultVoice;
  if (cfg.tts.voicesError) banner(`Could not load the voice list: ${cfg.tts.voicesError}`);
  const saved = loadSettings();
  if (!$("voice").value && $("voice").options.length) $("voice").selectedIndex = 0; // saved voice from another provider
  if (prov.selectedOptions[0]?.disabled) prov.value = [...prov.options].find((o) => !o.disabled)?.value ?? "";
  fillModels(saved.model);
  const problems = renderServices();
  if (problems.length) banner("Not ready: " + problems.join("; "));
}

function fillModels(preferred) {
  const p = cfg.providers[$("provider").value];
  $("model").innerHTML = "";
  for (const m of p?.models ?? []) $("model").add(new Option(m, m));
  if (preferred && p?.models.includes(preferred)) $("model").value = preferred;
}

function renderServices() {
  const prov = $("provider").value;
  const provName = prov === "anthropic" ? "Anthropic" : "OpenAI";
  const problems = [];
  if (!cfg.providers[prov]?.available) problems.push(cfg.providers[prov]?.reason ?? "no provider selected");
  if (!cfg.stt.available) problems.push("speech recognition unavailable (no ElevenLabs or OpenAI key)");
  $("services").innerHTML =
    `Intelligence: <b>${provName} · ${$("model").value || "—"}</b> · ` +
    `Speech recognition: <b>${cfg.stt.service} · ${cfg.stt.model}</b> · ` +
    `Voice: <b>${cfg.tts.service} · ${cfg.tts.model} · ${$("voice").selectedOptions[0]?.text ?? "—"}</b>. ` +
    `Room audio goes to <b>${cfg.stt.service}</b>; transcript text to <b>${provName}</b>; response text to <b>${cfg.tts.service}</b> for speech.` +
    (problems.length ? ` <span class="warn">Not ready: ${problems.join("; ")}.</span>` : "");
  return problems;
}

// ---------- Audio input & segmentation ----------
const recorder = {
  stream: null, ctx: null, analyser: null, timer: null,
  active: false, paused: false, suppressed: false, noSignal: false,
  mr: null, segStart: 0, segStartIso: null, hadVoice: false, peak: 0, lastVoice: 0,
  lastSignal: 0, pending: new Set(), onSegmentDone: null,

  async open(deviceId) {
    this.close();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        // A mixer feed should arrive untouched.
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        channelCount: 1,
      },
    });
    this.ctx = new AudioContext();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    src.connect(this.analyser);
    this.lastSignal = Date.now();
    this.timer = setInterval(() => this.tick(), 50);
  },

  close() {
    clearInterval(this.timer);
    this.stopSegment(true);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close();
    this.stream = this.ctx = this.analyser = null;
    this.active = false;
    this.noSignal = false;
    $("meterBar").style.width = "0";
  },

  rms() {
    const buf = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(buf);
    let s = 0;
    for (const x of buf) s += x * x;
    return Math.sqrt(s / buf.length);
  },

  tick() {
    if (!this.analyser) return;
    const level = this.rms();
    const now = Date.now();
    $("meterBar").style.width = Math.min(100, level * 600) + "%";
    if (level > 0.002) this.lastSignal = now;
    const noSignal = now - this.lastSignal >= NO_SIGNAL_MS;
    $("signalWarn").hidden = !noSignal;
    if (noSignal !== this.noSignal) { this.noSignal = noSignal; renderListen(); }

    if (!this.active || this.paused || this.suppressed) return;
    if (!this.mr) this.startSegment();
    if (level > this.peak) this.peak = level;
    if (level > VAD_THRESHOLD) { this.hadVoice = true; this.lastVoice = now; }
    const len = now - this.segStart;
    if ((len > MIN_SEGMENT_MS && this.hadVoice && now - this.lastVoice > SILENCE_CUT_MS) || len > MAX_SEGMENT_MS) {
      this.cut();
    }
  },

  startSegment() {
    const mime = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m));
    const mr = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    const segStartIso = nowIso();
    const hadVoiceRef = { v: false };
    const segStartMs = Date.now();
    mr._stopped = new Promise((res) => { mr._onStopped = res; });
    mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    mr.onstop = () => {
      const secs = ((Date.now() - segStartMs) / 1000).toFixed(1);
      const peak = hadVoiceRef.peak ?? 0;
      if (!mr._discard && peak >= KEEP_THRESHOLD) {
        const blob = new Blob(chunks, { type: mr.mimeType });
        const p = transcribeSegment(blob, segStartIso, `${secs}s/peak ${peak.toFixed(3)}`).finally(() => this.pending.delete(p));
        this.pending.add(p);
      } else if (!mr._discard) {
        report("info", `stt: ${secs}s segment dropped (silence, peak ${peak.toFixed(4)})`);
      }
      mr._onStopped(); // silence-only segments are dropped above (avoids STT hallucinations)
    };
    mr.start();
    mr._hadVoice = hadVoiceRef;
    this.mr = mr;
    this.segStart = Date.now();
    this.segStartIso = segStartIso;
    this.hadVoice = false;
    this.peak = 0;
  },

  /** Ends the current segment and sends it for transcription. Resolves once it is queued. */
  cut() {
    return this.stopSegment(false);
  },

  stopSegment(discard) {
    const mr = this.mr;
    if (!mr) return Promise.resolve();
    mr._hadVoice.v = this.hadVoice;
    mr._hadVoice.peak = this.peak;
    mr._discard = discard;
    this.mr = null;
    if (mr.state !== "inactive") mr.stop();
    return mr._stopped;
  },

  /** Cuts the current segment and waits until all segments are transcribed. */
  async flush() {
    // Wait for the recorder to hand over the last segment (it fires asynchronously), then for its transcript.
    await Promise.race([this.cut(), new Promise((r) => setTimeout(r, 2000))]);
    const all = Promise.allSettled([...this.pending]);
    const timeout = new Promise((r) => setTimeout(() => r("timeout"), FLUSH_TIMEOUT_MS));
    return (await Promise.race([all, timeout])) === "timeout" ? "timeout" : "ok";
  },

  pause() { this.paused = true; this.cut(); },
  resume() { this.paused = false; },
  suppress(on) {
    if (on === this.suppressed) return;
    if (on) this.cut(); // speech captured before the AI starts talking is still transcribed
    this.suppressed = on;
    renderListen();
  },
};

async function transcribeSegment(blob, t, secs = "?") {
  const t0 = Date.now();
  const entry = log("transcript", "transcribing…", { t, pending: true });
  const s = settings();
  const prompt = [s.topic, s.participants].filter(Boolean).join(". ");
  const qs = new URLSearchParams();
  if (s.languageCode) qs.set("language", s.languageCode);
  if (prompt) qs.set("prompt", prompt);

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`/api/transcribe?${qs}`, { method: "POST", body: blob, headers: { "Content-Type": blob.type } });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error ?? r.statusText);
      report("info", `stt: ${secs} segment, ${Math.round(blob.size / 1024)} KB -> ${data.text?.length ?? 0} chars in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      if (data.text) updateEntry(entry, data.text, { pending: false, final: true });
      else removeEntry(entry);
      return;
    } catch (e) {
      if (attempt < 2) { await new Promise((r) => setTimeout(r, 800 * 2 ** attempt)); continue; }
      entry.kind = "gap";
      const msg = `Speech from ${hhmmss(t)} could not be transcribed (${e.message}). It is missing from the context.`;
      updateEntry(entry, msg, { pending: false });
      sttFailures.push(`Speech from ${hhmmss(t)} could not be transcribed and is missing.`);
      banner("Speech recognition failed: some speech is missing from the context. See the journal.");
    }
  }
}

async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const fill = (sel, kind, keepDefault) => {
    const prev = sel.value;
    sel.innerHTML = keepDefault ? '<option value="">System default</option>' : "";
    for (const d of devices.filter((d) => d.kind === kind)) sel.add(new Option(d.label || d.deviceId.slice(0, 8), d.deviceId));
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  };
  fill($("inputDevice"), "audioinput", false);
  if (typeof $("player").setSinkId === "function") fill($("outputDevice"), "audiooutput", true);
  else $("outputDevice").disabled = true;
}

async function checkInput() {
  try {
    await recorder.open($("inputDevice").value || undefined);
    await listDevices();
    banner(null);
  } catch (e) {
    banner(e.name === "NotAllowedError"
      ? "Microphone access is blocked. Allow it in the site settings (lock icon in the address bar) and reload the page."
      : `Could not open the audio input: ${e.message}`);
  }
}

// ---------- Playback ----------
let lastPlayback = { at: 0, of: 0 }; // position when the last playback finished, for the log
async function playAudio(blob, id) {
  const player = $("player");
  const out = $("outputDevice").value;
  if (out && typeof player.setSinkId === "function") await player.setSinkId(out);
  const url = URL.createObjectURL(blob);
  player.src = url;
  return new Promise((resolve, reject) => {
    const watchdog = setTimeout(() => { stopPlayback(); resolve("watchdog"); }, WATCHDOG_MS);
    const done = (r) => { lastPlayback = { at: player.currentTime, of: player.duration }; clearTimeout(watchdog); URL.revokeObjectURL(url); player.onended = player.onerror = player.onpause = null; resolve(r); };
    player.onended = () => done("ended");
    player.onpause = () => { if (!player.ended) done("stopped"); };
    player.onerror = () => { clearTimeout(watchdog); reject(new Error("Playback error")); };
    if (current?.id !== id && id !== "test") return done("stopped");
    player.play().catch(reject);
  });
}

function stopPlayback() {
  if (stagePlayback) {
    const sp = stagePlayback;
    stagePlayback = null;
    clearTimeout(sp.watchdog);
    stageCh.postMessage({ type: "stop" });
    sp.resolve("stopped");
  }
  const p = $("player");
  p.pause();
  p.removeAttribute("src");
  p.load();
}

async function tts(text, signal, language, format = "mp3") {
  language ??= settings().languageCode;
  const r = await fetch("/api/tts", {
    method: "POST", signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice: $("voice").value, language, format }),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? r.statusText);
  return r.blob();
}

async function testPlayback() {
  const text = "This is Splintercon 2026 AI participant voice.";
  const viaStage = stageReady();
  try { await deliver(await tts(text, undefined, "en", viaStage ? "pcm" : "mp3"), "test", viaStage, text); }
  catch (e) { banner(`Playback test failed: ${e.message}`); }
}

// ---------- Stage window (video avatar) ----------
// The Stage window (stage.html) shows the talking head and plays the voice in sync with the lips.
// When it is live, speech goes there as PCM; otherwise it plays here as before.
const stageCh = new BroadcastChannel("ai-participant-stage");
let stage = { live: false, seen: 0, detail: "" };
let stagePlayback = null; // { id, resolve, watchdog }

function stageReady() { return stage.live && Date.now() - stage.seen < 5000; }

function stageConfig() {
  return { faceId: $("avatarFace").value, captions: $("stageCaptions").checked, sinkId: $("outputDevice").value };
}

function renderStage() {
  const el = $("stageStatus");
  const recent = Date.now() - stage.seen < 5000;
  el.hidden = !cfg?.avatar?.available && !recent;
  if (stageReady()) { el.dataset.live = "1"; el.textContent = "Avatar: live"; }
  else if (recent) {
    el.dataset.live = "warn";
    el.textContent = /\b402\b|credits ran out/i.test(stage.detail) ? "Avatar: Simli credits ran out — voice plays from the dashboard"
      : `Avatar: ${(stage.detail || "connecting").slice(0, 80)}`;
  }
  else { el.dataset.live = "0"; el.textContent = "Avatar: off"; }
  el.title = recent ? stage.detail : "Video avatar: open the Stage window from Panel & settings";
}

stageCh.onmessage = (e) => {
  const m = e.data;
  if (m.type === "hello") stageCh.postMessage({ type: "config", config: stageConfig() });
  else if (m.type === "status") {
    const was = stageReady();
    stage = { live: m.live, seen: Date.now(), detail: m.detail };
    if (was && !stageReady()) report("warn", `Stage avatar not live: ${m.detail}`);
    renderStage();
  } else if (m.type === "done" && stagePlayback?.id === m.id) {
    lastPlayback = { at: m.played ?? 0, of: m.of ?? 0 };
    const p = stagePlayback;
    stagePlayback = null;
    clearTimeout(p.watchdog);
    p.resolve(m.result);
  }
};
setInterval(renderStage, 2000);

function stagePlay(pcm, id, text) {
  return new Promise((resolve) => {
    stagePlayback = { id, resolve, watchdog: setTimeout(() => { stopPlayback(); resolve("watchdog"); }, WATCHDOG_MS) };
    stageCh.postMessage({ type: "speak", id, pcm, text: $("stageCaptions").checked ? text : "" });
  });
}

// PCM16 16 kHz mono -> WAV, so speech meant for the avatar can still play here if the Stage drops out.
function pcmToWav(pcm) {
  const h = new DataView(new ArrayBuffer(44));
  const str = (o, t) => [...t].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); h.setUint32(4, 36 + pcm.byteLength, true); str(8, "WAVE"); str(12, "fmt ");
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true); h.setUint32(24, 16000, true);
  h.setUint32(28, 32000, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); str(36, "data"); h.setUint32(40, pcm.byteLength, true);
  return new Blob([h.buffer, pcm], { type: "audio/wav" });
}

/** Plays synthesized speech on the Stage avatar (PCM) or locally (mp3/wav). Resolves with the playback result. */
async function deliver(blob, id, viaStage, text) {
  if (!viaStage) return playAudio(blob, id);
  const pcm = await blob.arrayBuffer();
  const result = await stagePlay(pcm, id, text);
  if (result !== "unavailable" && result !== "error") return result;
  report("warn", `Stage avatar could not play (${result}); playing locally`);
  return playAudio(pcmToWav(pcm), id);
}

$("btnOpenStage").onclick = () => {
  if (!cfg?.avatar?.available) { banner(`Video avatar unavailable: ${cfg?.avatar?.reason ?? "configuration not loaded"}`); return; }
  window.open("stage.html", "ai-participant-stage", "popup,width=1280,height=720");
};
for (const id of ["avatarFace", "stageCaptions", "outputDevice"]) {
  $(id).addEventListener("change", () => stageCh.postMessage({ type: "config", config: stageConfig() }));
}

// ---------- Preset questions for "Answer" ----------
const PRESETS = [
  ["Summary", "Summarize the discussion so far in a few sentences."],
  ["Contradictions", "Where did a speaker contradict themselves, or where do speakers who addressed the same point actually disagree?"],
  ["Logic gaps", "Which speaker's argument has the biggest gap in its logic, and what is it?"],
  ["Hidden assumptions", "What assumptions are the speakers making without stating them?"],
  ["Missing voices", "Which important perspective or stakeholder is missing from this discussion?"],
  ["Agreement", "Where do the speakers actually agree, even if they sound opposed?"],
  ["Needs evidence", "Which claim most needs evidence or a concrete example?"],
  ["Counter-argument", "What is the strongest counter-argument to the main position discussed?"],
  ["Practical impact", "What are the practical implications of what was said for ordinary internet users?"],
  ["Next question", "What question should the panel address next?"],
  ["Day in review", "Looking back at today's sessions: what were the best takeaways and the strongest points, and what idea should we carry into tomorrow?"],
  ["Organisers' position", "Ask the organisers one pointed question: SplinterCon challenges censorship and is wary even of democratic digital sovereignty, yet its own code of conduct bans hate speech. Where is their line between free expression and harmful speech online? Is EU content removal under the DSA legitimate moderation or the same splintering they fight in Russia and Iran, and what principle tells the two apart?"],
  ["Inside the walls?", "Ask the organisers one pointed question: the Breakout grants fund communication inside allow-listed national intranets and exclude routing out through international nodes. Does that accept the splinter as permanent, building better rooms inside the walls instead of breaking through them?"],
];

function renderPresets() {
  for (const [label, text] of PRESETS) {
    const b = document.createElement("button");
    b.className = "preset";
    b.textContent = label;
    b.title = text;
    b.onclick = () => { $("question").value = text; $("question").focus(); };
    $("presets").append(b);
  }
}

// ---------- Commands ----------
const COMMAND_LABELS = { TURN: "Your turn", QUESTION: "Question", COMMENT: "Comment", ANSWER: "Answer", INTRODUCTION: "Introduction" };

const INTRO = {
  en: "Hi. I'm the SplinterCon AI participant, and yes, I'm an AI: no sponsors, no grant application pending, " +
    "so I can ask what others won't. I've read the programme. Today runs from AI sovereignty and authoritarian diffusion, " +
    "to how a censored event reaches the public through an AI lens, to hate-speech detection that stays home on a CPU, " +
    "and Iran's shutdowns measured after the fact. I'll be listening to all of it. " +
    "When the moderator gives me the floor, expect a short answer and an uncomfortable question. Mostly short.",
  ru: "Привет. Я ИИ-участник SplinterCon, и да, я ИИ: у меня нет спонсоров и нет заявки на грант, " +
    "поэтому я могу спросить то, о чём другие промолчат. Программу я прочитала. Сегодня — от ИИ-суверенитета " +
    "и распространения авторитарных практик до того, как цензурируемое событие доходит до публики через ИИ, " +
    "от распознавания языка вражды, которое работает локально на обычном процессоре, до замеров отключений интернета в Иране. " +
    "Я буду слушать всё. Когда модератор даст мне слово, ждите короткого ответа и неудобного вопроса. Почти всегда короткого.",
};

// Speaks a fixed self-introduction through the normal speak path, so Stop/Esc and muting work.
async function playIntroduction() {
  if (current || pendingApproval) return;
  const lang = settings().languageCode === "ru" ? "ru" : "en";
  const text = INTRO[lang];
  const id = crypto.randomUUID();
  current = { id, ac: new AbortController(), command: "INTRODUCTION", text };
  banner(null);
  $("respText").textContent = text;
  $("respStatus").textContent = "";
  const aiEntry = log("ai", text, { command: "INTRODUCTION", delivered: false, provider: "fixed text", model: "—" });
  current.aiEntry = aiEntry;
  await speak(id, text, aiEntry, lang);
}

async function runCommand(command) {
  if (current || pendingApproval) return; // lock: one response at a time
  const question = $("question").value.trim();
  if (command === "ANSWER" && !question) { $("question").focus(); banner("Type or pick a question first."); return; }
  banner(null);

  const id = crypto.randomUUID();
  current = { id, ac: new AbortController(), command, text: "" };
  const cmdEntry = log("command", COMMAND_LABELS[command] + (question && command === "ANSWER" ? `: ${question}` : ""));
  $("respText").textContent = "";
  $("respStatus").textContent = "";

  // 1) Finish the in-progress segment so the latest speech is in context.
  setState("waiting");
  const flushed = await recorder.flush();
  report("info", `command ${command}: flush ${flushed}`);
  if (current?.id !== id) { report("warn", `command ${command}: superseded during flush`); return; }
  if (flushed === "timeout") log("gap", "Transcription did not finish in time — the latest phrases may be missing from the context.");

  // 2) Freeze the context snapshot and ask the model.
  setState("generating");
  const transcript = journal.filter((e) => e.kind === "transcript" && e.meta.final).map((e) => ({ t: e.t, text: e.text }));
  const previous = journal.filter((e) => e.kind === "ai" && e.meta.delivered).map((e) => ({ t: e.t, command: e.meta.command, text: e.text }));
  const gaps = [...sttFailures, ...journal.filter((e) => e.kind === "gap" && e.meta.reconnect).map((e) => e.text)];

  let text;
  try {
    text = await generate(id, {
      requestId: id, provider: $("provider").value, model: $("model").value,
      settings: settings(), command, question, transcript, previous, gaps,
    });
  } catch (e) {
    if (current?.id !== id) return;
    log("error", `[model] ${e.message}`);
    $("respStatus").textContent = "· model error";
    finish(id, "error");
    return;
  }
  if (current?.id !== id) return;
  sttFailures.length = 0;
  if (command === "ANSWER") $("question").value = "";

  const aiEntry = log("ai", text, { command, delivered: false, provider: $("provider").value, model: $("model").value });
  current.aiEntry = aiEntry;

  // 3) Optional operator approval before speaking.
  if ($("approveMode").checked) {
    report("info", `${command}: waiting for operator approval ("Show text and wait for Speak" is on)`);
    pendingApproval = { id, text, aiEntry, cmdEntry };
    const req = current;
    current = null;
    setState("approval");
    $("respStatus").textContent = "· waiting for approval";
    pendingApproval.req = req;
    return;
  }
  await speak(id, text, aiEntry);
}

async function speak(id, text, aiEntry, language) {
  setState("synthesizing");
  let blob;
  const viaStage = stageReady();
  const t0 = Date.now();
  report("info", `tts start ${aiEntry.meta.command}: ${text.length} chars, ${viaStage ? "avatar (pcm)" : "local (mp3)"}`);
  try {
    blob = await tts(text, current.ac.signal, language, viaStage ? "pcm" : "mp3");
    report("info", `tts done: ${Math.round(blob.size / 1024)} KB in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (e) {
    if (current?.id !== id) { report("warn", `tts aborted: ${e.message}`); return; }
    log("error", `[speech synthesis] ${e.message}. Response shown as text only.`);
    $("respStatus").textContent = "· text only (synthesis error)";
    aiEntry.meta.delivered = true; // shown on screen; moderator may read it out
    aiEntry.meta.textOnly = true;
    finish(id, "text-only");
    return;
  }
  if (current?.id !== id) { report("warn", "speech dropped: response was superseded or stopped during synthesis"); return; }

  setState("speaking");
  if ($("muteWhileSpeaking").checked) {
    recorder.suppress(true);
    log("gap", "Input muted while the AI speaks: room speech during this time is not captured.");
  }
  let result;
  try { result = await deliver(blob, id, viaStage, text); }
  catch (e) { result = "error"; log("error", `[playback] ${e.message}`); }
  recorder.suppress(false);
  const { at, of } = lastPlayback;
  report(result === "ended" ? "info" : "warn",
    `playback ${aiEntry.meta.command}${viaStage ? " (avatar)" : ""}: ${result}, played ${at.toFixed(1)}s of ${isFinite(of) ? of.toFixed(1) : "?"}s, voice ${$("voice").value || "default"}`);
  if (current?.id !== id) return;

  if (result === "ended") {
    aiEntry.meta.delivered = true;
    $("respStatus").textContent = "· spoken";
  } else if (result === "watchdog") {
    aiEntry.meta.delivered = false;
    log("cancel", "Speech stopped by the 45 s watchdog.");
    $("respStatus").textContent = "· stopped by watchdog";
  }
  finish(id, result);
}

async function generate(id, body) {
  const r = await fetch("/api/respond", {
    method: "POST", signal: current.ac.signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? r.statusText);

  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "", text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (current?.id !== id) { reader.cancel(); throw new Error("cancelled"); }
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const line = buf.slice(0, i).replace(/^data: /, "");
      buf = buf.slice(i + 2);
      const ev = JSON.parse(line);
      if (ev.type === "delta") { text += ev.delta; $("respText").textContent = text; }
      else if (ev.type === "done") text = ev.text;
      else if (ev.type === "context_reduced") log("system", "Context reduced: the earliest parts were not sent to the model.");
      else if (ev.type === "error") throw new Error(ev.error);
    }
  }
  if (!text.trim()) throw new Error("Empty model response");
  return text.trim();
}

function finish(id, _result) {
  if (current?.id === id) current = null;
  setState(baseState());
}

async function approveAndSpeak() {
  const p = pendingApproval;
  if (!p) return;
  pendingApproval = null;
  current = p.req;
  await speak(p.id, p.text, p.aiEntry);
}

function stopAll() {
  const c = current ?? pendingApproval?.req;
  if (!c) return;
  stopPlayback();
  c.ac.abort();
  recorder.suppress(false);
  const aiEntry = c.aiEntry ?? pendingApproval?.aiEntry;
  if (aiEntry) aiEntry.meta.delivered = false;
  current = null;
  pendingApproval = null;
  log("cancel", "Response cancelled by the operator" + (aiEntry ? " (excluded from the AI's history)" : ""));
  $("respStatus").textContent = "· cancelled";
  setState(baseState());
}

// ---------- Session ----------
async function startSession() {
  const problems = renderServices();
  if (problems.length) { banner("Cannot start: " + problems.join("; ")); return; }
  if (!recorder.stream) await checkInput();
  if (!recorder.stream) return;
  saveSettings();
  recorder.active = true;
  recorder.paused = false;
  listenedMs = 0;
  log("system", `Panel “${settings().title || "untitled"}” started. Intelligence: ${$("provider").value} · ${$("model").value}; STT: ${cfg.stt.model}; TTS: ${cfg.tts.service} ${cfg.tts.model} (${$("voice").selectedOptions[0]?.text}); prompt ${cfg.promptVersion}.`);
  $("settings").open = false;
  setState("listening");
}

// Ending a panel wipes everything the AI knows about it, so the next panel starts clean.
function askEndPanel() {
  const title = settings().title || "untitled";
  $("endConfirmText").textContent = `End panel “${title}”? Room capture stops, the AI forgets everything said in this panel, and the journal is cleared.`;
  $("endConfirm").hidden = false;
  $("endConfirm").scrollIntoView({ block: "nearest" });
}

function endPanel(save) {
  $("endConfirm").hidden = true;
  stopAll();
  recorder.close();
  if (save && journal.length) {
    log("system", "Panel ended.");
    exportMarkdown();
  }
  for (const e of [...journal]) e.el.remove();
  journal.length = 0;
  sttFailures.length = 0;
  listenedMs = 0;
  renderClock();
  $("respText").textContent = "";
  $("respStatus").textContent = "";
  $("question").value = "";
  $("settings").open = true;
  $("title").focus();
  $("title").select();
  banner(null);
  setState("idle");
  renderPanelInfo();
}

function renderPanelInfo() {
  const s = settings();
  const info = $("panelInfo");
  info.innerHTML = "";
  const head = document.createElement("div");
  head.textContent = `Panel: ${s.title || "untitled"}`;
  const topic = document.createElement("div");
  topic.className = "muted";
  topic.textContent = s.topic ? `Topic: ${s.topic}` : "No topic set — add it in the settings below";
  info.append(head, topic);
}

function exportMarkdown() {
  const s = settings();
  const lines = [
    `# ${s.title || "AI Participant"} — journal`,
    "",
    `- Date: ${new Date().toLocaleString("en-GB")}`,
    `- Topic: ${s.topic || "—"}`,
    `- Intelligence: ${$("provider").value} · ${$("model").value}`,
    `- Speech recognition: ${cfg?.stt.service} · ${cfg?.stt.model}`,
    `- Voice: ${cfg?.tts.service} · ${cfg?.tts.model} · ${$("voice").selectedOptions[0]?.text}`,
    `- Prompt version: ${cfg?.promptVersion}`,
    "",
    "> The transcript is an aid, not a verbatim record.",
    "",
  ];
  for (const e of journal) {
    if (e.meta.pending) continue;
    const t = hhmmss(e.t);
    if (e.kind === "transcript") lines.push(`**${t}** ${e.text}`);
    else if (e.kind === "command") lines.push(`**${t} · Command:** ${e.text}`);
    else if (e.kind === "ai") {
      const st = e.meta.delivered ? (e.meta.textOnly ? "shown as text" : "spoken") : "not spoken";
      lines.push(`> **${t} · AI (${COMMAND_LABELS[e.meta.command]}, ${e.meta.model}, ${st}):** ${e.text}`);
    }
    else lines.push(`*${t} · ${e.kind === "gap" ? "Gap" : e.kind === "cancel" ? "Cancelled" : e.kind === "error" ? "Error" : "System"}: ${e.text}*`);
    lines.push("");
  }
  const blob = new Blob([lines.join("\n")], { type: "text/markdown" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  const slug = (s.title || "panel").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60);
  a.download = `${slug}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.md`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ---------- Network ----------
window.addEventListener("offline", () => {
  if (!recorder.active) return;
  stopAll();
  log("gap", "Network connection lost. Speech during this time may not be transcribed.", { reconnect: true });
  banner("No network. Responses are unavailable until the connection is back.");
});
window.addEventListener("online", () => {
  if (!recorder.active) return;
  log("system", "Connection restored. Waiting for a new command.");
  banner(null);
});

// ---------- Wiring ----------
$("btnTurn").onclick = () => runCommand("TURN");
$("btnQuestion").onclick = () => runCommand("QUESTION");
$("btnComment").onclick = () => runCommand("COMMENT");
$("btnAnswer").onclick = () => runCommand("ANSWER");
$("btnStop").onclick = stopAll;
$("btnSpeak").onclick = approveAndSpeak;
$("btnListen").onclick = toggleListen;
$("btnEnd").onclick = askEndPanel;
$("btnEndSave").onclick = () => endPanel(true);
$("btnEndNoSave").onclick = () => endPanel(false);
$("btnEndCancel").onclick = () => { $("endConfirm").hidden = true; };
$("btnExport").onclick = exportMarkdown;
$("btnCheckInput").onclick = checkInput;
$("btnTestPlayback").onclick = testPlayback;
$("btnIntro").onclick = playIntroduction;
$("inputDevice").onchange = () => recorder.stream && checkInput();
$("provider").onchange = () => { fillModels(); renderServices(); saveSettings(); };
for (const id of ["model", "voice"]) $(id).onchange = () => { renderServices(); saveSettings(); };
for (const id of PERSIST) { $(id).addEventListener("change", saveSettings); $(id).addEventListener("input", saveSettings); }
for (const id of ["title", "topic"]) $(id).addEventListener("input", renderPanelInfo);

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") return stopAll();
  // T = "Your turn", unless the operator is typing in a field.
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? "");
  if (!typing && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "t" && !$("btnTurn").disabled) runCommand("TURN");
});
window.addEventListener("beforeunload", (e) => { if (journal.length) e.preventDefault(); });

function isListening() { return recorder.active && !recorder.paused && !recorder.suppressed; }

function renderClock() {
  const s = Math.floor(listenedMs / 1000);
  $("clock").textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  $("clock").classList.toggle("running", isListening());
}

setInterval(() => {
  const now = Date.now();
  if (isListening()) listenedMs += now - lastTick;
  lastTick = now;
  renderClock();
}, 500);

setState("idle");
renderPresets();
renderPanelInfo();
loadConfig().then(renderPanelInfo).catch((e) => banner(`Could not load configuration: ${e.message}`));
