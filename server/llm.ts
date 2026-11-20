import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { config, type Provider } from "./config.js";

const anthropic = config.anthropicKey ? new Anthropic({ apiKey: config.anthropicKey }) : null;
export const openai = config.openaiKey ? new OpenAI({ apiKey: config.openaiKey }) : null;

export interface StreamHandlers {
  onDelta: (text: string) => void;
  signal: AbortSignal;
}

export class RefusalError extends Error {}

/** Streams one short text response. Resolves with the full text. */
export async function streamResponse(
  provider: Provider,
  model: string,
  system: string,
  user: string,
  h: StreamHandlers,
): Promise<string> {
  if (provider === "anthropic") return streamClaude(model, system, user, h);
  return streamOpenAI(model, system, user, h);
}

async function streamClaude(model: string, system: string, user: string, h: StreamHandlers) {
  if (!anthropic) throw new Error("Anthropic is not configured");
  const stream = anthropic.beta.messages.stream(
    {
      model,
      // Includes thinking tokens; the spoken answer itself is short.
      max_tokens: 4000,
      output_config: { effort: config.anthropicEffort },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system,
      messages: [{ role: "user", content: user }],
    },
    { signal: h.signal },
  );
  let text = "";
  for await (const event of stream) {
    if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      text += event.delta.text;
      h.onDelta(event.delta.text);
    }
  }
  const final = await stream.finalMessage();
  if (final.stop_reason === "refusal") throw new RefusalError("The model declined to answer");
  return text;
}

async function streamOpenAI(model: string, system: string, user: string, h: StreamHandlers) {
  if (!openai) throw new Error("OpenAI is not configured");
  const stream = await openai.responses.create(
    {
      model,
      instructions: system,
      input: [{ role: "user", content: user }],
      reasoning: { effort: config.openaiReasoningEffort },
      stream: true,
    },
    { signal: h.signal },
  );
  let text = "";
  for await (const event of stream) {
    if (event.type === "response.output_text.delta") {
      text += event.delta;
      h.onDelta(event.delta);
    } else if (event.type === "error") {
      throw new Error(event.message);
    }
  }
  return text;
}
