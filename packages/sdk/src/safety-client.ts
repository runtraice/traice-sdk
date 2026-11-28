/**
 * Safety checks in the SDK (enforcement protocol 6, ADR 0033). Every matching
 * SAFETY_CHECK rule runs before the other rules: personal data, secrets and
 * prompt-injection checks locally, then moderation through a function the
 * application passes in, or OpenAI's moderation endpoint with a key it
 * configures. The text never goes to trAIce; trAIce gets only the outcome and
 * finding counts.
 */
import type { EnforcementRule } from "./enforcement";
import { matchSafetyRules, moderationInput, moderationResult, runLocalSafetyChecks, type SafetyResult } from "./safety";
import type { SafetyBodyShape } from "./safety-bodies";

export type { SafetyBodyShape } from "./safety-bodies";

/**
 * Your moderation call. Return OpenAI's moderation response shape
 * (`{ results: [{ categories: { violence: true, ... } }] }`, one result per
 * input text), or null when the call failed. Stop when `signal` aborts: the
 * rule's time limit then applies its `onError` choice.
 */
export type SafetyModerator = (input: string[], options: { signal: AbortSignal }) => Promise<unknown>;

export interface SafetyConfig {
  /** Used for moderation rules. Takes precedence over `openaiApiKey`. */
  moderate?: SafetyModerator;
  /** An OpenAI key the SDK uses to call OpenAI's moderation endpoint itself. It is never sent to trAIce. */
  openaiApiKey?: string;
  /** The OpenAI API base URL for that call. Default: https://api.openai.com/v1. */
  openaiBaseUrl?: string;
}

export const MODERATION_MODEL = "omni-moderation-latest";

export type SafetyRun<T> = {
  /** The request to send on: redacted by every active redact rule that found something. */
  body: T;
  /** One entry per rule that found something, in the order they ran. */
  results: SafetyResult[];
  /** The active rule that blocks the call, if any. */
  blockedBy: SafetyResult | null;
  /** True when safety rules matched but the request shape is one the checks cannot read. */
  uninspected: boolean;
};

type RequestLike = { model?: unknown; messages?: unknown; input?: unknown; system?: unknown };

/**
 * Which request shape the checks read. OpenAI chat and Anthropic messages
 * requests carry `messages` (Anthropic's when the provider is Anthropic or a
 * top-level `system` is present); OpenAI Responses and embeddings requests
 * carry `input`. Other shapes return null and are not inspected; pass
 * `safetyShape` in the request context to name the shape yourself.
 */
export function safetyShapeFor(request: RequestLike, provider?: string): SafetyBodyShape | null {
  if (Array.isArray(request.messages)) {
    return provider === "anthropic" || (request.system !== undefined && provider !== "openai")
      ? "anthropic_messages"
      : "openai_chat";
  }
  if (request.input !== undefined) {
    return typeof request.model === "string" && /embedding/i.test(request.model)
      ? "openai_embeddings"
      : "openai_responses";
  }
  return null;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** One moderation call; null when it fails, times out or answers with an error. */
export async function callModeration(
  config: SafetyConfig | undefined,
  input: string[],
  timeoutMs: number,
  fetchImpl: Fetch = fetch,
): Promise<unknown> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    if (config?.moderate) {
      const answer = await Promise.race([
        config.moderate(input, { signal }),
        new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true })),
      ]);
      return answer ?? null;
    }
    if (!config?.openaiApiKey) return null;
    const base = (config.openaiBaseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    const response = await fetchImpl(`${base}/moderations`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.openaiApiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: MODERATION_MODEL, input }),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

export async function applySafetyChecks<T>(input: {
  rules: readonly EnforcementRule[];
  body: T;
  model: string;
  feature: string | undefined;
  shape: SafetyBodyShape | null;
  moderation: SafetyConfig | undefined;
  fetchImpl?: Fetch;
}): Promise<SafetyRun<T>> {
  const matches = matchSafetyRules({ model: input.model, feature: input.feature ?? null }, [...input.rules]);
  if (matches.length === 0) return { body: input.body, results: [], blockedBy: null, uninspected: false };
  if (!input.shape) return { body: input.body, results: [], blockedBy: null, uninspected: true };
  const shape = input.shape;
  const local = runLocalSafetyChecks(input.body, shape, matches);
  if (local.blockedBy) return { ...local, uninspected: false };

  const results = [...local.results];
  for (const match of matches) {
    if (match.check !== "moderation" || !match.moderation) continue;
    const texts = moderationInput(local.body, shape, match);
    if (texts.length === 0) continue;
    const answer = await callModeration(input.moderation, texts, match.moderation.timeoutMs, input.fetchImpl);
    const result = moderationResult(match, answer as Parameters<typeof moderationResult>[1]);
    if (!result) continue;
    results.push(result);
    if (result.mode === "active" && result.outcome === "blocked") {
      return { body: local.body, results, blockedBy: result, uninspected: false };
    }
  }
  return { body: local.body, results, blockedBy: null, uninspected: false };
}

/** What a decision about one safety result says: never text, only the outcome and finding counts. */
export function safetyDecisionBody(result: SafetyResult, requestedModel: string): Record<string, unknown> {
  return {
    ruleId: result.ruleId,
    action: "SAFETY_CHECK",
    mode: result.mode,
    requestedModel,
    safetyOutcome: result.outcome,
    findings: result.findings,
    protocolVersion: 6,
  };
}
