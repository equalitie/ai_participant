"use strict";
// Stage window: full-screen talking head for the projector. The operator dashboard (same browser)
// sends speech as PCM16 16 kHz over a BroadcastChannel; this window forwards it to Simli and
// plays the avatar's video and voice. Raw Simli P2P protocol, no SDK or bundler needed.

const $ = (id) => document.getElementById(id);
const ch = new BroadcastChannel("ai-participant-stage");
const SIMLI_WS = "wss://api.simli.ai/compose/webrtc/p2p";
const CHUNK_BYTES = 6000; // ~0.19 s of PCM16 16 kHz
const BYTES_PER_SEC = 32000;
const RETRY_DELAYS = [2000, 5000, 10000, 30000];

let cfg = { faceId: "", sinkId: "", captions: false };
let ws = null, pc = null, live = false, detail = "Not started", attempt = 0, retryTimer = null, connecting = false;
let playing = null; // { id, sentAt, duration, timer, spoke }

function report(level, msg) {
  fetch("/api/log", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ level, msg: `[stage] ${msg}` }) }).catch(() => {});
}

function setStatus(isLive, text) {
  live = isLive;
  detail = text;
  $("status").textContent = text;
  // The projector shows only the logo; error details go to the dashboard pill and the log.
  $("placeholderText").textContent = document.body.dataset.started === "1" ? "" : text;
  document.body.dataset.live = isLive ? "1" : "0";
  $("video").style.visibility = isLive ? "visible" : "hidden";
  broadcastStatus();
}
function broadcastStatus() { ch.postMessage({ type: "status", live, detail, faceId: cfg.faceId }); }
setInterval(broadcastStatus, 2000);

// ---------- Simli session ----------
async function connect() {
  if (connecting) return;
  connecting = true;
  clearTimeout(retryTimer);
  retryTimer = null;
  teardown();
  setStatus(false, "Connecting the avatar…");
  try {
    const r = await fetch("/api/avatar/session", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ faceId: cfg.faceId }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error ?? r.statusText);

    pc = new RTCPeerConnection({ iceServers: body.iceServers });
    pc.addTransceiver("audio", { direction: "recvonly" });
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addEventListener("track", (e) => { (e.track.kind === "video" ? $("video") : $("audio")).srcObject = e.streams[0]; });
    pc.addEventListener("connectionstatechange", () => {
      if (pc && (pc.connectionState === "failed" || pc.connectionState === "disconnected")) lost(`WebRTC ${pc.connectionState}`);
    });

    ws = new WebSocket(`${SIMLI_WS}?session_token=${encodeURIComponent(body.session_token)}&enableSFU=true`);
    ws.binaryType = "arraybuffer";
    const opened = new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("WebSocket failed")); });
    ws.onmessage = (e) => onMessage(e.data);
    ws.onclose = () => lost("connection closed");

    await pc.setLocalDescription(await pc.createOffer());
    await iceGathered(pc);
    await opened;
    ws.send(JSON.stringify({ type: pc.localDescription.type, sdp: pc.localDescription.sdp }));
  } catch (e) {
    lost(e.message);
  } finally {
    connecting = false;
  }
}

// Simli does not accept trickled candidates: wait for gathering to finish (or go quiet).
function iceGathered(conn) {
  return new Promise((resolve) => {
    if (conn.iceGatheringState === "complete") return resolve();
    let quiet = setTimeout(resolve, 3000);
    conn.addEventListener("icecandidate", (e) => {
      clearTimeout(quiet);
      if (!e.candidate) return resolve();
      quiet = setTimeout(resolve, 250);
    });
  });
}

function onMessage(data) {
  if (typeof data !== "string") return;
  if (data.startsWith("{")) {
    let j; try { j = JSON.parse(data); } catch { return; }
    if (j.type === "answer") pc?.setRemoteDescription(j).catch((e) => lost(`SDP: ${e.message}`));
    return;
  }
  if (data === "START") {
    attempt = 0;
    setStatus(true, "Avatar live");
    report("info", `avatar live, face ${cfg.faceId || "default"}`);
  } else if (data === "SPEAK") {
    if (playing && !playing.spoke) report("info", `avatar started speaking after ${((Date.now() - playing.sentAt) / 1000).toFixed(1)}s`);
    document.body.dataset.speaking = "1";
    if (playing) playing.spoke = true;
  } else if (data === "SILENT") {
    document.body.dataset.speaking = "0";
    // handleSilence may report short pauses inside a sentence; only finish near the expected end.
    if (playing?.spoke && Date.now() >= playing.sentAt + playing.duration - 500) finish("ended");
  } else if (data === "ACK") {
    // ignore
  } else if (/^(ERROR|RATE|CLOSING|STOP)/.test(data)) {
    report(data.startsWith("CLOSING") || data === "STOP" ? "warn" : "error", `Simli: ${data}`);
    if (data === "STOP" || data.startsWith("ERROR") || data.startsWith("RATE")) lost(data);
  } else if (data.startsWith("WARNING")) {
    report("warn", `Simli: ${data}`);
  }
}

