import { generateText } from "ai";
import type { AiApp } from "@/db/schema";
import { resolveModel } from "./resolve";
import type { UsageScope } from "./usage";

export type TitleContext = { userId: string; conversationId: string; botId?: string | null; usage?: UsageScope; abortSignal?: AbortSignal };

export const TITLE_TIMEOUT_MS = 5_000;

/** These kinds send the request unchanged, so a reasoning model there can spend the small title budget before answering. */
const UNADJUSTED_KINDS = ["openai-compatible", "openrouter"];
const REASONING_RETRY_TOKENS = 1024;

const cleanTitle = (text: string) => text.replace(/^["'\s#*]+|["'\s.]+$/g, "").slice(0, 80);

export async function generateTitle(app: AiApp, userText: string, ctx: TitleContext): Promise<string> {
  const { abortSignal, ...context } = ctx;
  const timeout = new AbortController();
  const signal = abortSignal ? AbortSignal.any([abortSignal, timeout.signal]) : timeout.signal;
  const timer = setTimeout(() => timeout.abort(new Error("Title generation timed out")), TITLE_TIMEOUT_MS);
  let onAbort: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    // Bound resolution too, and stop waiting even if a provider ignores cancellation. The caller already
    // falls back to the user's text; optional title generation must not hold a completed reply open.
    return await Promise.race([aborted, (async () => {
      const { model } = await resolveModel(app, { purpose: "title", ...context });
      signal.throwIfAborted();
      const generate = (maxOutputTokens: number) => generateText({
        model,
        instructions:
          "Write a short title (max 6 words) for a chat that starts with the user's message below. Reply with the title only — no quotes or punctuation at the end.",
        prompt: userText.slice(0, 2000),
        maxOutputTokens,
        temperature: 0.3,
        abortSignal: signal,
        maxRetries: 0,
      });
      const first = await generate(30);
      let title = cleanTitle(first.text);
      if (!title && first.finishReason === "length" && UNADJUSTED_KINDS.includes(app.provider)) {
        signal.throwIfAborted();
        title = cleanTitle((await generate(REASONING_RETRY_TOKENS)).text);
      }
      return title || userText.slice(0, 60).trim() || "New chat";
    })()]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
