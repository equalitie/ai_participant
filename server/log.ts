import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Operational log: errors and events from server and dashboard, one line each, in logs/app.log.
// Never pass transcripts, prompts or AI responses here — only error messages and event names.
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "logs");
mkdirSync(dir, { recursive: true });
export const logFile = path.join(dir, "app.log");

export function logEvent(level: "info" | "warn" | "error", source: string, msg: string) {
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${source}] ${msg.replace(/\s+/g, " ").slice(0, 1000)}`;
  (level === "error" ? console.error : console.log)(line);
  try { appendFileSync(logFile, line + "\n"); } catch { /* logging must never break the app */ }
}