function teardown() {
  const w = ws, p = pc;
  ws = pc = null;
  if (w) { w.onclose = w.onmessage = w.onerror = null; try { w.close(); } catch {} }
  if (p) { try { p.close(); } catch {} }
  $("video").srcObject = null;
  $("audio").srcObject = null;
}

function lost(reason) {
  if (retryTimer) return; // a reconnect is already scheduled
  teardown();
  finish("error");
  const delay = RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)];
  attempt++;
  report("warn", `avatar disconnected (${reason}); reconnecting in ${delay / 1000}s`);
  setStatus(false, `Avatar disconnected (${reason}). Reconnecting…`);
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { retryTimer = null; connect(); }, delay);
}

// ---------- Speech ----------
function speak({ id, pcm, text }) {
  report("info", `speak received: ${(pcm.byteLength / BYTES_PER_SEC).toFixed(1)}s audio, live=${live}, ws=${ws?.readyState}`);
  if (!live || !ws || ws.readyState !== WebSocket.OPEN) {
    ch.postMessage({ type: "done", id, result: "unavailable" });
    return;
  }
  if (playing) { ws.send("SKIP"); finish("stopped"); }
  const bytes = new Uint8Array(pcm);
  const duration = (bytes.length / BYTES_PER_SEC) * 1000;
  playing = { id, sentAt: Date.now(), duration, spoke: false };
  // Fallback end in case SILENT never arrives.
  playing.timer = setTimeout(() => finish("ended"), duration + 3000);
  for (let i = 0; i < bytes.length; i += CHUNK_BYTES) ws.send(bytes.subarray(i, i + CHUNK_BYTES));
  $("captions").innerHTML = "";
  if (cfg.captions && text) {
    const s = document.createElement("span");
    s.textContent = text;
    $("captions").append(s);
  }
}

function stop() {
  if (!playing) return;
  if (ws?.readyState === WebSocket.OPEN) ws.send("SKIP");
  finish("stopped");
}

function finish(result) {
  if (!playing) return;
  const p = playing;
  playing = null;
  clearTimeout(p.timer);
  report(p.spoke || result === "stopped" ? "info" : "warn", `speech finished: ${result}${p.spoke ? "" : " (Simli never reported SPEAK)"}`);
  $("captions").innerHTML = "";
  ch.postMessage({ type: "done", id: p.id, result, played: Math.min(Date.now() - p.sentAt, p.duration) / 1000, of: p.duration / 1000 });
}

// ---------- Dashboard messages ----------
async function applyConfig(next) {
  const faceChanged = next.faceId !== undefined && next.faceId !== cfg.faceId;
  cfg = { ...cfg, ...next };
  const audio = $("audio");
  if (typeof audio.setSinkId === "function") {
    try { await audio.setSinkId(cfg.sinkId || ""); } catch (e) { report("warn", `setSinkId: ${e.message}`); }
  }
  if (faceChanged && document.body.dataset.started === "1") connect();
}

ch.onmessage = (e) => {
  const m = e.data;
  if (m.type === "config") applyConfig(m.config);
  else if (m.type === "speak") speak(m);
  else if (m.type === "stop") stop();
  else if (m.type === "ping") broadcastStatus();
};

$("btnStart").onclick = () => {
  document.body.dataset.started = "1";
  $("audio").play().catch(() => {});
  connect();
};

// Double-click toggles full screen (for the projector).
document.addEventListener("dblclick", () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
});

window.addEventListener("beforeunload", () => { teardown(); live = false; broadcastStatus(); });
ch.postMessage({ type: "hello" }); // ask the dashboard for face / output device / captions
setStatus(false, "Click to start the avatar");
