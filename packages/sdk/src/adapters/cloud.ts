import { CostAdapter, CostEvent, EventMetadata } from "../types";
import { calculateCost } from "../pricing";
import {
  LOAD_BALANCE_MAX_COOLDOWN_MS,
  LOAD_BALANCE_MAX_KEYS,
  LOAD_BALANCE_MIN_COOLDOWN_MS,
  assignRollout,
  decide,
  loadBalanceParams,
  matchLoadBalanceRule,
  matchRateLimitRules,
  matchStrictCaps,
  pickLoadBalanceKey,
  type EnforcementRollout,
  type EnforcementRule,
  type LoadBalanceKey,
  type LoadBalanceMatch,
  type RateLimitMatch,
  type RolloutAssignment,
  type StrictCapEntry,
  type StrictCapMatch,
} from "../enforcement";
import * as crypto from "crypto";
import { DurableCloudOutbox, type DurableQueuedCostEvent } from "./cloud-outbox";
import type { CapturedRequest } from "../request-capture";
import { SHARED_EXACT_CACHE_KEY_VERSION, sharedExactCacheKey } from "../shared-cache";
import {
  applySafetyChecks,
  safetyDecisionBody,
  safetyShapeFor,
  type SafetyBodyShape,
  type SafetyConfig,
} from "../safety-client";
import {
  applyCollectionPolicy,
  contentAllowed,
  outcomeSignalsOffEverywhere,
  parseCollectionPolicy,
} from "../collection";
import type { CollectionPolicy } from "../collection";
import { normalizeCallId, toOutcomePayload, type OutcomePayload, type ReportOutcomeInput } from "../outcomes";

export interface CloudAdapterConfig {
  apiKey: string;
  endpoint?: string;
  batchSize?: number;
  flushIntervalMs?: number;
  /** Maximum events retained in memory. The oldest event is dropped when full. Default: 1000. */
  maxQueueSize?: number;
  /** Per-request delivery timeout. Default: 10000. */
  requestTimeoutMs?: number;
  /** Attempts per delivery before the batch returns to the queue. Default: 4. */
  maxDeliveryAttempts?: number;
  /** Maximum retry delay, including server rate-limit guidance. Default: 60000. */
  maxRetryDelayMs?: number;
  /** Send prompt and output samples. Disabled by default. */
  captureContent?: boolean;
  /** Optional NDJSON path for a restart-safe delivery queue. */
  durableQueuePath?: string;
  /** Receives successful backend acknowledgement summaries. */
  onDelivery?: (summary: CloudDeliverySummary) => void;
  /** Receives background delivery failures and queue overflow errors. */
  onDeliveryError?: (error: Error) => void;
  /** Maximum number of exact responses retained by this process. Default: 1000. */
  exactCacheMaxEntries?: number;
  /** Timeout for rules and decision API calls. Default: 2000. */
  enforcementTimeoutMs?: number;
  /** Reports enforcement control-plane failures without changing fail-open behavior. */
  onEnforcementError?: (error: Error, context: EnforcementErrorContext) => void;
  /** Background refresh interval for advisory workspace budget policy. Default: 60000. */
  budgetPolicyPollIntervalMs?: number;
  /** Opt-in process-local semantic cache. No prompt content is sent to trAIce. */
  semanticCache?: SemanticCacheConfig;
  /**
   * How safety-check rules with a moderation check call a moderation endpoint
   * (enforcement protocol 6): your own function, or OpenAI with your key.
   * Without either, a moderation rule's `onError` choice applies to every call.
   * Personal data, secrets and prompt-injection checks need no configuration.
   */
  safety?: SafetyConfig;
}

export interface SemanticCacheConfig {
  /** Produce an embedding with infrastructure and credentials controlled by the consuming application. */
  embed: (text: string) => Promise<readonly number[]>;
  /** Maximum semantic responses retained by this process. Default: 250. */
  maxEntries?: number;
  /** Hard embedding latency budget before the request fails open. Default: 1000. */
  timeoutMs?: number;
  /**
   * Name of the embedding model `embed` uses, for example `text-embedding-3-small`.
   * Needed for the shared semantic cache: answers are shared only between
   * instances that embed with the same model. Without it the cache stays local.
   */
  embeddingModel?: string;
}

export interface ExactCacheRequest {
  model: string;
  messages?: unknown;
  [parameter: string]: unknown;
}

export interface ExactCacheContext {
  feature?: string;
  userId?: string;
  retryCount?: number;
  /** Optional current-period budget utilization overrides, expressed as fractions from 0 to 1. */
  budgetPct?: Partial<Record<"workspace" | "feature" | "user", number>>;
  /** Provider override for custom response shapes and authoritative cost calculation. */
  provider?: CostEvent["provider"];
  /** Explicit per-call bypass. */
  bypass?: boolean;
  /** A `true`/`1` x-traice-cache-bypass header bypasses lookup and storage. */
  headers?: Headers | Record<string, string | string[] | undefined>;
  /** Optional text passed to the customer-supplied semantic embedder instead of the normalized request. */
  semanticCacheText?: string;
  /** Stable, non-secret cohort key such as a tenant or account ID. Omit for per-request assignment. */
  rolloutKey?: string;
  /**
   * The request shape safety checks read, when the SDK cannot tell from the request:
   * `openai_chat`, `anthropic_messages`, `openai_responses` or `openai_embeddings`.
   */
  safetyShape?: SafetyBodyShape;
}

export type RequestEnforcementContext = ExactCacheContext;

/**
 * Passed to `providerCall` as an optional second argument. When a fallback
 * rule sets `timeoutMs`, `signal` aborts at that deadline; forward it to the
 * provider client (for example `{ signal }` as request options) so the
 * abandoned call stops instead of finishing in the background.
 */
export interface ProviderCallOptions {
  signal?: AbortSignal;
  /**
   * Set when an active load-balancing rule applies: the alias of the provider
   * key to use for this call, one of the aliases the rule names. Your callback
   * maps the alias to its own client or API key; trAIce never sees keys. It is
   * undefined when no load-balancing rule applies, including a rule in
   * preview, so keep a default client.
   */
  keyAlias?: string;
}

/** A Bedrock request names its model as `modelId` (a model ID, inference profile ID, or ARN). */
export interface BedrockModelRequest {
  modelId: string;
  [parameter: string]: unknown;
}

export type EnforcementErrorContext = {
  operation:
    | "rules_refresh"
    | "policy_refresh"
    | "decision_post"
    | "shared_cache_lookup"
    | "shared_cache_store"
    | "shared_semantic_cache_lookup"
    | "shared_semantic_cache_store"
    | "rate_limit_acquire"
    | "rate_limit_usage"
    | "strict_cap_check"
    | "load_balance"
    | "safety_check";
  status?: number;
};

export type EnforcementStats = {
  ruleRefreshes: number;
  ruleRefreshFailures: number;
  decisionPosts: number;
  decisionPostFailures: number;
  failOpenRequests: number;
  policyRefreshes: number;
  policyRefreshFailures: number;
  policyChecks: number;
  policyFailOpenChecks: number;
  policyDowngradeRecommendations: number;
  policyBlocks: number;
};

export type BudgetPolicyContext = {
  feature?: string;
  userId?: string;
};

export type BudgetPolicyMatch = {
  scope: "WORKSPACE" | "FEATURE" | "USER";
  scopeValue: string | null;
  utilizationPct: number;
};

export type BudgetAdvice = {
  available: boolean;
  shouldDowngrade: boolean;
  isBlocked: boolean;
  maxUtilizationPct: number | null;
  reason: "policy_unavailable" | "within_budget" | "approaching_limit" | "budget_exceeded";
  matches: BudgetPolicyMatch[];
};

export type BlockingRuleAction = "DENY" | "CAP_RETRIES" | "RATE_LIMIT" | "SAFETY_CHECK";
export type ModelRuleAction = "SWAP" | "DOWNGRADE" | "FALLBACK" | "ROUTE";

export interface EnforcementEvidence {
  experimentId: string;
  feature: string;
  sourceModel: string;
  candidateModel: string;
  equivalencePct: number;
  sampleCount: number;
}

/** A structured refusal produced by an active deny or retry-cap rule. */
export class TraiceEnforcementError extends Error {
  readonly code = "TRAICE_REQUEST_BLOCKED";

  constructor(
    readonly action: BlockingRuleAction,
    readonly ruleId: string,
    readonly ruleName: string,
    readonly requestedModel: string,
    readonly reason: Record<string, unknown>,
    /** Rate-limit refusals only: how long until a request can fit again. */
    readonly retryAfterMs?: number,
    message?: string,
  ) {
    super(
      message ??
        (action === "DENY"
          ? `Request denied by trAIce rule: ${ruleName}`
          : action === "RATE_LIMIT"
            ? `Rate limit reached: ${ruleName}`
            : action === "SAFETY_CHECK"
              ? `Request blocked by trAIce safety check: ${ruleName}`
              : `Retry cap reached: ${ruleName}`),
    );
    this.name = "TraiceEnforcementError";
  }

  toJSON(): Record<string, unknown> {
    return {
      error: "traice_request_blocked",
      code: this.code,
      action: this.action,
      ruleId: this.ruleId,
      ruleName: this.ruleName,
      requestedModel: this.requestedModel,
      reason: this.reason,
      ...(this.retryAfterMs != null ? { retryAfterMs: this.retryAfterMs } : {}),
    };
  }
}

/** Process-local counts for safety-check rules (enforcement protocol v6). */
export interface SafetyStats {
  /** Requests where at least one safety rule found something. */
  checked: number;
  /** Requests an active rule redacted, blocked or flagged. */
  redacted: number;
  blocked: number;
  flagged: number;
  /** Requests safety rules matched whose shape the checks cannot read (pass `safetyShape`). */
  uninspected: number;
}

/** Process-local counts for rate-limit rules (enforcement protocol v3). */
export interface RateLimitStats {
  /** Requests trAIce counted against at least one rate-limit rule. */
  acquired: number;
  /** Requests refused by trAIce. */
  refused: number;
  /** Requests refused locally while waiting out an earlier refusal's retry time. */
  refusedLocally: number;
  /** Requests a rule in target verification would have refused. */
  shadowLimited: number;
  /** Requests let through because trAIce did not answer in time or failed. */
  failOpen: number;
  /** Token usage reports sent after calls. */
  usageReports: number;
}

type RateLimitSettings = { version: "rate-limit-v1"; timeoutMs: number };

/** Process-local counts for strict budget caps (enforcement protocol v4). */
export interface StrictCapStats {
  /** Calls trAIce checked against at least one strict cap. */
  checked: number;
  /** Calls trAIce refused because their estimated cost would pass an active strict cap. */
  refused: number;
  /** Checks trAIce did not answer in time, failed, or answered with an error. */
  unavailable: number;
  /** Calls blocked while trAIce was unavailable, because a matching active cap says `onUnavailable: "block"`. */
  blockedUnavailable: number;
  /** Strict caps in preview that would have refused a call. */
  shadowRefused: number;
}

type StrictCapSettings = { version: "strict-cap-v1"; timeoutMs: number; caps: StrictCapEntry[] };

/** `POST /api/v1/budget-caps/acquire` answers every check with 200 and `allowed`. */
type StrictCapCheckResult = { allowed: boolean; reservationIds?: unknown; refused?: unknown; shadowRefused?: unknown };

/** Reservation ids of calls trAIce let through under a strict cap, until the call's event is written. */
type PendingCapReservation = { keys: string[]; ids: string[]; at: number };

/** Process-local counts for load-balancing rules (enforcement protocol v5). Rules in preview are not counted. */
export interface LoadBalanceStats {
  /** Calls an active load-balancing rule sent to its keys, each counted once however many keys it tried. */
  calls: number;
  /** Times a call moved to another key after the provider rate-limited the key it used. */
  switches: number;
  /** Calls the provider rate-limited on every key of the rule. */
  exhausted: number;
  /** Calls by the key alias each one ended on. */
  byAlias: Record<string, number>;
}

type LoadBalanceSettings = { version: "load-balance-v1" };

/** When each key of a load-balancing rule may be used again after a provider rate limit. */
type LoadBalanceCooling = { aliases: string; until: Record<string, number> };

/** What one load-balanced call reports, as `POST /api/v1/decisions` takes it. */
type LoadBalanceResult = {
  keyAlias: string;
  attempts: number;
  switchedFrom: string[];
  outcome?: "success" | "failed";
  errorType?: FallbackFailure;
  exhausted?: boolean;
};

const STRICT_CAP_DEFAULT_TIMEOUT_MS = 300;
/** trAIce expires a reservation after 10 minutes, so older ids are not sent back. */
const STRICT_CAP_RESERVATION_MAX_AGE_MS = 10 * 60 * 1000;
const STRICT_CAP_MAX_PENDING_RESERVATIONS = 1_000;
const STRICT_CAP_MAX_RESERVATIONS_PER_EVENT = 10;

export interface ExactCacheStats {
  hits: number;
  misses: number;
  bypasses: number;
  size: number;
  hitRate: number;
  savingsUsd: number;
  /** Hits served from the workspace's shared cache on TrAIce (counted in `hits` too). */
  sharedHits: number;
  /** Shared lookups that failed or timed out; each fell back to the provider. */
  sharedLookupFailures: number;
  /** Responses stored in the shared cache after a miss. */
  sharedStores: number;
}

/** The shared exact cache settings `GET /api/v1/rules` sends while the workspace is opted in. */
type SharedCacheSettings = { keySalt: string; timeoutMs: number; maxResponseBytes: number };

const SHARED_CACHE_DEFAULT_TIMEOUT_MS = 150;
const SHARED_CACHE_DEFAULT_MAX_RESPONSE_BYTES = 262_144;

export interface SemanticCacheStats {
  hits: number;
  misses: number;
  bypasses: number;
  embeddingFailures: number;
  size: number;
  hitRate: number;
  savingsUsd: number;
  /** Hits served from the workspace's shared semantic cache on TrAIce (counted in `hits` too). */
  sharedHits: number;
  /** Shared lookups that failed or timed out; each fell back to the provider. */
  sharedLookupFailures: number;
  /** Answers stored in the shared semantic cache after a miss. */
  sharedStores: number;
}

/** The shared semantic cache settings `GET /api/v1/rules` sends while the workspace is opted in. */
type SharedSemanticCacheSettings = { timeoutMs: number; maxResponseBytes: number; maxDimensions: number };

const SHARED_SEMANTIC_CACHE_VERSION = "shared-semantic-v1";
const SHARED_SEMANTIC_CACHE_DEFAULT_TIMEOUT_MS = 300;
const SHARED_SEMANTIC_CACHE_DEFAULT_MAX_DIMENSIONS = 4_096;

type ExactCacheEntry = {
  response: unknown;
  expiresAt: number;
  costBasis: ExactCacheCostBasis;
};

type ExactCacheCostBasis = {
  provider: CostEvent["provider"];
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  savingsUsdMicros: number;
};

type SemanticCacheEntry = {
  ruleId: string;
  requestedModel: string;
  vector: number[];
  response: unknown;
  expiresAt: number;
  costBasis: ExactCacheCostBasis;
};

type SemanticOpportunityEntry = {
  ruleId: string;
  requestedModel: string;
  vector: number[];
  matches: number;
  savingsUsdMicros: number;
  expiresAt: number;
};

type EnforcementBudgetSnapshot = {
  scope: "WORKSPACE" | "FEATURE" | "USER";
  scopeValue: string | null;
  pct: number;
};

export interface CloudCostEvent {
  source: "traice-sdk";
  externalId: string;
  ts: string;
  provider: CostEvent["provider"];
  model: string;
  feature?: string;
  userId?: string;
  tenantId?: string;
  agentId?: string;
  workflowId?: string;
  runId?: string;
  stepId?: string;
  toolName?: string;
  retryCount?: number;
  outcome?: string;
  /** Versioned, API-key-scoped HMAC of the normalized prompt. Raw prompt content is not required. */
  promptHash?: string;
  prompt?: string;
  output?: string;
  request?: CapturedRequest;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number;
  latencyMs?: number;
  status?: CostEvent["status"];
  metadata: CloudEventMetadata;
  /** Strict caps: reservation ids trAIce returned when it let this call through. */
  capReservationIds?: string[];
}

export type CloudEventMetadata = EventMetadata & {
  errorMessage?: string;
  cached?: boolean;
  promptName?: string;
  promptVersion?: string;
  sessionId?: string;
  env?: string;
  tags?: Record<string, string>;
};

export type CloudDeliverySummary = {
  accepted: number;
  deduplicated: number;
  quotaDropped: number;
  dropped: number;
  plan?: string;
};

export type CloudDeliveryStats = {
  queued: number;
  /** Outcome signals waiting to be sent (`reportOutcome`). */
  outcomesQueued: number;
  outcomesAccepted: number;
  outcomesRejected: number;
  /** Dropped because the queue was full or the workspace turned outcome signals off. */
  outcomesDropped: number;
  oldestQueuedAt: string | null;
  accepted: number;
  deduplicated: number;
  quotaDropped: number;
  rejected: number;
  queueDropped: number;
  failedBatches: number;
  retries: number;
  /**
   * Answers from the hosting platform's bot protection (a Vercel challenge)
   * instead of trAIce. The batch stays queued and is sent again.
   */
  challenged: number;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
};

type QueuedCostEvent = DurableQueuedCostEvent;

class CloudDeliveryError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "CloudDeliveryError";
  }
}

/**
 * Cloud adapter that sends cost events to the @traice/sdk cloud service.
 * Events are batched and flushed periodically for efficiency.
 *
 * @example
 * ```typescript
 * configure({
 *   adapters: ['local', 'cloud'],
 *   cloudApiKey: 'lm_live_abc123',
 * });
 * ```
 */
export class CloudAdapter implements CostAdapter {
  name = "cloud";
  private apiKey: string;
  private endpoint: string;
  private batchSize: number;
  private maxQueueSize: number;
  private requestTimeoutMs: number;
  private maxDeliveryAttempts: number;
  private maxRetryDelayMs: number;
  private captureContent: boolean;
  private durableOutbox?: DurableCloudOutbox;
  private onDelivery?: CloudAdapterConfig["onDelivery"];
  private onDeliveryError?: CloudAdapterConfig["onDeliveryError"];
  private buffer: QueuedCostEvent[] = [];
  /** Outcome signals waiting to be sent. Kept in memory only, not in the durable queue. */
  private outcomes: OutcomePayload[] = [];
  private outcomeFlush: Promise<void> | null = null;
  /** The workspace's data collection settings, from the policy poll; null until read. */
  private collection: CollectionPolicy | null = null;
  private flushPromise: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private policyTimer: ReturnType<typeof setInterval> | null = null;
  private exactCache = new Map<string, ExactCacheEntry>();
  private exactCacheMaxEntries: number;
  private semanticCache = new Map<string, SemanticCacheEntry>();
  private semanticOpportunityCache = new Map<string, SemanticOpportunityEntry>();
  private semanticCacheConfig?: SemanticCacheConfig;
  private semanticCacheMaxEntries: number;
  private semanticCacheTimeoutMs: number;
  private enforcementTimeoutMs: number;
  private onEnforcementError?: CloudAdapterConfig["onEnforcementError"];
  private rules: EnforcementRule[] = [];
  private evidence: EnforcementEvidence[] = [];
  private budgets: EnforcementBudgetSnapshot[] = [];
  private policyFetchedAt = 0;
  private policyTtlMs = 60_000;
  private policyRefresh: Promise<boolean> | null = null;
  private enforcementEnabled = true;
  private rulesFetchedAt = 0;
  private rulesTtlMs = 60_000;
  private rulesRefresh: Promise<boolean> | null = null;
  private pendingDecisions = new Set<Promise<void>>();
  private exactCacheHits = 0;
  private exactCacheMisses = 0;
  private exactCacheBypasses = 0;
  private exactCacheSavingsUsdMicros = 0;
  private sharedCache: SharedCacheSettings | null = null;
  /** Set when TrAIce says the setting changed (403 or 409); cleared by the next rules poll. */
  private sharedCacheSuspended = false;
  private sharedCacheHits = 0;
  private sharedCacheLookupFailures = 0;
  private sharedCacheStores = 0;
  private sharedSemanticCache: SharedSemanticCacheSettings | null = null;
  private rateLimit: RateLimitSettings | null = null;
  /** Local refusals after trAIce refused a request, keyed by rule and counter, until the retry time. */
  private readonly rateLimitBlockedUntil = new Map<
    string,
    { until: number; ruleName: string; reason: Record<string, unknown> }
  >();
  private rateLimitStats: RateLimitStats = {
    acquired: 0,
    refused: 0,
    refusedLocally: 0,
    shadowLimited: 0,
    failOpen: 0,
    usageReports: 0,
  };
  private strictCaps: StrictCapSettings | null = null;
  /** Oldest first, so an event takes the reservation of the earliest call that matches it. */
  private pendingCapReservations: PendingCapReservation[] = [];
  private strictCapStats: StrictCapStats = {
    checked: 0,
    refused: 0,
    unavailable: 0,
    blockedUnavailable: 0,
    shadowRefused: 0,
  };
  private loadBalance: LoadBalanceSettings | null = null;
  /** Per load-balancing rule; reset when a rules refresh changes the rule's keys. */
  private readonly loadBalanceCooling = new Map<string, LoadBalanceCooling>();
  private readonly loadBalanceByAlias = new Map<string, number>();
  private loadBalanceStats = { calls: 0, switches: 0, exhausted: 0 };
  private readonly safetyConfig: SafetyConfig | undefined;
  private safetyStats: SafetyStats = { checked: 0, redacted: 0, blocked: 0, flagged: 0, uninspected: 0 };
  /** Set by a 403 or 409 from the shared semantic cache; cleared by the next rules poll. */
  private sharedSemanticCacheSuspended = false;
  private sharedSemanticCacheHits = 0;
  private sharedSemanticCacheLookupFailures = 0;
  private sharedSemanticCacheStores = 0;
  private semanticCacheHits = 0;
  private semanticCacheMisses = 0;
  private semanticCacheBypasses = 0;
  private semanticCacheEmbeddingFailures = 0;
  private semanticCacheSavingsUsdMicros = 0;
  private deliveryStats = {
    outcomesAccepted: 0,
    outcomesRejected: 0,
    outcomesDropped: 0,
    accepted: 0,
    deduplicated: 0,
    quotaDropped: 0,
    rejected: 0,
    queueDropped: 0,
    failedBatches: 0,
    retries: 0,
    challenged: 0,
    lastSuccessAt: null as string | null,
    lastErrorAt: null as string | null,
  };
  private enforcementStats: EnforcementStats = {
    ruleRefreshes: 0,
    ruleRefreshFailures: 0,
    decisionPosts: 0,
    decisionPostFailures: 0,
    failOpenRequests: 0,
    policyRefreshes: 0,
    policyRefreshFailures: 0,
    policyChecks: 0,
    policyFailOpenChecks: 0,
    policyDowngradeRecommendations: 0,
    policyBlocks: 0,
  };

  constructor(config: CloudAdapterConfig) {
    this.apiKey = config.apiKey;
    this.safetyConfig = config.safety;
    this.endpoint = config.endpoint ?? "https://runtraice.com/api/v1/events";
    this.batchSize = Math.max(1, Math.floor(config.batchSize ?? 50));
    this.maxQueueSize = Math.max(1, Math.floor(config.maxQueueSize ?? 1000));
    this.requestTimeoutMs = Math.max(100, Math.floor(config.requestTimeoutMs ?? 10_000));
    this.maxDeliveryAttempts = Math.max(1, Math.floor(config.maxDeliveryAttempts ?? 4));
    this.maxRetryDelayMs = Math.max(0, Math.floor(config.maxRetryDelayMs ?? 60_000));
    this.captureContent = config.captureContent ?? false;
    if (config.durableQueuePath) {
      this.durableOutbox = new DurableCloudOutbox(config.durableQueuePath);
      const restored = this.durableOutbox.load();
      this.buffer = restored.slice(-this.maxQueueSize);
      const restoredDropped = restored.length - this.buffer.length;
      if (restoredDropped > 0) this.deliveryStats.queueDropped += restoredDropped;
      this.durableOutbox.replaceSync(this.buffer);
    }
    this.onDelivery = config.onDelivery;
    this.onDeliveryError = config.onDeliveryError;
    this.exactCacheMaxEntries = Math.max(1, Math.floor(config.exactCacheMaxEntries ?? 1000));
    this.semanticCacheConfig = config.semanticCache;
    this.semanticCacheMaxEntries = Math.max(1, Math.floor(config.semanticCache?.maxEntries ?? 250));
    this.semanticCacheTimeoutMs = Math.max(10, Math.floor(config.semanticCache?.timeoutMs ?? 1000));
    this.enforcementTimeoutMs = Math.max(100, Math.floor(config.enforcementTimeoutMs ?? 2000));
    this.onEnforcementError = config.onEnforcementError;
    const flushMs = config.flushIntervalMs ?? 5000;
    const policyPollMs = Math.max(1000, Math.floor(config.budgetPolicyPollIntervalMs ?? 60_000));

    this.timer = setInterval(() => {
      this.flushBuffer().catch((error) => this.reportDeliveryError(asError(error)));
      this.flushOutcomes().catch((error) => this.reportDeliveryError(asError(error)));
    }, flushMs);
    if (this.timer.unref) this.timer.unref();
    this.policyTimer = setInterval(() => this.refreshPolicyInBackground(), policyPollMs);
    if (this.policyTimer.unref) this.policyTimer.unref();
  }

  async write(event: CostEvent): Promise<void> {
    const promptHash = event.prompt ? promptFingerprint(event.prompt, this.apiKey) : event.promptHash;
    // Strict caps: the event of a call trAIce let through settles that call's reservations.
    const capReservationIds =
      event.capReservationIds ??
      (event.status === "error" ? undefined : this.takeCapReservations(event.model, event.feature));
    const reservations = capReservationIds ? { capReservationIds } : {};
    // Content the workspace's settings turn off is not queued, so it is never written to the durable queue.
    const queuedEvent =
      this.captureContent && contentAllowed(this.collection, event.feature)
        ? { ...event, ...reservations, promptHash }
        : { ...event, ...reservations, promptHash, prompt: undefined, output: undefined, request: undefined };
    const queued = { event: queuedEvent, enqueuedAt: Date.now() };
    let queueOverflowed = false;
    if (this.buffer.length >= this.maxQueueSize) {
      this.buffer.shift();
      this.deliveryStats.queueDropped++;
      queueOverflowed = true;
      this.reportDeliveryError(
        new Error(`CloudAdapter queue full; dropped oldest event at ${this.maxQueueSize} events`),
      );
    }
    this.buffer.push(queued);
    if (this.durableOutbox) {
      if (queueOverflowed) await this.durableOutbox.replace(this.buffer);
      else await this.durableOutbox.append(queued);
    }
    if (this.buffer.length >= this.batchSize) {
      await this.flushBuffer();
    }
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.policyTimer) {
      clearInterval(this.policyTimer);
      this.policyTimer = null;
    }
    await this.flushBuffer();
    await this.flushOutcomes();
    if (this.policyRefresh) {
      await Promise.allSettled([this.policyRefresh]);
    }
    await Promise.allSettled(Array.from(this.pendingDecisions));
  }

  /** Process-local delivery health. Values reset when a new adapter is created. */
  getDeliveryStats(): CloudDeliveryStats {
    return {
      queued: this.buffer.length,
      oldestQueuedAt: this.buffer[0] ? new Date(this.buffer[0].enqueuedAt).toISOString() : null,
      outcomesQueued: this.outcomes.length,
      ...this.deliveryStats,
    };
  }

  /**
   * The workspace's data collection settings the adapter applies before
   * sending, or null until the policy has been read.
   */
  getCollectionPolicy(): CollectionPolicy | null {
    return this.collection ? (JSON.parse(JSON.stringify(this.collection)) as CollectionPolicy) : null;
  }

  /**
   * Report what happened after a call, a run or a session: resolved,
   * accepted, edited, escalated, retried, a thumbs up or down and others.
   * Name the call with the `callId` you passed to `meter()`. Signals are
   * queued and sent with the next flush. Returns false when the signal was
   * not queued because the workspace turned outcome signals off or the
   * queue is full. Throws a TypeError for an invalid signal.
   */
  reportOutcome(input: ReportOutcomeInput): boolean {
    const payload = toOutcomePayload(input);
    if (outcomeSignalsOffEverywhere(this.collection)) {
      this.deliveryStats.outcomesDropped++;
      return false;
    }
    if (this.outcomes.length >= this.maxQueueSize) {
      this.deliveryStats.outcomesDropped++;
      this.reportDeliveryError(new Error(`CloudAdapter outcome queue full at ${this.maxQueueSize} signals`));
      return false;
    }
    this.outcomes.push(payload);
    if (this.outcomes.length >= OUTCOME_BATCH_SIZE) {
      this.flushOutcomes().catch((error) => this.reportDeliveryError(asError(error)));
    }
    return true;
  }

  /** Fetch and cache the current rules and experiment evidence before serving traffic. */
  async warmEnforcement(): Promise<boolean> {
    return this.refreshRules();
  }

  /** Fetch and cache workspace budget policy before serving advisory checks. */
  async warmPolicy(): Promise<boolean> {
    return this.refreshPolicy();
  }

  /**
   * Read cached workspace budget advice without adding network latency.
   *
   * A cold or expired cache returns an explicitly unavailable, fail-open
   * result and starts a best-effort background refresh.
   */
  getBudgetAdvice(context: BudgetPolicyContext = {}): BudgetAdvice {
    this.enforcementStats.policyChecks++;
    if (!this.policyIsFresh()) {
      this.enforcementStats.policyFailOpenChecks++;
      this.refreshPolicyInBackground();
      return {
        available: false,
        shouldDowngrade: false,
        isBlocked: false,
        maxUtilizationPct: null,
        reason: "policy_unavailable",
        matches: [],
      };
    }

    const matches = this.matchingBudgets(context)
      .map((budget) => ({
        scope: budget.scope,
        scopeValue: budget.scopeValue,
        utilizationPct: budget.pct,
      }))
      .sort((left, right) => right.utilizationPct - left.utilizationPct);
    const maxUtilizationPct = matches[0]?.utilizationPct ?? 0;
    const isBlocked = maxUtilizationPct >= 100;
    const shouldDowngrade = maxUtilizationPct >= 80;
    if (isBlocked) this.enforcementStats.policyBlocks++;
    else if (shouldDowngrade) this.enforcementStats.policyDowngradeRecommendations++;
    return {
      available: true,
      shouldDowngrade,
      isBlocked,
      maxUtilizationPct,
      reason: isBlocked ? "budget_exceeded" : shouldDowngrade ? "approaching_limit" : "within_budget",
      matches,
    };
  }

  /** Return true when a matching cached budget is at or above 80%. */
  shouldDowngrade(context: BudgetPolicyContext = {}): boolean {
    return this.getBudgetAdvice(context).shouldDowngrade;
  }

  /** Return true when a matching cached budget is at or above 100%. */
  isBlocked(context: BudgetPolicyContext = {}): boolean {
    return this.getBudgetAdvice(context).isBlocked;
  }

  /**
   * Run an LLM request through an active exact-cache guardrail.
   *
   * Streaming requests are always passed through because provider stream
   * objects are one-shot and cannot be replayed safely from an object cache.
   * Rules, cache bookkeeping, and decision telemetry fail open. Call
   * warmEnforcement() during startup. A cold or expired rules cache never adds
   * a network read to the request path.
   */
  async enforceExactCache<T>(
    request: ExactCacheRequest,
    providerCall: () => Promise<T>,
    context: ExactCacheContext = {},
  ): Promise<T> {
    if (!this.enforcementEnabled || request.stream === true || cacheBypassed(context)) {
      this.exactCacheBypasses++;
      return providerCall();
    }

    if (!this.rulesAreFresh()) {
      this.enforcementStats.failOpenRequests++;
      this.refreshRulesInBackground();
      return providerCall();
    }
    try {
      const rule = this.matchExactCacheRule(request, context);
      if (!rule) return providerCall();
      return this.executeExactCacheRule(request, providerCall, context, rule);
    } catch {
      this.enforcementStats.failOpenRequests++;
      return providerCall();
    }
  }

  /**
   * Run a request through the currently supported in-path rule actions.
   *
   * Active exact- or semantic-cache rules may return a cached response. Active
   * deny and retry-cap rules throw a structured TraiceEnforcementError. Active
   * swap, downgrade, and route rules rewrite the model only with passing
   * experiment evidence. Active fallback rules make at most one configured
   * fallback call after a provider error. Active load-balancing rules pass the
   * provider key alias to use to `providerCall` as `options.keyAlias`. Shadow
   * rules pass through; semantic cache shadow rules may report scored
   * opportunities after the provider response. Unsupported, unavailable, or
   * malformed rules pass through.
   */
  async enforceRequest<T, R extends ExactCacheRequest>(
    request: R,
    providerCall: (effectiveRequest: R, options?: ProviderCallOptions) => Promise<T>,
    context: RequestEnforcementContext = {},
  ): Promise<T> {
    if (context.bypass || !this.enforcementEnabled || !this.rulesAreFresh()) {
      return this.enforceRules(request, providerCall, context);
    }
    // Safety checks (protocol v6) run before every other rule, so the cache key and the
    // provider call see the redacted request; a block throws before any provider call.
    request = await this.applySafety(request, context);
    // Rate limits (protocol v3) are counted by trAIce before any other rule runs.
    let limits: RateLimitMatch[] = [];
    try {
      limits = this.rateLimit
        ? matchRateLimitRules(
            { model: request.model, feature: context.feature, retryCount: context.retryCount },
            this.rules,
          )
        : [];
    } catch {
      limits = [];
    }
    if (limits.length > 0) await this.acquireRateLimits(limits, request.model, context);
    // Strict caps (protocol v4) are checked by trAIce right before each call that reaches the provider.
    let strictCaps: StrictCapMatch[] = [];
    try {
      strictCaps = this.strictCaps
        ? matchStrictCaps({ feature: context.feature, userId: context.userId }, this.strictCaps.caps)
        : [];
    } catch {
      strictCaps = [];
    }
    const capped =
      strictCaps.length > 0 ? this.withStrictCaps(providerCall, strictCaps, request.model, context) : providerCall;
    // Load balancing (protocol v5) picks a provider key for each call that reaches the provider. It sits
    // outside the strict-cap check, so a retry on another key is checked like any other provider call.
    const call = this.hasLoadBalanceRules() ? this.withLoadBalancing(capped, context) : capped;
    const response = await this.enforceRules(request, call, context);
    if (limits.some((limit) => limit.tokensPerMinute != null)) {
      this.reportRateLimitUsage(limits, response, request.model, context);
    }
    return response;
  }

  /** Process-local counts for safety-check rules. */
  getSafetyStats(): SafetyStats {
    return { ...this.safetyStats };
  }

  /**
   * Runs every matching safety-check rule on the request. Posts one decision per
   * rule that found something (outcome and finding counts, never text) and
   * returns the request to send on, redacted when an active rule redacted it.
   */
  private async applySafety<R extends ExactCacheRequest>(request: R, context: RequestEnforcementContext): Promise<R> {
    if (!this.rules.some((rule) => rule.action === "SAFETY_CHECK")) return request;
    let run;
    try {
      run = await applySafetyChecks({
        rules: this.rules,
        body: request,
        model: request.model,
        feature: context.feature,
        shape: context.safetyShape ?? safetyShapeFor(request, context.provider),
        moderation: this.safetyConfig,
      });
    } catch (error) {
      this.reportEnforcementFailure(asError(error), { operation: "safety_check" });
      return request;
    }
    if (run.uninspected) this.safetyStats.uninspected++;
    else if (run.results.length > 0 || run.blockedBy) this.safetyStats.checked++;
    for (const result of run.results) {
      if (result.mode === "active") {
        if (result.outcome === "redacted") this.safetyStats.redacted++;
        else if (result.outcome === "blocked") this.safetyStats.blocked++;
        else if (result.outcome === "flagged") this.safetyStats.flagged++;
      }
      this.trackDecision(this.postJson(this.siblingEndpoint("decisions"), safetyDecisionBody(result, request.model)));
    }
    if (run.blockedBy) {
      throw new TraiceEnforcementError("SAFETY_CHECK", run.blockedBy.ruleId, run.blockedBy.ruleName, request.model, {
        check: run.blockedBy.check,
        findings: run.blockedBy.findings,
      });
    }
    return run.body;
  }

  /** Process-local counts for rate-limit rules. */
  getRateLimitStats(): RateLimitStats {
    return { ...this.rateLimitStats };
  }

  /** Process-local counts for strict budget caps. */
  getStrictCapStats(): StrictCapStats {
    return { ...this.strictCapStats };
  }

  /** Process-local counts for load-balancing rules. */
  getLoadBalanceStats(): LoadBalanceStats {
    return { ...this.loadBalanceStats, byAlias: Object.fromEntries(this.loadBalanceByAlias) };
  }

  private hasLoadBalanceRules(): boolean {
    return this.loadBalance !== null && this.rules.some((rule) => rule.action === "LOAD_BALANCE");
  }

  /**
   * Wraps the provider call so that a call an active load-balancing rule
   * matches goes to one of the rule's provider keys, passed to the callback as
   * `keyAlias`; a rule in preview only reports the key it would use. Rules
   * match the request each call actually sends (after any swap, rollout, or
   * fallback model change), so every path that reaches the provider goes
   * through here. If the load-balancing code itself fails, the call goes to
   * the provider as if no rule matched.
   */
  private withLoadBalancing<T, R extends ExactCacheRequest>(
    providerCall: (effectiveRequest: R, options?: ProviderCallOptions) => Promise<T>,
    context: RequestEnforcementContext,
  ): (effectiveRequest: R, options?: ProviderCallOptions) => Promise<T> {
    return async (effectiveRequest, options) => {
      const plainCall = () =>
        options === undefined ? providerCall(effectiveRequest) : providerCall(effectiveRequest, options);
      let match: LoadBalanceMatch | null;
      let alias: string | null;
      try {
        match = this.loadBalance
          ? matchLoadBalanceRule(
              { model: effectiveRequest.model, feature: context.feature, retryCount: context.retryCount },
              this.rules,
            )
          : null;
        alias = match ? this.pickLoadBalanceAlias(match, []) : null;
      } catch (error) {
        this.loadBalanceFailedOpen(error);
        return plainCall();
      }
      if (!match || !alias) return plainCall();
      if (match.mode === "shadow") {
        return this.executeLoadBalanceShadow(match, alias, effectiveRequest.model, plainCall);
      }
      return this.executeLoadBalance(match, alias, effectiveRequest, providerCall, options);
    };
  }

  /**
   * Calls the provider with the picked key. After a provider rate limit the key
   * rests until the provider's Retry-After or the rule's cooldown, and with
   * `onRateLimit: "next_key"` the call moves to a key it has not tried, at most
   * once per key. Any other failure, including a refusal by trAIce, is thrown
   * as is. Reports one decision for the call, whatever the number of attempts.
   */
  private async executeLoadBalance<T, R extends ExactCacheRequest>(
    match: LoadBalanceMatch,
    firstAlias: string,
    request: R,
    providerCall: (effectiveRequest: R, options?: ProviderCallOptions) => Promise<T>,
    options: ProviderCallOptions | undefined,
  ): Promise<T> {
    const tried: string[] = [];
    const switchedFrom: string[] = [];
    let alias = firstAlias;
    for (;;) {
      tried.push(alias);
      try {
        const response = await providerCall(request, { ...options, keyAlias: alias });
        this.recordLoadBalance(match, request.model, {
          keyAlias: alias,
          attempts: tried.length,
          switchedFrom,
          outcome: "success",
        });
        return response;
      } catch (error) {
        // A refusal by trAIce (a strict cap) is not a provider rate limit and stops before the provider call.
        const refusedByTraice = error instanceof TraiceEnforcementError;
        const rateLimited = !refusedByTraice && fallbackFailure(error) === "429";
        let next: string | null = null;
        try {
          if (rateLimited) {
            this.coolLoadBalanceKey(match, alias, error);
            // A call past its deadline was already abandoned: no other attempt.
            if (match.onRateLimit === "next_key" && !options?.signal?.aborted) {
              next = this.pickLoadBalanceAlias(match, tried);
            }
          }
        } catch (failure) {
          this.loadBalanceFailedOpen(failure);
          next = null;
        }
        if (next !== null) {
          switchedFrom.push(alias);
          alias = next;
          continue;
        }
        const attempts = refusedByTraice ? tried.length - 1 : tried.length;
        if (attempts > 0) {
          let errorType = fallbackFailure(error);
          if (errorType === "error" && options?.signal?.aborted) errorType = fallbackFailure(options.signal.reason);
          this.recordLoadBalance(match, request.model, {
            keyAlias: alias,
            attempts,
            switchedFrom,
            outcome: "failed",
            errorType,
            exhausted: rateLimited && match.onRateLimit === "next_key" && tried.length >= match.keys.length,
          });
        }
        throw error;
      }
    }
  }

  /** A rule in preview: the call goes to the provider as without the rule, and trAIce learns which key it would use. */
  private async executeLoadBalanceShadow<T>(
    match: LoadBalanceMatch,
    alias: string,
    requestedModel: string,
    call: () => Promise<T>,
  ): Promise<T> {
    let refusedByTraice = false;
    try {
      return await call();
    } catch (error) {
      refusedByTraice = error instanceof TraiceEnforcementError;
      throw error;
    } finally {
      if (!refusedByTraice) {
        this.recordLoadBalance(match, requestedModel, { keyAlias: alias, attempts: 1, switchedFrom: [] });
      }
    }
  }

  private pickLoadBalanceAlias(match: LoadBalanceMatch, tried: readonly string[]): string | null {
    return pickLoadBalanceKey(match.keys, {
      random: Math.random(),
      now: Date.now(),
      coolingUntil: this.loadBalanceCooling.get(match.ruleId)?.until,
      exclude: tried,
    });
  }

  /** Rests a key the provider rate-limited until its Retry-After, or the rule's cooldown without one. */
  private coolLoadBalanceKey(match: LoadBalanceMatch, alias: string, error: unknown): void {
    const now = Date.now();
    let cooling = this.loadBalanceCooling.get(match.ruleId);
    if (!cooling) {
      // No prototype, so an alias such as "constructor" reads as not cooling.
      cooling = { aliases: loadBalanceAliases(match.keys), until: Object.create(null) as Record<string, number> };
      this.loadBalanceCooling.set(match.ruleId, cooling);
    }
    cooling.until[alias] = now + (retryAfterMs(error, now) ?? match.cooldownMs);
  }

  /** Forgets the rest times of rules that are gone or name other keys after a rules refresh. */
  private resetLoadBalanceCooling(): void {
    if (!this.loadBalance) {
      this.loadBalanceCooling.clear();
      return;
    }
    for (const [ruleId, cooling] of this.loadBalanceCooling) {
      const rule = this.rules.find((candidate) => candidate.id === ruleId && candidate.action === "LOAD_BALANCE");
      const params = rule ? loadBalanceParams(rule.actionParams) : null;
      if (!params || loadBalanceAliases(params.keys) !== cooling.aliases) this.loadBalanceCooling.delete(ruleId);
    }
  }

  /** Counts a load-balanced call and posts its decision in the background. */
  private recordLoadBalance(match: LoadBalanceMatch, requestedModel: string, result: LoadBalanceResult): void {
    try {
      if (match.mode === "active") {
        this.loadBalanceStats.calls++;
        this.loadBalanceStats.switches += result.switchedFrom.length;
        if (result.exhausted) this.loadBalanceStats.exhausted++;
        this.loadBalanceByAlias.set(result.keyAlias, (this.loadBalanceByAlias.get(result.keyAlias) ?? 0) + 1);
      }
      this.trackDecision(this.postLoadBalanceDecision(match, requestedModel, result));
    } catch (error) {
      this.reportEnforcementFailure(asError(error), { operation: "load_balance" });
    }
  }

  private loadBalanceFailedOpen(error: unknown): void {
    this.enforcementStats.failOpenRequests++;
    this.reportEnforcementFailure(asError(error), { operation: "load_balance" });
  }

  /**
   * Wraps the provider call so that trAIce checks the matching strict caps
   * immediately before each call that reaches the provider. Cache hits never
   * reach it, so they make no check. The reservation ids of an allowed call
   * are kept for its event once the provider call succeeds.
   */
  private withStrictCaps<T, R extends ExactCacheRequest>(
    providerCall: (effectiveRequest: R, options?: ProviderCallOptions) => Promise<T>,
    caps: StrictCapMatch[],
    requestedModel: string,
    context: RequestEnforcementContext,
  ): (effectiveRequest: R, options?: ProviderCallOptions) => Promise<T> {
    return async (effectiveRequest, options) => {
      const reservationIds = await this.checkStrictCaps(caps, effectiveRequest, requestedModel, context);
      // A fallback deadline that passed during the check: the call was already abandoned.
      options?.signal?.throwIfAborted();
      const response =
        options === undefined ? await providerCall(effectiveRequest) : await providerCall(effectiveRequest, options);
      if (reservationIds.length > 0) {
        this.rememberCapReservations(reservationIds, effectiveRequest.model, response, context.feature);
      }
      return response;
    };
  }

  /**
   * Asks trAIce whether a call fits the strict caps it matches, waiting at most
   * the advertised timeout. Returns the reservation ids of an allowed call.
   * Throws a DENY TraiceEnforcementError when trAIce refuses the call, or when
   * trAIce does not answer and a matching active cap blocks calls while trAIce
   * is unavailable; otherwise lets the call through.
   */
  private async checkStrictCaps(
    caps: StrictCapMatch[],
    request: ExactCacheRequest,
    requestedModel: string,
    context: RequestEnforcementContext,
  ): Promise<string[]> {
    const settings = this.strictCaps;
    if (!settings) return [];
    const inputTokens = estimateInputTokens(request);
    const maxOutputTokens = requestMaxOutputTokens(request);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), settings.timeoutMs);
    let result: StrictCapCheckResult | null = null;
    try {
      const response = await fetch(this.siblingEndpoint("budget-caps/acquire"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "X-Source": "traice-sdk",
        },
        body: JSON.stringify({
          ruleIds: caps.map((cap) => cap.ruleId),
          ...(context.feature ? { feature: context.feature } : {}),
          ...(context.userId ? { userId: context.userId } : {}),
          ...(request.model ? { model: request.model } : {}),
          ...(context.provider ? { provider: context.provider } : {}),
          ...(inputTokens != null ? { inputTokens } : {}),
          ...(maxOutputTokens != null ? { maxOutputTokens } : {}),
        }),
        signal: controller.signal,
      });
      // trAIce answers every check with 200; anything else is its own error.
      if (response.status !== 200) {
        throw Object.assign(new Error(`Strict cap check failed with HTTP ${response.status}`), {
          status: response.status,
        });
      }
      const body = (await response.json()) as { allowed?: unknown } | null;
      if (body == null || typeof body !== "object" || typeof body.allowed !== "boolean") {
        throw new Error("Strict cap check returned an unexpected response");
      }
      result = body as StrictCapCheckResult;
    } catch (error) {
      const status =
        typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : undefined;
      this.reportEnforcementFailure(asError(error), {
        operation: "strict_cap_check",
        ...(status == null ? {} : { status }),
      });
    } finally {
      clearTimeout(timeout);
    }
    if (!result) return this.strictCapsUnavailable(caps, requestedModel, context);

    this.strictCapStats.checked++;
    if (Array.isArray(result.shadowRefused)) this.strictCapStats.shadowRefused += result.shadowRefused.length;
    if (result.allowed) {
      return Array.isArray(result.reservationIds)
        ? result.reservationIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];
    }

    const refused = (result.refused ?? {}) as Record<string, unknown>;
    const cap = caps.find((candidate) => candidate.ruleId === refused.ruleId);
    if (!cap) return [];
    const ruleName = typeof refused.ruleName === "string" ? refused.ruleName : this.ruleNameFor(cap.ruleId);
    const reason: Record<string, unknown> = { type: "budget_cap", strictCap: true };
    for (const field of ["budgetId", "budgetName"] as const) {
      if (typeof refused[field] === "string") reason[field] = refused[field];
    }
    for (const field of ["limitUsd", "spentUsd", "reservedUsd", "estimateUsd"] as const) {
      const value = refused[field];
      if (typeof value === "number" && Number.isFinite(value)) reason[field] = value;
    }
    this.strictCapStats.refused++;
    this.trackDecision(this.postBlockingDecision(cap.ruleId, requestedModel, "DENY", context.retryCount, reason));
    throw new TraiceEnforcementError("DENY", cap.ruleId, ruleName, requestedModel, reason);
  }

  /**
   * trAIce could not check the call: block it if a matching active cap says
   * `onUnavailable: "block"`, otherwise let it through. Caps in preview never block.
   */
  private strictCapsUnavailable(
    caps: StrictCapMatch[],
    requestedModel: string,
    context: RequestEnforcementContext,
  ): string[] {
    this.strictCapStats.unavailable++;
    const blocking = caps.find((cap) => cap.mode === "active" && cap.onUnavailable === "block");
    if (!blocking) {
      this.enforcementStats.failOpenRequests++;
      return [];
    }
    this.strictCapStats.blockedUnavailable++;
    const ruleName = this.ruleNameFor(blocking.ruleId);
    const reason = { type: "budget_cap", strictCap: true, unavailable: true };
    this.trackDecision(this.postBlockingDecision(blocking.ruleId, requestedModel, "DENY", context.retryCount, reason));
    throw new TraiceEnforcementError(
      "DENY",
      blocking.ruleId,
      ruleName,
      requestedModel,
      reason,
      undefined,
      `Request blocked: trAIce could not confirm the budget for ${ruleName}, and this strict cap blocks calls when trAIce is unavailable`,
    );
  }

  private ruleNameFor(ruleId: string): string {
    return this.rules.find((rule) => rule.id === ruleId)?.name ?? ruleId;
  }

  /** Keeps an allowed call's reservation ids until its event is written, by model and feature. */
  private rememberCapReservations(ids: string[], model: string, response: unknown, feature?: string): void {
    const keys = [capReservationKey(model, feature)];
    // The event names the model the provider reports, which can differ from the requested one.
    const reported = (response as { model?: unknown } | null | undefined)?.model;
    if (typeof reported === "string" && reported !== model) keys.push(capReservationKey(reported, feature));
    this.dropExpiredCapReservations();
    this.pendingCapReservations.push({ keys, ids, at: Date.now() });
    if (this.pendingCapReservations.length > STRICT_CAP_MAX_PENDING_RESERVATIONS) this.pendingCapReservations.shift();
  }

  /** The oldest pending reservation ids for an event's model and feature, removed from the queue. */
  private takeCapReservations(model: string, feature?: string): string[] | undefined {
    if (this.pendingCapReservations.length === 0) return undefined;
    this.dropExpiredCapReservations();
    const key = capReservationKey(model, feature);
    const index = this.pendingCapReservations.findIndex((entry) => entry.keys.includes(key));
    if (index < 0) return undefined;
    const [entry] = this.pendingCapReservations.splice(index, 1);
    return entry.ids.slice(0, STRICT_CAP_MAX_RESERVATIONS_PER_EVENT);
  }

  private dropExpiredCapReservations(): void {
    const cutoff = Date.now() - STRICT_CAP_RESERVATION_MAX_AGE_MS;
    while (this.pendingCapReservations.length > 0 && this.pendingCapReservations[0].at <= cutoff) {
      this.pendingCapReservations.shift();
    }
  }

  /**
   * Refuses the request if an active rate-limit rule is over its limit, as
   * trAIce counts it across instances. Refuses locally, without asking, while
   * an earlier refusal's retry time runs. Lets the request through when trAIce
   * does not answer in time or fails.
   */
  private async acquireRateLimits(
    limits: RateLimitMatch[],
    requestedModel: string,
    context: RequestEnforcementContext,
  ): Promise<void> {
    const now = Date.now();
    for (const limit of limits) {
      if (limit.mode !== "active") continue;
      const key = this.rateLimitKey(limit, context);
      const blocked = this.rateLimitBlockedUntil.get(key);
      if (!blocked) continue;
      if (blocked.until <= now) {
        this.rateLimitBlockedUntil.delete(key);
        continue;
      }
      this.rateLimitStats.refusedLocally++;
      throw new TraiceEnforcementError(
        "RATE_LIMIT",
        limit.ruleId,
        blocked.ruleName,
        requestedModel,
        blocked.reason,
        blocked.until - now,
      );
    }

    const settings = this.rateLimit;
    if (!settings) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), settings.timeoutMs);
    let result: {
      allowed?: unknown;
      ruleId?: unknown;
      ruleName?: unknown;
      limit?: unknown;
      value?: unknown;
      retryAfterMs?: unknown;
      shadowLimited?: unknown;
    };
    try {
      const response = await fetch(this.siblingEndpoint("rate-limits/acquire"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "X-Source": "traice-sdk",
        },
        body: JSON.stringify({
          ruleIds: limits.map((limit) => limit.ruleId),
          ...(context.userId ? { userId: context.userId } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        this.rateLimitStats.failOpen++;
        this.enforcementStats.failOpenRequests++;
        return;
      }
      result = (await response.json()) as typeof result;
    } catch (error) {
      this.rateLimitStats.failOpen++;
      this.enforcementStats.failOpenRequests++;
      this.reportEnforcementFailure(asError(error), { operation: "rate_limit_acquire" });
      return;
    } finally {
      clearTimeout(timeout);
    }

    this.rateLimitStats.acquired++;
    if (Array.isArray(result.shadowLimited)) this.rateLimitStats.shadowLimited += result.shadowLimited.length;
    if (result.allowed !== false) return;
    const refused = limits.find((limit) => limit.ruleId === result.ruleId);
    if (!refused) return;
    const retryAfterMs =
      typeof result.retryAfterMs === "number" && Number.isFinite(result.retryAfterMs)
        ? Math.min(Math.max(result.retryAfterMs, 0), 120_000)
        : 1_000;
    const ruleName = typeof result.ruleName === "string" ? result.ruleName : refused.ruleName;
    const reason = {
      type: "rate_limit",
      limit: result.limit === "tokens" ? "tokens" : "requests",
      ...(typeof result.value === "number" ? { value: result.value } : {}),
      per: refused.per,
    };
    this.rateLimitBlockedUntil.set(this.rateLimitKey(refused, context), {
      until: Date.now() + retryAfterMs,
      ruleName,
      reason,
    });
    this.rateLimitStats.refused++;
    throw new TraiceEnforcementError("RATE_LIMIT", refused.ruleId, ruleName, requestedModel, reason, retryAfterMs);
  }

  /** Reports a finished call's tokens for rules that limit tokens per minute, in the background. */
  private reportRateLimitUsage(
    limits: RateLimitMatch[],
    response: unknown,
    model: string,
    context: RequestEnforcementContext,
  ): void {
    let tokens = 0;
    try {
      const basis = responseCostBasis(response, context.provider, model);
      tokens = basis.inputTokens + basis.outputTokens + basis.cacheReadTokens + basis.cacheWriteTokens;
    } catch {
      return;
    }
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    const ruleIds = limits.filter((limit) => limit.tokensPerMinute != null).map((limit) => limit.ruleId);
    this.trackDecision(
      fetch(this.siblingEndpoint("rate-limits/usage"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "X-Source": "traice-sdk",
        },
        body: JSON.stringify({
          ruleIds,
          ...(context.userId ? { userId: context.userId } : {}),
          tokens: Math.min(Math.round(tokens), 10_000_000),
        }),
      })
        .then(() => {
          this.rateLimitStats.usageReports++;
        })
        .catch((error: unknown) => {
          this.reportEnforcementFailure(asError(error), { operation: "rate_limit_usage" });
        }),
    );
  }

  /** The counter a request shares for a rule, as trAIce keys it for this API key. */
  private rateLimitKey(limit: RateLimitMatch, context: RequestEnforcementContext): string {
    if (limit.per === "user") return `${limit.ruleId}|user:${context.userId ?? ""}`;
    return `${limit.ruleId}|${limit.per}`;
  }

  private async enforceRules<T, R extends ExactCacheRequest>(
    request: R,
    providerCall: (effectiveRequest: R, options?: ProviderCallOptions) => Promise<T>,
    context: RequestEnforcementContext,
  ): Promise<T> {
    if (context.bypass || !this.enforcementEnabled) return providerCall(request);
    if (!this.rulesAreFresh()) {
      this.enforcementStats.failOpenRequests++;
      this.refreshRulesInBackground();
      return providerCall(request);
    }

    let decision: ReturnType<typeof decide>;
    let rule: EnforcementRule | undefined;
    try {
      decision = decide(
        { model: request.model, feature: context.feature, retryCount: context.retryCount },
        this.rules,
        this.decisionContext(request, context),
      );
      if (!decision.matched) return providerCall(request);

      rule = this.rules.find((candidate) => candidate.id === decision.ruleId);
      if (!rule) return providerCall(request);
    } catch {
      this.enforcementStats.failOpenRequests++;
      return providerCall(request);
    }

    if (decision.mode === "shadow") {
      if (
        (decision.action === "SWAP" || decision.action === "DOWNGRADE" || decision.action === "ROUTE") &&
        decision.servedModel &&
        decision.evidence?.satisfied &&
        decision.evidence.experimentId
      ) {
        this.trackDecision(
          this.postTargetVerificationDecision(
            rule,
            decision.action,
            request.model,
            decision.servedModel,
            context.feature,
            decision.evidence.experimentId,
          ),
        );
      }
      if (decision.action === "CACHE_SEMANTIC") {
        return this.executeSemanticCacheShadow(request, () => providerCall(request), context, rule);
      }
      return providerCall(request);
    }

    if (decision.action === "CACHE_EXACT") {
      return this.executeExactCacheRule(request, () => providerCall(request), context, rule);
    }

    if (decision.action === "CACHE_SEMANTIC") {
      return this.executeSemanticCacheRule(request, () => providerCall(request), context, rule);
    }

    if (decision.action === "DENY" || decision.action === "CAP_RETRIES") {
      this.trackDecision(
        this.postBlockingDecision(rule.id, request.model, decision.action, context.retryCount, decision.reason),
      );
      throw new TraiceEnforcementError(
        decision.action,
        decision.ruleId,
        decision.ruleName,
        request.model,
        decision.reason,
      );
    }

    if (decision.action === "SWAP" || decision.action === "DOWNGRADE" || decision.action === "ROUTE") {
      if (!decision.servedModel || !decision.evidence?.satisfied || !decision.evidence.experimentId) {
        return providerCall(request);
      }
      if (decision.rollout) {
        return this.executeModelRollout(
          request,
          providerCall,
          context,
          rule,
          decision.action,
          decision.servedModel,
          decision.evidence.experimentId,
          decision.rollout,
        );
      }
      const effectiveRequest = { ...request, model: decision.servedModel } as R;
      const response = await providerCall(effectiveRequest);
      const costBasis = responseCostBasis(response, context.provider, decision.servedModel);
      this.trackDecision(
        this.postModelDecision(
          rule,
          decision.action,
          request.model,
          decision.servedModel,
          context.feature,
          decision.evidence.experimentId,
          costBasis,
        ),
      );
      return response;
    }

    if (decision.action === "FALLBACK" && decision.servedModel) {
      return this.executeFallbackRule(request, providerCall, context, rule, decision.servedModel, decision.reason);
    }

    return providerCall(request);
  }

  /**
   * Run an Amazon Bedrock request (Converse, ConverseStream input, or any
   * request that names its model as `modelId`) through the same rules as
   * `enforceRequest`.
   *
   * Rules match on `modelId`, and a swap, downgrade, route, rollout, or
   * fallback rewrites `modelId` in the request passed to `providerCall`.
   * Decisions are reported for provider `aws-bedrock` unless the context
   * names another.
   *
   * ```ts
   * const response = await adapter.enforceBedrockRequest(
   *   { modelId: "us.anthropic.claude-sonnet-4-5-20250929-v1:0", messages },
   *   (input) => bedrock.send(new ConverseCommand(input)),
   *   { feature: "escalation-agent" },
   * );
   * ```
   */
  async enforceBedrockRequest<T, R extends BedrockModelRequest>(
    request: R,
    providerCall: (effectiveRequest: R, options?: ProviderCallOptions) => Promise<T>,
    context: RequestEnforcementContext = {},
  ): Promise<T> {
    const aliased = { ...request, model: request.modelId };
    return this.enforceRequest(
      aliased,
      (effective, options) => {
        const { model, ...rest } = effective;
        return providerCall({ ...rest, modelId: model } as unknown as R, options);
      },
      { provider: "aws-bedrock", ...context },
    );
  }

  /** Process-local metrics for active exact-cache rules. */
  getExactCacheStats(): ExactCacheStats {
    const attempts = this.exactCacheHits + this.exactCacheMisses;
    return {
      hits: this.exactCacheHits,
      misses: this.exactCacheMisses,
      bypasses: this.exactCacheBypasses,
      size: this.exactCache.size,
      hitRate: attempts > 0 ? this.exactCacheHits / attempts : 0,
      savingsUsd: this.exactCacheSavingsUsdMicros / 1_000_000,
      sharedHits: this.sharedCacheHits,
      sharedLookupFailures: this.sharedCacheLookupFailures,
      sharedStores: this.sharedCacheStores,
    };
  }

  /** Process-local metrics for active semantic-cache rules. */
  getSemanticCacheStats(): SemanticCacheStats {
    const attempts = this.semanticCacheHits + this.semanticCacheMisses;
    return {
      hits: this.semanticCacheHits,
      misses: this.semanticCacheMisses,
      bypasses: this.semanticCacheBypasses,
      embeddingFailures: this.semanticCacheEmbeddingFailures,
      size: this.semanticCache.size,
      hitRate: attempts > 0 ? this.semanticCacheHits / attempts : 0,
      savingsUsd: this.semanticCacheSavingsUsdMicros / 1_000_000,
      sharedHits: this.sharedSemanticCacheHits,
      sharedLookupFailures: this.sharedSemanticCacheLookupFailures,
      sharedStores: this.sharedSemanticCacheStores,
    };
  }

  /** Process-local enforcement control-plane health. */
  getEnforcementStats(): EnforcementStats {
    return { ...this.enforcementStats };
  }

  private async refreshRules(): Promise<boolean> {
    if (this.rulesFetchedAt > 0 && Date.now() - this.rulesFetchedAt < this.rulesTtlMs) return true;
    if (this.rulesRefresh) return this.rulesRefresh;

    const refresh = this.fetchRules();
    this.rulesRefresh = refresh;
    try {
      return await refresh;
    } finally {
      if (this.rulesRefresh === refresh) this.rulesRefresh = null;
    }
  }

  private async refreshPolicy(): Promise<boolean> {
    if (this.policyIsFresh()) return true;
    if (this.policyRefresh) return this.policyRefresh;

    const refresh = this.fetchPolicy();
    this.policyRefresh = refresh;
    try {
      return await refresh;
    } finally {
      if (this.policyRefresh === refresh) this.policyRefresh = null;
    }
  }

  private async fetchPolicy(): Promise<boolean> {
    this.enforcementStats.policyRefreshes++;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.enforcementTimeoutMs);
    try {
      const response = await fetch(this.siblingEndpoint("policy"), {
        headers: { Authorization: `Bearer ${this.apiKey}`, "X-Source": "traice-sdk" },
        signal: controller.signal,
      });
      if (!response.ok) {
        this.reportEnforcementFailure(new Error(`Policy refresh failed with HTTP ${response.status}`), {
          operation: "policy_refresh",
          status: response.status,
        });
        return false;
      }
      const json = (await response.json()) as { budgets?: unknown; ttlSeconds?: unknown; collection?: unknown };
      this.budgets = Array.isArray(json.budgets) ? json.budgets.filter(isEnforcementBudgetSnapshot) : [];
      // A missing or unreadable policy keeps the last one read.
      const collection = parseCollectionPolicy(json.collection);
      if (collection) this.collection = collection;
      const ttlSeconds = Number(json.ttlSeconds ?? 60);
      this.policyTtlMs = Number.isFinite(ttlSeconds) ? Math.max(1000, ttlSeconds * 1000) : 60_000;
      this.policyFetchedAt = Date.now();
      return true;
    } catch (error) {
      this.reportEnforcementFailure(asError(error), { operation: "policy_refresh" });
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async fetchRules(): Promise<boolean> {
    this.enforcementStats.ruleRefreshes++;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.enforcementTimeoutMs);
    try {
      const response = await fetch(this.siblingEndpoint("rules"), {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "X-Source": "traice-sdk",
          "X-Traice-Enforcement-Version": "6",
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        this.reportEnforcementFailure(new Error(`Rule refresh failed with HTTP ${response.status}`), {
          operation: "rules_refresh",
          status: response.status,
        });
        return false;
      }
      const json = (await response.json()) as {
        enabled?: unknown;
        rules?: unknown;
        evidence?: unknown;
        budgets?: unknown;
        ttlSeconds?: unknown;
        sharedCache?: unknown;
        sharedSemanticCache?: unknown;
        rateLimit?: unknown;
        strictCaps?: unknown;
        loadBalance?: unknown;
      };
      this.enforcementEnabled = json.enabled !== false;
      this.sharedCache = parseSharedCacheSettings(json.sharedCache);
      this.sharedCacheSuspended = false;
      this.sharedSemanticCache = parseSharedSemanticCacheSettings(json.sharedSemanticCache);
      this.sharedSemanticCacheSuspended = false;
      this.rateLimit = parseRateLimitSettings(json.rateLimit);
      this.strictCaps = parseStrictCapSettings(json.strictCaps);
      this.loadBalance = parseLoadBalanceSettings(json.loadBalance);
      this.rules = Array.isArray(json.rules) ? json.rules.filter(isCacheRule) : [];
      this.resetLoadBalanceCooling();
      this.evidence = Array.isArray(json.evidence) ? json.evidence.filter(isEnforcementEvidence) : [];
      this.budgets = Array.isArray(json.budgets) ? json.budgets.filter(isEnforcementBudgetSnapshot) : [];
      const ttlSeconds = Number(json.ttlSeconds ?? 60);
      this.rulesTtlMs = Number.isFinite(ttlSeconds) ? Math.max(1000, ttlSeconds * 1000) : 60_000;
      this.rulesFetchedAt = Date.now();
      return true;
    } catch (error) {
      this.reportEnforcementFailure(asError(error), { operation: "rules_refresh" });
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  private rulesAreFresh(): boolean {
    return this.rulesFetchedAt > 0 && Date.now() - this.rulesFetchedAt < this.rulesTtlMs;
  }

  private refreshRulesInBackground(): void {
    void this.refreshRules().catch(() => false);
  }

  private policyIsFresh(): boolean {
    return this.policyFetchedAt > 0 && Date.now() - this.policyFetchedAt < this.policyTtlMs;
  }

  private refreshPolicyInBackground(): void {
    void this.refreshPolicy().catch(() => false);
  }

  private matchingBudgets(context: BudgetPolicyContext): EnforcementBudgetSnapshot[] {
    return this.budgets.filter((budget) => {
      if (budget.scope === "WORKSPACE") return true;
      if (budget.scope === "FEATURE") return Boolean(context.feature) && budget.scopeValue === context.feature;
      return Boolean(context.userId) && budget.scopeValue === context.userId;
    });
  }

  private matchExactCacheRule(request: ExactCacheRequest, context: ExactCacheContext): EnforcementRule | undefined {
    const decision = decide(
      { model: request.model, feature: context.feature, retryCount: context.retryCount },
      this.rules,
      this.decisionContext(request, context),
    );
    if (!decision.matched || decision.mode !== "active" || decision.action !== "CACHE_EXACT") return undefined;
    return this.rules.find((rule) => rule.id === decision.ruleId);
  }

  private decisionContext(request: ExactCacheRequest, context: RequestEnforcementContext) {
    const matchingEvidence = (candidateModel: string): EnforcementEvidence | undefined =>
      this.evidence.find(
        (candidate) =>
          candidate.feature === context.feature &&
          candidate.sourceModel === request.model &&
          candidate.candidateModel === candidateModel,
      );
    return {
      budgetPct: mergeBudgetPct(this.budgetPctFor(context), context.budgetPct),
      equivalencePctFor: (candidateModel: string) => matchingEvidence(candidateModel)?.equivalencePct ?? null,
      experimentIdFor: (candidateModel: string) => matchingEvidence(candidateModel)?.experimentId ?? null,
    };
  }

  private budgetPctFor(context: RequestEnforcementContext): Partial<Record<"workspace" | "feature" | "user", number>> {
    const budgetPct: Partial<Record<"workspace" | "feature" | "user", number>> = {};
    for (const budget of this.budgets) {
      const fraction = Math.max(0, budget.pct / 100);
      if (budget.scope === "WORKSPACE") {
        budgetPct.workspace = Math.max(budgetPct.workspace ?? 0, fraction);
      } else if (budget.scope === "FEATURE" && context.feature && budget.scopeValue === context.feature) {
        budgetPct.feature = Math.max(budgetPct.feature ?? 0, fraction);
      } else if (budget.scope === "USER" && context.userId && budget.scopeValue === context.userId) {
        budgetPct.user = Math.max(budgetPct.user ?? 0, fraction);
      }
    }
    return budgetPct;
  }

  private async executeExactCacheRule<T>(
    request: ExactCacheRequest,
    providerCall: () => Promise<T>,
    context: ExactCacheContext,
    rule: EnforcementRule,
  ): Promise<T> {
    if (request.stream === true || cacheBypassed(context)) {
      this.exactCacheBypasses++;
      return providerCall();
    }

    const key = exactCacheKey(this.apiKey, rule.id, request);
    const cached = this.getExactCache(key);
    if (cached) {
      this.exactCacheHits++;
      this.exactCacheSavingsUsdMicros += cached.costBasis.savingsUsdMicros;
      this.trackDecision(this.postExactCacheDecision(rule, request.model, cached.costBasis));
      return cached.response as T;
    }

    // Shared exact cache: only for rules marked shared while the workspace is
    // opted in. The request never leaves the process; TrAIce sees only an HMAC
    // key. Any failure or timeout falls back to the provider.
    const shared = this.sharedCacheFor(rule);
    const sharedKey = shared ? sharedExactCacheKey(shared.keySalt, rule.id, request) : null;
    if (shared && sharedKey) {
      const hit = await this.lookupSharedCache(shared, rule.id, sharedKey);
      if (hit) {
        try {
          const costBasis = responseCostBasis(hit.response, context.provider ?? hit.provider, request.model);
          this.exactCacheHits++;
          this.sharedCacheHits++;
          this.exactCacheSavingsUsdMicros += costBasis.savingsUsdMicros;
          this.setExactCache(key, {
            response: hit.response,
            expiresAt: Math.min(
              Date.now() + boundedTtlSeconds(rule.actionParams.cacheTtlSec) * 1000,
              hit.expiresAt ?? Number.POSITIVE_INFINITY,
            ),
            costBasis,
          });
          this.trackDecision(this.postExactCacheDecision(rule, request.model, costBasis, "shared"));
          return hit.response as T;
        } catch {
          // A response that cannot be costed is not served from the shared cache.
        }
      }
    }

    this.exactCacheMisses++;
    this.trackDecision(this.postExactCacheMiss(rule, request.model));

    // Provider errors propagate exactly once. Cache bookkeeping must never
    // retry a customer request behind their back.
    const response = await providerCall();
    try {
      const ttlSeconds = boundedTtlSeconds(rule.actionParams.cacheTtlSec);
      const costBasis = responseCostBasis(response, context.provider, request.model);
      this.setExactCache(key, {
        response,
        expiresAt: Date.now() + ttlSeconds * 1000,
        costBasis,
      });
      // Re-check: a refused lookup suspends the shared cache for this request too.
      if (shared && sharedKey && !this.sharedCacheSuspended) {
        this.trackDecision(this.storeSharedCache(shared, rule.id, sharedKey, response, costBasis, ttlSeconds));
      }
    } catch {
      // A cache write/costing failure does not affect the provider response.
    }
    return response;
  }

  private sharedCacheFor(rule: EnforcementRule): SharedCacheSettings | null {
    if (!this.sharedCache || this.sharedCacheSuspended) return null;
    return rule.actionParams.shared === true ? this.sharedCache : null;
  }

  private async lookupSharedCache(
    shared: SharedCacheSettings,
    ruleId: string,
    key: string,
  ): Promise<{ response: unknown; provider?: CostEvent["provider"]; expiresAt?: number } | null> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), shared.timeoutMs);
    try {
      const response = await fetch(this.siblingEndpoint("cache/lookup"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          "X-Source": "traice-sdk",
        },
        body: JSON.stringify({ ruleId, key }),
        signal: controller.signal,
      });
      if (!response.ok) {
        this.handleSharedCacheRefusal(response.status);
        throw Object.assign(new Error(`Shared cache lookup failed with HTTP ${response.status}`), {
          status: response.status,
        });
      }
      const body = (await response.json()) as {
        hit?: unknown;
        response?: unknown;
        provider?: unknown;
        expiresAt?: unknown;
      };
      if (body.hit !== true || body.response === undefined || body.response === null) return null;
      const expiresAt = typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : NaN;
      return {
        response: body.response,
        ...(typeof body.provider === "string" ? { provider: body.provider as CostEvent["provider"] } : {}),
        ...(Number.isFinite(expiresAt) ? { expiresAt } : {}),
      };
    } catch (error) {
      this.sharedCacheLookupFailures++;
      this.enforcementStats.failOpenRequests++;
      const status =
        typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : undefined;
      this.reportEnforcementFailure(asError(error), {
        operation: "shared_cache_lookup",
        ...(status == null ? {} : { status }),
      });
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async storeSharedCache(
    shared: SharedCacheSettings,
    ruleId: string,
    key: string,
    response: unknown,
    costBasis: ExactCacheCostBasis,
    ttlSec: number,
  ): Promise<void> {
    let body: string;
    try {
      body = JSON.stringify({
        ruleId,
        key,
        response,
        provider: costBasis.provider,
        model: costBasis.model,
        costBasis: {
          inputTokens: costBasis.inputTokens,
          outputTokens: costBasis.outputTokens,
          cacheReadTokens: costBasis.cacheReadTokens,
          cacheWriteTokens: costBasis.cacheWriteTokens,
        },
        ttlSec,
      });
    } catch {
      return;
    }
    // Large responses stay in the local cache only; TrAIce would refuse them anyway.
    if (Buffer.byteLength(body, "utf8") > shared.maxResponseBytes + 4_096) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.enforcementTimeoutMs);
    try {
      const result = await fetch(this.siblingEndpoint("cache/store"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          "X-Source": "traice-sdk",
        },
        body,
        signal: controller.signal,
      });
      if (!result.ok) {
        this.handleSharedCacheRefusal(result.status);
        throw Object.assign(new Error(`Shared cache store failed with HTTP ${result.status}`), {
          status: result.status,
        });
      }
      this.sharedCacheStores++;
    } catch (error) {
      const status =
        typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : undefined;
      this.reportEnforcementFailure(asError(error), {
        operation: "shared_cache_store",
        ...(status == null ? {} : { status }),
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  /** 403 shared_cache_disabled or 409 rule_not_shared: the setting changed, so stop until the next rules poll. */
  private handleSharedCacheRefusal(status: number): void {
    if (status === 403 || status === 409) this.sharedCacheSuspended = true;
  }

  private async executeSemanticCacheRule<T>(
    request: ExactCacheRequest,
    providerCall: () => Promise<T>,
    context: RequestEnforcementContext,
    rule: EnforcementRule,
  ): Promise<T> {
    if (!this.semanticCacheConfig || request.stream === true || cacheBypassed(context)) {
      this.semanticCacheBypasses++;
      return providerCall();
    }

    const text = semanticCacheText(request, context);
    if (!text) {
      this.semanticCacheBypasses++;
      return providerCall();
    }
    const vector = await boundedEmbedding(this.semanticCacheConfig.embed, text, this.semanticCacheTimeoutMs);
    if (!vector) {
      this.semanticCacheEmbeddingFailures++;
      this.enforcementStats.failOpenRequests++;
      return providerCall();
    }

    const threshold = boundedSimilarityThreshold(rule.actionParams.similarityThreshold);
    const cached = this.getSemanticCache(rule.id, request.model, vector, threshold);
    if (cached.entry) {
      this.semanticCacheHits++;
      this.semanticCacheSavingsUsdMicros += cached.entry.costBasis.savingsUsdMicros;
      this.trackDecision(
        this.postSemanticCacheDecision(rule, request.model, "hit", cached.similarity, cached.entry.costBasis),
      );
      return cached.entry.response as T;
    }

    // Shared semantic cache: only for rules marked shared while the workspace is
    // opted in, and only with a named embedding model. TrAIce receives the
    // embedding, never the request text. Any failure or timeout falls back to
    // the provider.
    const shared = this.sharedSemanticCacheFor(rule, vector);
    if (shared) {
      const hit = await this.lookupSharedSemanticCache(shared, rule.id, request.model, vector);
      if (hit) {
        try {
          const costBasis = responseCostBasis(hit.response, context.provider ?? hit.provider, request.model);
          this.semanticCacheHits++;
          this.sharedSemanticCacheHits++;
          this.semanticCacheSavingsUsdMicros += costBasis.savingsUsdMicros;
          this.setSemanticCache(semanticCacheKey(this.apiKey, rule.id, request.model, text), {
            ruleId: rule.id,
            requestedModel: request.model,
            vector,
            response: hit.response,
            expiresAt: Math.min(
              Date.now() + boundedTtlSeconds(rule.actionParams.cacheTtlSec) * 1000,
              hit.expiresAt ?? Number.POSITIVE_INFINITY,
            ),
            costBasis,
          });
          this.trackDecision(
            this.postSemanticCacheDecision(rule, request.model, "hit", hit.similarity, costBasis, "active", "shared"),
          );
          return hit.response as T;
        } catch {
          // A response that cannot be costed is not served from the shared cache.
        }
      }
    }

    this.semanticCacheMisses++;
    this.trackDecision(this.postSemanticCacheDecision(rule, request.model, "miss", cached.similarity));
    const response = await providerCall();
    try {
      const ttlSeconds = boundedTtlSeconds(rule.actionParams.cacheTtlSec);
      const costBasis = responseCostBasis(response, context.provider, request.model);
      const key = semanticCacheKey(this.apiKey, rule.id, request.model, text);
      this.setSemanticCache(key, {
        ruleId: rule.id,
        requestedModel: request.model,
        vector,
        response,
        expiresAt: Date.now() + ttlSeconds * 1000,
        costBasis,
      });
      // Re-check: a refused lookup suspends the shared semantic cache for this request too.
      if (shared && !this.sharedSemanticCacheSuspended) {
        this.trackDecision(
          this.storeSharedSemanticCache(shared, rule.id, request.model, vector, response, costBasis, ttlSeconds),
        );
      }
    } catch {
      // A cache write/costing failure does not affect the provider response.
    }
    return response;
  }

  private sharedSemanticCacheFor(
    rule: EnforcementRule,
    vector: readonly number[],
  ): (SharedSemanticCacheSettings & { embeddingModel: string }) | null {
    if (!this.sharedSemanticCache || this.sharedSemanticCacheSuspended) return null;
    if (rule.actionParams.shared !== true) return null;
    const embeddingModel = this.semanticCacheConfig?.embeddingModel?.trim();
    if (!embeddingModel || vector.length > this.sharedSemanticCache.maxDimensions) return null;
    return { ...this.sharedSemanticCache, embeddingModel: embeddingModel.slice(0, 128) };
  }

  private async lookupSharedSemanticCache(
    shared: SharedSemanticCacheSettings & { embeddingModel: string },
    ruleId: string,
    requestedModel: string,
    vector: readonly number[],
  ): Promise<{
    response: unknown;
    similarity: number;
    provider?: CostEvent["provider"];
    expiresAt?: number;
  } | null> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), shared.timeoutMs);
    try {
      const response = await fetch(this.siblingEndpoint("cache/semantic/lookup"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          "X-Source": "traice-sdk",
        },
        body: JSON.stringify({ ruleId, requestedModel, embeddingModel: shared.embeddingModel, embedding: vector }),
        signal: controller.signal,
      });
      if (!response.ok) {
        this.handleSharedSemanticCacheRefusal(response.status);
        throw Object.assign(new Error(`Shared semantic cache lookup failed with HTTP ${response.status}`), {
          status: response.status,
        });
      }
      const body = (await response.json()) as {
        hit?: unknown;
        response?: unknown;
        similarity?: unknown;
        provider?: unknown;
        expiresAt?: unknown;
      };
      if (body.hit !== true || body.response === undefined || body.response === null) return null;
      const similarity = Number(body.similarity);
      if (!Number.isFinite(similarity)) return null;
      const expiresAt = typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : NaN;
      return {
        response: body.response,
        similarity,
        ...(typeof body.provider === "string" ? { provider: body.provider as CostEvent["provider"] } : {}),
        ...(Number.isFinite(expiresAt) ? { expiresAt } : {}),
      };
    } catch (error) {
      this.sharedSemanticCacheLookupFailures++;
      this.enforcementStats.failOpenRequests++;
      const status =
        typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : undefined;
      this.reportEnforcementFailure(asError(error), {
        operation: "shared_semantic_cache_lookup",
        ...(status == null ? {} : { status }),
      });
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async storeSharedSemanticCache(
    shared: SharedSemanticCacheSettings & { embeddingModel: string },
    ruleId: string,
    requestedModel: string,
    vector: readonly number[],
    response: unknown,
    costBasis: ExactCacheCostBasis,
    ttlSec: number,
  ): Promise<void> {
    let serializedResponse: string;
    let body: string;
    try {
      serializedResponse = JSON.stringify(response);
      body = JSON.stringify({
        ruleId,
        requestedModel,
        embeddingModel: shared.embeddingModel,
        embedding: vector,
        response,
        provider: costBasis.provider,
        model: costBasis.model,
        costBasis: {
          inputTokens: costBasis.inputTokens,
          outputTokens: costBasis.outputTokens,
          cacheReadTokens: costBasis.cacheReadTokens,
          cacheWriteTokens: costBasis.cacheWriteTokens,
        },
        ttlSec,
      });
    } catch {
      return;
    }
    // Large responses stay in the local cache only; TrAIce would refuse them anyway.
    if (Buffer.byteLength(serializedResponse, "utf8") > shared.maxResponseBytes) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.enforcementTimeoutMs);
    try {
      const result = await fetch(this.siblingEndpoint("cache/semantic/store"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          "X-Source": "traice-sdk",
        },
        body,
        signal: controller.signal,
      });
      if (!result.ok) {
        this.handleSharedSemanticCacheRefusal(result.status);
        throw Object.assign(new Error(`Shared semantic cache store failed with HTTP ${result.status}`), {
          status: result.status,
        });
      }
      this.sharedSemanticCacheStores++;
    } catch (error) {
      const status =
        typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : undefined;
      this.reportEnforcementFailure(asError(error), {
        operation: "shared_semantic_cache_store",
        ...(status == null ? {} : { status }),
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  /** 403 shared_cache_disabled or 409 rule_not_shared: the setting changed, so stop until the next rules poll. */
  private handleSharedSemanticCacheRefusal(status: number): void {
    if (status === 403 || status === 409) this.sharedSemanticCacheSuspended = true;
  }

  private async executeSemanticCacheShadow<T>(
    request: ExactCacheRequest,
    providerCall: () => Promise<T>,
    context: RequestEnforcementContext,
    rule: EnforcementRule,
  ): Promise<T> {
    const response = await providerCall();
    if (!this.semanticCacheConfig || request.stream === true || cacheBypassed(context)) return response;
    const text = semanticCacheText(request, context);
    if (!text) return response;
    try {
      const costBasis = responseCostBasis(response, context.provider, request.model);
      this.trackDecision(this.observeSemanticOpportunity(rule, request.model, text, costBasis));
    } catch {
      // Shadow discovery is observational and never changes the response.
    }
    return response;
  }

  private async observeSemanticOpportunity(
    rule: EnforcementRule,
    requestedModel: string,
    text: string,
    costBasis: ExactCacheCostBasis,
  ): Promise<void> {
    if (!this.semanticCacheConfig) return;
    const vector = await boundedEmbedding(this.semanticCacheConfig.embed, text, this.semanticCacheTimeoutMs);
    if (!vector) {
      this.semanticCacheEmbeddingFailures++;
      return;
    }

    const threshold = boundedSimilarityThreshold(rule.actionParams.similarityThreshold);
    const minClusterSize = boundedPositiveInteger(rule.actionParams.minClusterSize, 5, 2, 1_000);
    const minSavingsUsd = boundedFiniteNumber(rule.actionParams.minSavingsUsd, 25, 0, 1_000_000);
    const match = this.getSemanticOpportunity(rule.id, requestedModel, vector, threshold);
    const key = semanticCacheKey(this.apiKey, rule.id, requestedModel, text);
    const next: SemanticOpportunityEntry = match.entry
      ? {
          ...match.entry,
          matches: match.entry.matches + 1,
          savingsUsdMicros: match.entry.savingsUsdMicros + costBasis.savingsUsdMicros,
        }
      : {
          ruleId: rule.id,
          requestedModel,
          vector,
          matches: 1,
          savingsUsdMicros: 0,
          expiresAt: Date.now() + boundedTtlSeconds(rule.actionParams.cacheTtlSec) * 1000,
        };
    this.setSemanticOpportunity(match.key ?? key, next);

    if (
      match.entry &&
      next.matches >= minClusterSize &&
      next.savingsUsdMicros >= Math.round(minSavingsUsd * 1_000_000)
    ) {
      await this.postSemanticCacheDecision(rule, requestedModel, "hit", match.similarity, costBasis, "shadow");
    }
  }

  /**
   * Calls the requested model, retrying it and then calling the fallback model
   * as the rule's `actionParams` allow:
   *
   * - `timeoutMs`: give up on an attempt after this long (each attempt, and the
   *   fallback call, gets its own deadline);
   * - `retryOn`: which failures lead to a retry or the fallback: `timeout`,
   *   `429`, `5xx`, or `error` for any failure (the default, as before);
   * - `maxRetries` and `backoffMs`: retry the requested model this many times,
   *   with jittered exponential backoff, before falling back.
   *
   * A failure that `retryOn` does not cover is thrown as is. When the fallback
   * also fails, the requested model's last error is thrown.
   */
  private async executeFallbackRule<T, R extends ExactCacheRequest>(
    request: R,
    providerCall: (effectiveRequest: R, options?: ProviderCallOptions) => Promise<T>,
    context: RequestEnforcementContext,
    rule: EnforcementRule,
    fallbackModel: string,
    reason: Record<string, unknown>,
  ): Promise<T> {
    const policy = fallbackPolicy(rule.actionParams);
    let primaryError: unknown;
    let failure: FallbackFailure = "error";
    let attempts = 0;
    for (;;) {
      attempts++;
      try {
        return await callWithDeadline(providerCall, request, policy.timeoutMs);
      } catch (error) {
        // A refusal by trAIce (a strict cap) is not a provider failure: never retried or sent to the fallback.
        if (error instanceof TraiceEnforcementError) throw error;
        primaryError = error;
        failure = fallbackFailure(error);
        if (!policy.retryOn.has("error") && !policy.retryOn.has(failure)) throw error;
        if (attempts > policy.maxRetries) break;
        await delay(backoffDelayMs(policy.backoffMs, attempts));
      }
    }

    const fallbackRequest = { ...request, model: fallbackModel } as R;
    const startedAt = Date.now();
    try {
      const response = await callWithDeadline(providerCall, fallbackRequest, policy.timeoutMs);
      this.trackDecision(
        this.postFallbackDecision(rule, request.model, fallbackModel, context.feature, "success", reason, {
          errorType: failure,
          attempts,
          fallbackLatencyMs: Date.now() - startedAt,
        }),
      );
      return response;
    } catch {
      this.trackDecision(
        this.postFallbackDecision(rule, request.model, fallbackModel, context.feature, "failed", reason, {
          errorType: failure,
          attempts,
          fallbackLatencyMs: Date.now() - startedAt,
        }),
      );
      throw primaryError;
    }
  }

  private async executeModelRollout<T, R extends ExactCacheRequest>(
    request: R,
    providerCall: (effectiveRequest: R) => Promise<T>,
    context: RequestEnforcementContext,
    rule: EnforcementRule,
    action: Exclude<ModelRuleAction, "FALLBACK">,
    targetModel: string,
    experimentId: string,
    rollout: EnforcementRollout,
  ): Promise<T> {
    const enforcementStartedAt = Date.now();
    const suppliedKey = context.rolloutKey?.trim();
    const assignmentUnit = suppliedKey ? "stable_key" : "request";
    const assignment = assignRollout(rollout, suppliedKey || crypto.randomUUID());
    const rolloutRequestId = crypto.randomUUID();
    this.trackDecision(
      this.postRolloutAssignment(
        rule,
        action,
        request.model,
        context.feature,
        experimentId,
        rollout,
        assignment,
        assignmentUnit,
        rolloutRequestId,
      ),
    );
    const enforcementOverheadMs = Date.now() - enforcementStartedAt;

    if (assignment.arm === "control") {
      const providerStartedAt = Date.now();
      try {
        const response = await providerCall(request);
        const providerLatencyMs = Date.now() - providerStartedAt;
        this.trackRolloutDecision(
          rule,
          action,
          request.model,
          request.model,
          context,
          experimentId,
          rollout,
          assignment,
          assignmentUnit,
          rolloutRequestId,
          "succeeded",
          Date.now() - enforcementStartedAt,
          providerLatencyMs,
          enforcementOverheadMs,
          null,
          response,
        );
        return response;
      } catch (error) {
        this.trackRolloutDecision(
          rule,
          action,
          request.model,
          null,
          context,
          experimentId,
          rollout,
          assignment,
          assignmentUnit,
          rolloutRequestId,
          "failed",
          Date.now() - enforcementStartedAt,
          Date.now() - providerStartedAt,
          enforcementOverheadMs,
          null,
          undefined,
          error,
        );
        throw error;
      }
    }

    const treatmentRequest = { ...request, model: targetModel } as R;
    const candidateStartedAt = Date.now();
    try {
      const response = await providerCall(treatmentRequest);
      const candidateLatencyMs = Date.now() - candidateStartedAt;
      this.trackRolloutDecision(
        rule,
        action,
        request.model,
        targetModel,
        context,
        experimentId,
        rollout,
        assignment,
        assignmentUnit,
        rolloutRequestId,
        "succeeded",
        Date.now() - enforcementStartedAt,
        candidateLatencyMs,
        enforcementOverheadMs,
        null,
        response,
      );
      return response;
    } catch (candidateError) {
      const candidateLatencyMs = Date.now() - candidateStartedAt;
      // A refusal by trAIce (a strict cap) is not a provider failure, so it makes no source fallback call.
      if (!rollout.sourceFallbackEnabled || candidateError instanceof TraiceEnforcementError) {
        this.trackRolloutDecision(
          rule,
          action,
          request.model,
          null,
          context,
          experimentId,
          rollout,
          assignment,
          assignmentUnit,
          rolloutRequestId,
          "failed",
          Date.now() - enforcementStartedAt,
          candidateLatencyMs,
          enforcementOverheadMs,
          null,
          undefined,
          candidateError,
        );
        throw candidateError;
      }

      const fallbackStartedAt = Date.now();
      try {
        const response = await providerCall(request);
        const fallbackLatencyMs = Date.now() - fallbackStartedAt;
        this.trackRolloutDecision(
          rule,
          action,
          request.model,
          request.model,
          context,
          experimentId,
          rollout,
          assignment,
          assignmentUnit,
          rolloutRequestId,
          "source_fallback",
          Date.now() - enforcementStartedAt,
          candidateLatencyMs,
          enforcementOverheadMs,
          fallbackLatencyMs,
          response,
          candidateError,
        );
        return response;
      } catch {
        this.trackRolloutDecision(
          rule,
          action,
          request.model,
          null,
          context,
          experimentId,
          rollout,
          assignment,
          assignmentUnit,
          rolloutRequestId,
          "failed",
          Date.now() - enforcementStartedAt,
          candidateLatencyMs,
          enforcementOverheadMs,
          Date.now() - fallbackStartedAt,
          undefined,
          candidateError,
        );
        throw candidateError;
      }
    }
  }

  private trackRolloutDecision<T>(
    rule: EnforcementRule,
    action: Exclude<ModelRuleAction, "FALLBACK">,
    requestedModel: string,
    servedModel: string | null,
    context: RequestEnforcementContext,
    experimentId: string,
    rollout: EnforcementRollout,
    assignment: RolloutAssignment,
    assignmentUnit: "request" | "stable_key",
    rolloutRequestId: string,
    outcome: "succeeded" | "failed" | "source_fallback",
    latencyMs: number,
    providerLatencyMs: number,
    enforcementOverheadMs: number,
    fallbackLatencyMs: number | null,
    response?: T,
    error?: unknown,
  ): void {
    try {
      const costBasis =
        response === undefined
          ? undefined
          : responseCostBasis(response, context.provider, servedModel ?? requestedModel);
      this.trackDecision(
        this.postRolloutModelDecision(
          rule,
          action,
          requestedModel,
          servedModel,
          context.feature,
          experimentId,
          rollout,
          assignment,
          assignmentUnit,
          rolloutRequestId,
          outcome,
          latencyMs,
          providerLatencyMs,
          enforcementOverheadMs,
          fallbackLatencyMs,
          costBasis,
          context.provider,
          context.retryCount,
          error,
        ),
      );
    } catch {
      // Telemetry extraction must never change the provider result.
    }
  }

  private getExactCache(key: string): ExactCacheEntry | undefined {
    const entry = this.exactCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.exactCache.delete(key);
      return undefined;
    }
    this.exactCache.delete(key);
    this.exactCache.set(key, entry);
    return entry;
  }

  private setExactCache(key: string, entry: ExactCacheEntry): void {
    this.exactCache.delete(key);
    this.exactCache.set(key, entry);
    while (this.exactCache.size > this.exactCacheMaxEntries) {
      const oldest = this.exactCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.exactCache.delete(oldest);
    }
  }

  private getSemanticCache(
    ruleId: string,
    requestedModel: string,
    vector: number[],
    threshold: number,
  ): { entry?: SemanticCacheEntry; similarity: number | null } {
    let bestKey: string | null = null;
    let bestEntry: SemanticCacheEntry | undefined;
    let bestSimilarity = -1;
    for (const [key, entry] of this.semanticCache) {
      if (entry.expiresAt <= Date.now()) {
        this.semanticCache.delete(key);
        continue;
      }
      if (entry.ruleId !== ruleId || entry.requestedModel !== requestedModel || entry.vector.length !== vector.length) {
        continue;
      }
      const similarity = dotProduct(vector, entry.vector);
      if (similarity > bestSimilarity) {
        bestKey = key;
        bestEntry = entry;
        bestSimilarity = similarity;
      }
    }
    if (!bestEntry || !bestKey || bestSimilarity < threshold) {
      return { similarity: bestSimilarity >= 0 ? bestSimilarity : null };
    }
    this.semanticCache.delete(bestKey);
    this.semanticCache.set(bestKey, bestEntry);
    return { entry: bestEntry, similarity: bestSimilarity };
  }

  private setSemanticCache(key: string, entry: SemanticCacheEntry): void {
    this.semanticCache.delete(key);
    this.semanticCache.set(key, entry);
    while (this.semanticCache.size > this.semanticCacheMaxEntries) {
      const oldest = this.semanticCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.semanticCache.delete(oldest);
    }
  }

  private getSemanticOpportunity(
    ruleId: string,
    requestedModel: string,
    vector: number[],
    threshold: number,
  ): { key?: string; entry?: SemanticOpportunityEntry; similarity: number | null } {
    let bestKey: string | undefined;
    let bestEntry: SemanticOpportunityEntry | undefined;
    let bestSimilarity = -1;
    for (const [key, entry] of this.semanticOpportunityCache) {
      if (entry.expiresAt <= Date.now()) {
        this.semanticOpportunityCache.delete(key);
        continue;
      }
      if (entry.ruleId !== ruleId || entry.requestedModel !== requestedModel || entry.vector.length !== vector.length) {
        continue;
      }
      const similarity = dotProduct(vector, entry.vector);
      if (similarity > bestSimilarity) {
        bestKey = key;
        bestEntry = entry;
        bestSimilarity = similarity;
      }
    }
    return bestEntry && bestSimilarity >= threshold
      ? { key: bestKey, entry: bestEntry, similarity: bestSimilarity }
      : { similarity: bestSimilarity >= 0 ? bestSimilarity : null };
  }

  private setSemanticOpportunity(key: string, entry: SemanticOpportunityEntry): void {
    this.semanticOpportunityCache.delete(key);
    this.semanticOpportunityCache.set(key, entry);
    while (this.semanticOpportunityCache.size > this.semanticCacheMaxEntries) {
      const oldest = this.semanticOpportunityCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.semanticOpportunityCache.delete(oldest);
    }
  }

  private postExactCacheDecision(
    rule: EnforcementRule,
    requestedModel: string,
    costBasis: ExactCacheCostBasis,
    cacheStore?: "shared",
  ): Promise<void> {
    return this.postJson(this.siblingEndpoint("decisions"), {
      ruleId: rule.id,
      cacheOutcome: "hit",
      ...(cacheStore ? { cacheStore } : {}),
      requestedModel,
      provider: costBasis.provider,
      servedModel: costBasis.model,
      inputTokens: costBasis.inputTokens,
      outputTokens: costBasis.outputTokens,
      cacheReadTokens: costBasis.cacheReadTokens,
      cacheWriteTokens: costBasis.cacheWriteTokens,
    });
  }

  private postExactCacheMiss(rule: EnforcementRule, requestedModel: string): Promise<void> {
    return this.postJson(this.siblingEndpoint("decisions"), {
      ruleId: rule.id,
      cacheOutcome: "miss",
      requestedModel,
    });
  }

  private postSemanticCacheDecision(
    rule: EnforcementRule,
    requestedModel: string,
    cacheOutcome: "hit" | "miss",
    similarity: number | null,
    costBasis?: ExactCacheCostBasis,
    mode: "active" | "shadow" = "active",
    cacheStore?: "shared",
  ): Promise<void> {
    return this.postJson(this.siblingEndpoint("decisions"), {
      ruleId: rule.id,
      action: "CACHE_SEMANTIC",
      cacheOutcome,
      mode,
      ...(cacheStore ? { cacheStore } : {}),
      requestedModel,
      similarity,
      ...(costBasis
        ? {
            provider: costBasis.provider,
            servedModel: costBasis.model,
            inputTokens: costBasis.inputTokens,
            outputTokens: costBasis.outputTokens,
            cacheReadTokens: costBasis.cacheReadTokens,
            cacheWriteTokens: costBasis.cacheWriteTokens,
          }
        : {}),
    });
  }

  private postBlockingDecision(
    ruleId: string,
    requestedModel: string,
    action: BlockingRuleAction,
    retryCount: number | undefined,
    reason: Record<string, unknown>,
  ): Promise<void> {
    return this.postJson(this.siblingEndpoint("decisions"), {
      ruleId,
      action,
      requestedModel,
      retryCount: retryCount ?? 0,
      reason,
    });
  }

  private postModelDecision(
    rule: EnforcementRule,
    action: Exclude<ModelRuleAction, "FALLBACK">,
    requestedModel: string,
    servedModel: string,
    feature: string | undefined,
    experimentId: string,
    costBasis: ExactCacheCostBasis,
  ): Promise<void> {
    return this.postJson(this.siblingEndpoint("decisions"), {
      ruleId: rule.id,
      action,
      requestedModel,
      servedModel,
      feature,
      experimentId,
      provider: costBasis.provider,
      inputTokens: costBasis.inputTokens,
      outputTokens: costBasis.outputTokens,
      cacheReadTokens: costBasis.cacheReadTokens,
      cacheWriteTokens: costBasis.cacheWriteTokens,
    });
  }

  private postTargetVerificationDecision(
    rule: EnforcementRule,
    action: Exclude<ModelRuleAction, "FALLBACK">,
    requestedModel: string,
    targetModel: string,
    feature: string | undefined,
    experimentId: string,
  ): Promise<void> {
    return this.postJson(this.siblingEndpoint("decisions"), {
      ruleId: rule.id,
      action,
      mode: "shadow",
      requestedModel,
      targetModel,
      feature,
      experimentId,
      eligibilityOutcome: "matched",
      eligibilitySource: "sdk_pre_call",
      protocolVersion: 2,
      policyAgeMs: Math.max(0, Date.now() - this.rulesFetchedAt),
    });
  }

  private postRolloutAssignment(
    rule: EnforcementRule,
    action: Exclude<ModelRuleAction, "FALLBACK">,
    requestedModel: string,
    feature: string | undefined,
    experimentId: string,
    rollout: EnforcementRollout,
    assignment: RolloutAssignment,
    assignmentUnit: "request" | "stable_key",
    rolloutRequestId: string,
  ): Promise<void> {
    return this.postJson(this.siblingEndpoint("decisions"), {
      ruleId: rule.id,
      action,
      requestedModel,
      feature,
      experimentId,
      rolloutId: rollout.id,
      rolloutRevision: rollout.revision,
      rolloutRequestId,
      rolloutArm: assignment.arm,
      rolloutBucket: assignment.bucket,
      rolloutOutcome: "assigned",
      assignmentUnit,
      eligibilitySource: "sdk_pre_call",
      protocolVersion: 2,
      policyAgeMs: Math.max(0, Date.now() - this.rulesFetchedAt),
    });
  }

  private postRolloutModelDecision(
    rule: EnforcementRule,
    action: Exclude<ModelRuleAction, "FALLBACK">,
    requestedModel: string,
    servedModel: string | null,
    feature: string | undefined,
    experimentId: string,
    rollout: EnforcementRollout,
    assignment: RolloutAssignment,
    assignmentUnit: "request" | "stable_key",
    rolloutRequestId: string,
    rolloutOutcome: "succeeded" | "failed" | "source_fallback",
    latencyMs: number,
    providerLatencyMs: number,
    enforcementOverheadMs: number,
    fallbackLatencyMs: number | null,
    costBasis?: ExactCacheCostBasis,
    provider?: CostEvent["provider"],
    retryCount?: number,
    error?: unknown,
  ): Promise<void> {
    return this.postJson(this.siblingEndpoint("decisions"), {
      ruleId: rule.id,
      action,
      requestedModel,
      ...(servedModel ? { servedModel } : {}),
      feature,
      experimentId,
      rolloutId: rollout.id,
      rolloutRevision: rollout.revision,
      rolloutRequestId,
      rolloutArm: assignment.arm,
      rolloutBucket: assignment.bucket,
      rolloutOutcome,
      assignmentUnit,
      latencyMs,
      providerLatencyMs,
      enforcementOverheadMs,
      ...(fallbackLatencyMs == null ? {} : { fallbackLatencyMs }),
      eligibilitySource: "sdk_post_call",
      protocolVersion: 2,
      policyAgeMs: Math.max(0, Date.now() - this.rulesFetchedAt),
      ...(provider ? { requestedProvider: provider, servedProvider: provider } : {}),
      ...(retryCount == null ? {} : { retryCount }),
      ...(error ? { errorType: asError(error).name.slice(0, 64) } : {}),
      ...(costBasis
        ? {
            provider: costBasis.provider,
            inputTokens: costBasis.inputTokens,
            outputTokens: costBasis.outputTokens,
            cacheReadTokens: costBasis.cacheReadTokens,
            cacheWriteTokens: costBasis.cacheWriteTokens,
          }
        : {}),
    });
  }

  private postFallbackDecision(
    rule: EnforcementRule,
    requestedModel: string,
    servedModel: string,
    feature: string | undefined,
    fallbackOutcome: "success" | "failed",
    reason: Record<string, unknown>,
    details: { errorType: FallbackFailure; attempts: number; fallbackLatencyMs: number },
  ): Promise<void> {
    return this.postJson(this.siblingEndpoint("decisions"), {
      ruleId: rule.id,
      action: "FALLBACK",
      requestedModel,
      servedModel,
      feature,
      fallbackOutcome,
      errorType: details.errorType,
      fallbackLatencyMs: details.fallbackLatencyMs,
      reason: { ...reason, attempts: details.attempts },
    });
  }

  /** One decision per load-balanced call, whatever the number of attempts. */
  private postLoadBalanceDecision(
    match: LoadBalanceMatch,
    requestedModel: string,
    result: LoadBalanceResult,
  ): Promise<void> {
    return this.postJson(this.siblingEndpoint("decisions"), {
      ruleId: match.ruleId,
      action: "LOAD_BALANCE",
      mode: match.mode,
      requestedModel,
      keyAlias: result.keyAlias,
      attempts: Math.min(Math.max(result.attempts, 1), LOAD_BALANCE_MAX_KEYS),
      switchedFrom: [...result.switchedFrom],
      ...(match.mode === "active" && result.outcome ? { loadBalanceOutcome: result.outcome } : {}),
      ...(match.mode === "active" && result.outcome === "failed" && result.errorType
        ? { errorType: result.errorType }
        : {}),
      protocolVersion: 5,
    });
  }

  private trackDecision(promise: Promise<void>): void {
    this.pendingDecisions.add(promise);
    promise.finally(() => this.pendingDecisions.delete(promise)).catch(() => {});
  }

  private async postJson(url: string, body: unknown): Promise<void> {
    this.enforcementStats.decisionPosts++;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.enforcementTimeoutMs);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          "X-Source": "traice-sdk",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw Object.assign(new Error(`Decision upload failed with HTTP ${response.status}`), {
          status: response.status,
        });
      }
    } catch (error) {
      const status =
        typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : undefined;
      this.reportEnforcementFailure(asError(error), {
        operation: "decision_post",
        ...(status == null ? {} : { status }),
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private reportEnforcementFailure(error: Error, context: EnforcementErrorContext): void {
    if (context.operation === "rules_refresh") this.enforcementStats.ruleRefreshFailures++;
    else if (context.operation === "policy_refresh") this.enforcementStats.policyRefreshFailures++;
    else this.enforcementStats.decisionPostFailures++;
    try {
      this.onEnforcementError?.(error, context);
    } catch {
      // An observer must never affect request-path behavior.
    }
  }

  private siblingEndpoint(
    resource:
      | "rules"
      | "policy"
      | "decisions"
      | "cache/lookup"
      | "cache/store"
      | "cache/semantic/lookup"
      | "cache/semantic/store"
      | "rate-limits/acquire"
      | "rate-limits/usage"
      | "budget-caps/acquire"
      | "outcomes",
  ): string {
    const url = new URL(this.endpoint);
    url.pathname = url.pathname.replace(/\/events\/?$/, `/${resource}`);
    return url.toString();
  }

  private flushBuffer(): Promise<void> {
    if (this.flushPromise) return this.flushPromise;
    if (this.buffer.length === 0) return Promise.resolve();
    this.flushPromise = this.drainBuffer().finally(() => {
      this.flushPromise = null;
    });
    return this.flushPromise;
  }

  private async drainBuffer(): Promise<void> {
    while (this.buffer.length > 0) {
      const batch = this.buffer.splice(0, this.batchSize);
      try {
        await this.sendBatch(batch);
        await this.persistDurableQueue();
      } catch (error) {
        this.deliveryStats.failedBatches++;
        this.deliveryStats.lastErrorAt = new Date().toISOString();
        if (error instanceof CloudDeliveryError && !error.retryable) {
          this.deliveryStats.rejected += batch.length;
          this.reportDeliveryError(error);
        } else {
          this.requeueFront(batch);
        }
        await this.persistDurableQueue();
        throw error;
      }
    }
  }

  private async sendBatch(batch: QueuedCostEvent[]): Promise<void> {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < this.maxDeliveryAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        const response = await fetch(this.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
            "X-Source": "traice-sdk",
          },
          body: JSON.stringify({
            events: batch.map(({ event }) =>
              applyCollectionPolicy(
                toCloudEvent(event, { captureContent: this.captureContent, fingerprintSecret: this.apiKey }),
                this.collection,
              ),
            ),
          }),
          signal: controller.signal,
        });
        if (response.ok) {
          const summary = deliverySummary(await response.json().catch(() => ({})), batch.length);
          this.deliveryStats.accepted += summary.accepted;
          this.deliveryStats.deduplicated += summary.deduplicated;
          this.deliveryStats.quotaDropped += summary.quotaDropped;
          this.deliveryStats.lastSuccessAt = new Date().toISOString();
          try {
            this.onDelivery?.(summary);
          } catch {
            // Delivery observers cannot affect telemetry.
          }
          return;
        }

        const challenged = isPlatformChallenge(response);
        if (challenged) this.deliveryStats.challenged++;
        const body = await response.text().catch(() => "");
        const error = new CloudDeliveryError(
          challenged
            ? `CloudAdapter failed: ${response.status}: ${PLATFORM_CHALLENGE_MESSAGE}`
            : `CloudAdapter failed: ${response.status} ${response.statusText}${body ? `: ${body}` : ""}`,
          challenged || isRetryableDeliveryStatus(response.status),
        );
        if (!error.retryable) throw error;
        lastError = error;
        if (attempt + 1 < this.maxDeliveryAttempts) {
          this.deliveryStats.retries++;
          await sleep(retryDelayMs(response, attempt, this.maxRetryDelayMs));
        }
      } catch (error) {
        if (error instanceof CloudDeliveryError && !error.retryable) throw error;
        lastError = asError(error);
        if (attempt + 1 < this.maxDeliveryAttempts) {
          this.deliveryStats.retries++;
          await sleep(jitteredBackoffMs(attempt, this.maxRetryDelayMs));
        }
      } finally {
        clearTimeout(timeout);
      }
    }
    throw new CloudDeliveryError(lastError?.message ?? "CloudAdapter delivery failed", true);
  }

  private flushOutcomes(): Promise<void> {
    if (this.outcomeFlush) return this.outcomeFlush;
    if (this.outcomes.length === 0) return Promise.resolve();
    this.outcomeFlush = this.drainOutcomes().finally(() => {
      this.outcomeFlush = null;
    });
    return this.outcomeFlush;
  }

  private async drainOutcomes(): Promise<void> {
    while (this.outcomes.length > 0) {
      const batch = this.outcomes.splice(0, OUTCOME_BATCH_SIZE);
      try {
        await this.sendOutcomes(batch);
      } catch (error) {
        if (error instanceof CloudDeliveryError && !error.retryable) {
          // trAIce refused the request itself (for example a key without the scope); resending cannot help.
          this.deliveryStats.outcomesRejected += batch.length;
          this.reportDeliveryError(error);
          continue;
        }
        const room = Math.max(0, this.maxQueueSize - this.outcomes.length);
        const retained = batch.slice(Math.max(0, batch.length - room));
        this.deliveryStats.outcomesDropped += batch.length - retained.length;
        this.outcomes.unshift(...retained);
        throw error;
      }
    }
  }

  private async sendOutcomes(batch: OutcomePayload[]): Promise<void> {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < this.maxDeliveryAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        const response = await fetch(this.siblingEndpoint("outcomes"), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
            "X-Source": "traice-sdk",
          },
          body: JSON.stringify({ signals: batch }),
          signal: controller.signal,
        });
        if (response.ok) {
          const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
          const rejected = nonNegativeNumber(body.rejected);
          this.deliveryStats.outcomesAccepted += Math.max(0, batch.length - rejected);
          this.deliveryStats.outcomesRejected += rejected;
          if (rejected > 0) {
            this.reportDeliveryError(new Error(`CloudAdapter: trAIce rejected ${rejected} outcome signals`));
          }
          return;
        }
        const challenged = isPlatformChallenge(response);
        if (challenged) this.deliveryStats.challenged++;
        const text = await response.text().catch(() => "");
        const error = new CloudDeliveryError(
          challenged
            ? `CloudAdapter outcomes failed: ${response.status}: ${PLATFORM_CHALLENGE_MESSAGE}`
            : `CloudAdapter outcomes failed: ${response.status} ${response.statusText}${text ? `: ${text}` : ""}`,
          challenged || isRetryableDeliveryStatus(response.status),
        );
        if (!error.retryable) throw error;
        lastError = error;
        if (attempt + 1 < this.maxDeliveryAttempts) {
          this.deliveryStats.retries++;
          await sleep(retryDelayMs(response, attempt, this.maxRetryDelayMs));
        }
      } catch (error) {
        if (error instanceof CloudDeliveryError && !error.retryable) throw error;
        lastError = asError(error);
        if (attempt + 1 < this.maxDeliveryAttempts) {
          this.deliveryStats.retries++;
          await sleep(jitteredBackoffMs(attempt, this.maxRetryDelayMs));
        }
      } finally {
        clearTimeout(timeout);
      }
    }
    throw new CloudDeliveryError(lastError?.message ?? "CloudAdapter outcome delivery failed", true);
  }

  private requeueFront(batch: QueuedCostEvent[]): void {
    const room = Math.max(0, this.maxQueueSize - this.buffer.length);
    const retained = batch.slice(Math.max(0, batch.length - room));
    const dropped = batch.length - retained.length;
    if (dropped > 0) {
      this.deliveryStats.queueDropped += dropped;
      this.reportDeliveryError(new Error(`CloudAdapter queue full; dropped ${dropped} failed delivery events`));
    }
    this.buffer.unshift(...retained);
  }

  private persistDurableQueue(): Promise<void> {
    return this.durableOutbox?.replace(this.buffer) ?? Promise.resolve();
  }

  private reportDeliveryError(error: Error): void {
    try {
      this.onDeliveryError?.(error);
    } catch {
      // Delivery observers cannot affect telemetry.
    }
  }
}

function parseSharedCacheSettings(value: unknown): SharedCacheSettings | null {
  if (!value || typeof value !== "object") return null;
  const settings = value as {
    enabled?: unknown;
    version?: unknown;
    keySalt?: unknown;
    timeoutMs?: unknown;
    maxResponseBytes?: unknown;
  };
  if (settings.enabled !== true || settings.version !== SHARED_EXACT_CACHE_KEY_VERSION) return null;
  if (typeof settings.keySalt !== "string" || settings.keySalt.length < 16) return null;
  const timeoutMs = Number(settings.timeoutMs);
  const maxResponseBytes = Number(settings.maxResponseBytes);
  return {
    keySalt: settings.keySalt,
    timeoutMs: Number.isFinite(timeoutMs)
      ? Math.max(25, Math.min(2_000, Math.round(timeoutMs)))
      : SHARED_CACHE_DEFAULT_TIMEOUT_MS,
    maxResponseBytes:
      Number.isFinite(maxResponseBytes) && maxResponseBytes > 0
        ? Math.min(SHARED_CACHE_DEFAULT_MAX_RESPONSE_BYTES, Math.round(maxResponseBytes))
        : SHARED_CACHE_DEFAULT_MAX_RESPONSE_BYTES,
  };
}

function parseSharedSemanticCacheSettings(value: unknown): SharedSemanticCacheSettings | null {
  if (!value || typeof value !== "object") return null;
  const settings = value as {
    enabled?: unknown;
    version?: unknown;
    timeoutMs?: unknown;
    maxResponseBytes?: unknown;
    maxDimensions?: unknown;
  };
  if (settings.enabled !== true || settings.version !== SHARED_SEMANTIC_CACHE_VERSION) return null;
  const timeoutMs = Number(settings.timeoutMs);
  const maxResponseBytes = Number(settings.maxResponseBytes);
  const maxDimensions = Number(settings.maxDimensions);
  return {
    timeoutMs: Number.isFinite(timeoutMs)
      ? Math.max(25, Math.min(2_000, Math.round(timeoutMs)))
      : SHARED_SEMANTIC_CACHE_DEFAULT_TIMEOUT_MS,
    maxResponseBytes:
      Number.isFinite(maxResponseBytes) && maxResponseBytes > 0
        ? Math.min(SHARED_CACHE_DEFAULT_MAX_RESPONSE_BYTES, Math.round(maxResponseBytes))
        : SHARED_CACHE_DEFAULT_MAX_RESPONSE_BYTES,
    maxDimensions:
      Number.isFinite(maxDimensions) && maxDimensions > 0
        ? Math.min(8_192, Math.round(maxDimensions))
        : SHARED_SEMANTIC_CACHE_DEFAULT_MAX_DIMENSIONS,
  };
}

function parseRateLimitSettings(value: unknown): RateLimitSettings | null {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  const settings = value as { version?: unknown; timeoutMs?: unknown };
  if (settings.version !== "rate-limit-v1") return null;
  const timeoutMs =
    typeof settings.timeoutMs === "number" && Number.isFinite(settings.timeoutMs) ? settings.timeoutMs : 150;
  return { version: "rate-limit-v1", timeoutMs: Math.min(Math.max(timeoutMs, 25), 1_000) };
}

function parseStrictCapSettings(value: unknown): StrictCapSettings | null {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  const settings = value as { version?: unknown; timeoutMs?: unknown; caps?: unknown };
  if (settings.version !== "strict-cap-v1" || !Array.isArray(settings.caps)) return null;
  const timeoutMs =
    typeof settings.timeoutMs === "number" && Number.isFinite(settings.timeoutMs)
      ? settings.timeoutMs
      : STRICT_CAP_DEFAULT_TIMEOUT_MS;
  return {
    version: "strict-cap-v1",
    timeoutMs: Math.min(Math.max(timeoutMs, 25), 2_000),
    caps: settings.caps.filter(isStrictCapEntry),
  };
}

function parseLoadBalanceSettings(value: unknown): LoadBalanceSettings | null {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  return (value as { version?: unknown }).version === "load-balance-v1" ? { version: "load-balance-v1" } : null;
}

/** The keys a load-balancing rule names, ignoring order and weights. */
function loadBalanceAliases(keys: readonly LoadBalanceKey[]): string {
  return keys
    .map((key) => key.alias)
    .sort()
    .join(",");
}

/**
 * How long a provider asked to wait after a rate limit, from the error's
 * Retry-After header (seconds or an HTTP date), clamped to 1 s..600 s.
 * Undefined when the error carries no usable header.
 */
function retryAfterMs(error: unknown, now: number): number | undefined {
  const record = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
  const response = record.response as Record<string, unknown> | undefined;
  const rawResponse = record.$response as Record<string, unknown> | undefined;
  for (const headers of [record.headers, response?.headers, rawResponse?.headers]) {
    const value = headerValue(headers, "retry-after")?.trim();
    if (!value) continue;
    const waitMs = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
    if (!Number.isFinite(waitMs)) continue;
    return Math.min(Math.max(waitMs, LOAD_BALANCE_MIN_COOLDOWN_MS), LOAD_BALANCE_MAX_COOLDOWN_MS);
  }
  return undefined;
}

/** A header from a `Headers`-like object (with `get`) or a plain record, by lowercase name. */
function headerValue(headers: unknown, name: string): string | undefined {
  if (headers == null || typeof headers !== "object") return undefined;
  try {
    const get = (headers as { get?: unknown }).get;
    if (typeof get === "function") {
      const value: unknown = get.call(headers, name);
      if (typeof value === "string" || typeof value === "number") return String(value);
    }
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() !== name) continue;
      const first: unknown = Array.isArray(value) ? value[0] : value;
      if (typeof first === "string" || typeof first === "number") return String(first);
    }
  } catch {
    // An unreadable header is no header.
  }
  return undefined;
}

function isStrictCapEntry(value: unknown): value is StrictCapEntry {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<Record<keyof StrictCapEntry, unknown>>;
  return (
    typeof entry.ruleId === "string" &&
    entry.ruleId.length > 0 &&
    (entry.mode === "active" || entry.mode === "shadow") &&
    typeof entry.scope === "string" &&
    (entry.value === null || typeof entry.value === "string") &&
    (entry.onUnavailable === "allow" || entry.onUnavailable === "block")
  );
}

function capReservationKey(model: string, feature?: string): string {
  return `${model}|${feature ?? ""}`;
}

const PROMPT_TEXT_FIELDS = ["messages", "system", "prompt", "input", "instructions", "contents"] as const;

/**
 * A rough input token count for a strict cap estimate: the characters of the
 * request's message and prompt text divided by 4, rounded up. Undefined when
 * the request has no text the SDK recognizes.
 */
function estimateInputTokens(request: ExactCacheRequest): number | undefined {
  let characters = 0;
  const visit = (value: unknown, depth: number): void => {
    if (value == null || depth > 8) return;
    if (typeof value === "string") {
      characters += value.length;
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
    } else if (typeof value === "object") {
      const part = value as { text?: unknown; content?: unknown; parts?: unknown };
      visit(part.text, depth + 1);
      visit(part.content, depth + 1);
      visit(part.parts, depth + 1);
    }
  };
  try {
    for (const field of PROMPT_TEXT_FIELDS) visit(request[field], 0);
  } catch {
    return undefined;
  }
  return characters > 0 ? Math.min(Math.ceil(characters / 4), 10_000_000) : undefined;
}

/** The request's output token limit, when it sets a positive one. */
function requestMaxOutputTokens(request: ExactCacheRequest): number | undefined {
  const inferenceConfig = request.inferenceConfig as { maxTokens?: unknown } | null | undefined;
  const candidates = [
    request.max_tokens,
    request.max_completion_tokens,
    request.maxTokens,
    request.max_output_tokens,
    inferenceConfig?.maxTokens,
  ];
  const limit = candidates.find(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0,
  );
  return limit == null ? undefined : Math.min(Math.floor(limit), 10_000_000) || undefined;
}

function isCacheRule(value: unknown): value is EnforcementRule {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const rule = value as Partial<EnforcementRule>;
  return (
    typeof rule.id === "string" &&
    typeof rule.name === "string" &&
    typeof rule.state === "string" &&
    typeof rule.priority === "number" &&
    typeof rule.action === "string" &&
    rule.condition != null &&
    typeof rule.condition === "object" &&
    rule.actionParams != null &&
    typeof rule.actionParams === "object" &&
    (rule.requireEquivalencePct === null || typeof rule.requireEquivalencePct === "number") &&
    (rule.maxQualityDropPct == null || typeof rule.maxQualityDropPct === "number") &&
    Array.isArray(rule.modelAllowlist) &&
    (rule.rollout == null || isEnforcementRollout(rule.rollout))
  );
}

function isEnforcementRollout(value: unknown): value is EnforcementRollout {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const rollout = value as Partial<EnforcementRollout>;
  return (
    typeof rollout.id === "string" &&
    typeof rollout.workspaceId === "string" &&
    (rollout.status === "VERIFYING" ||
      rollout.status === "RUNNING" ||
      rollout.status === "PAUSED" ||
      rollout.status === "ROLLED_BACK" ||
      rollout.status === "COMPLETED") &&
    typeof rollout.allocationBps === "number" &&
    Number.isInteger(rollout.allocationBps) &&
    rollout.allocationBps >= 0 &&
    rollout.allocationBps <= 10_000 &&
    typeof rollout.revision === "number" &&
    Number.isInteger(rollout.revision) &&
    rollout.revision >= 1 &&
    typeof rollout.assignmentSalt === "string" &&
    rollout.assignmentSalt.length > 0 &&
    (rollout.assignmentUnit === "request" || rollout.assignmentUnit === "stable_key") &&
    typeof rollout.sourceFallbackEnabled === "boolean"
  );
}

function isEnforcementEvidence(value: unknown): value is EnforcementEvidence {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const evidence = value as Partial<EnforcementEvidence>;
  return (
    typeof evidence.experimentId === "string" &&
    typeof evidence.feature === "string" &&
    typeof evidence.sourceModel === "string" &&
    typeof evidence.candidateModel === "string" &&
    typeof evidence.equivalencePct === "number" &&
    Number.isFinite(evidence.equivalencePct) &&
    evidence.equivalencePct >= 0 &&
    evidence.equivalencePct <= 100 &&
    typeof evidence.sampleCount === "number" &&
    Number.isInteger(evidence.sampleCount) &&
    evidence.sampleCount >= 0
  );
}

function isEnforcementBudgetSnapshot(value: unknown): value is EnforcementBudgetSnapshot {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const budget = value as Partial<EnforcementBudgetSnapshot>;
  return (
    (budget.scope === "WORKSPACE" || budget.scope === "FEATURE" || budget.scope === "USER") &&
    (budget.scopeValue === null || typeof budget.scopeValue === "string") &&
    typeof budget.pct === "number" &&
    Number.isFinite(budget.pct) &&
    budget.pct >= 0
  );
}

function mergeBudgetPct(
  cached: Partial<Record<"workspace" | "feature" | "user", number>>,
  override?: Partial<Record<"workspace" | "feature" | "user", number>>,
): Partial<Record<"workspace" | "feature" | "user", number>> {
  return { ...cached, ...override };
}

/** How a provider call failed, for a fallback rule's `retryOn`. */
export type FallbackFailure = "timeout" | "429" | "5xx" | "error";

const FALLBACK_FAILURES: readonly FallbackFailure[] = ["timeout", "429", "5xx", "error"];

interface FallbackPolicy {
  timeoutMs: number | null;
  retryOn: ReadonlySet<FallbackFailure>;
  maxRetries: number;
  backoffMs: number;
}

/** Reads a fallback rule's limits. Missing or invalid values keep the old behavior. */
function fallbackPolicy(params: Record<string, unknown>): FallbackPolicy {
  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
      ? Math.min(120_000, Math.max(1, Math.round(params.timeoutMs)))
      : null;
  const listed = Array.isArray(params.retryOn)
    ? params.retryOn.filter((value): value is FallbackFailure => FALLBACK_FAILURES.includes(value as FallbackFailure))
    : [];
  return {
    timeoutMs,
    retryOn: new Set<FallbackFailure>(listed.length > 0 ? listed : ["error"]),
    maxRetries: boundedPositiveInteger(params.maxRetries, 0, 0, 5),
    backoffMs: boundedPositiveInteger(params.backoffMs, 250, 0, 10_000),
  };
}

class ProviderCallTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Provider call exceeded ${timeoutMs} ms`);
    this.name = "TimeoutError";
  }
}

/** Classifies an error from OpenAI, Anthropic, AWS, fetch, or a deadline. */
function fallbackFailure(error: unknown): FallbackFailure {
  if (error instanceof ProviderCallTimeoutError) return "timeout";
  const record = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : "";
  if (name === "TimeoutError" || name === "APIConnectionTimeoutError" || record.code === "ETIMEDOUT") {
    return "timeout";
  }
  const response = record.response as Record<string, unknown> | undefined;
  const metadata = record.$metadata as Record<string, unknown> | undefined;
  const status = [record.status, record.statusCode, response?.status, metadata?.httpStatusCode].find(
    (value): value is number => typeof value === "number",
  );
  if (status === 429 || name === "ThrottlingException") return "429";
  if (status !== undefined && status >= 500 && status <= 599) return "5xx";
  return "error";
}

/**
 * Runs one provider call, with a deadline when the rule sets one. The signal
 * aborts at the deadline; a caller that ignores it still gets the timeout,
 * and the abandoned call's result is discarded.
 */
async function callWithDeadline<T, R>(
  providerCall: (effectiveRequest: R, options?: ProviderCallOptions) => Promise<T>,
  request: R,
  timeoutMs: number | null,
): Promise<T> {
  if (timeoutMs === null) return providerCall(request);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new ProviderCallTimeoutError(timeoutMs);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  const call = providerCall(request, { signal: controller.signal });
  call.catch(() => {});
  try {
    return await Promise.race([call, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Exponential backoff with full jitter: up to backoffMs * 2^(attempt - 1). */
function backoffDelayMs(backoffMs: number, attempt: number): number {
  if (backoffMs <= 0) return 0;
  return Math.round(Math.random() * backoffMs * 2 ** (attempt - 1));
}

function delay(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function boundedTtlSeconds(value: unknown): number {
  const ttl = Math.round(Number(value));
  return Number.isFinite(ttl) ? Math.max(1, Math.min(86_400, ttl)) : 300;
}

function cacheBypassed(context: ExactCacheContext): boolean {
  if (context.bypass) return true;
  const headers = context.headers;
  let value: string | null | undefined;
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    value = headers.get("x-traice-cache-bypass");
  } else if (headers) {
    const match = Object.entries(headers).find(([key]) => key.toLowerCase() === "x-traice-cache-bypass");
    value = Array.isArray(match?.[1]) ? match?.[1][0] : match?.[1];
  }
  return value === "1" || value?.toLowerCase() === "true";
}

function exactCacheKey(apiKey: string, ruleId: string, request: ExactCacheRequest): string {
  const workspaceScope = crypto.createHash("sha256").update(apiKey).digest("hex");
  return crypto.createHash("sha256").update(stableStringify({ workspaceScope, ruleId, request })).digest("hex");
}

function semanticCacheKey(apiKey: string, ruleId: string, requestedModel: string, text: string): string {
  const workspaceScope = crypto.createHash("sha256").update(apiKey).digest("hex");
  return crypto
    .createHash("sha256")
    .update(stableStringify({ workspaceScope, ruleId, requestedModel, text }))
    .digest("hex");
}

function semanticCacheText(request: ExactCacheRequest, context: RequestEnforcementContext): string | null {
  if (context.semanticCacheText !== undefined) return context.semanticCacheText.trim();
  try {
    return stableStringify(request);
  } catch {
    return null;
  }
}

async function boundedEmbedding(
  embed: SemanticCacheConfig["embed"],
  text: string,
  timeoutMs: number,
): Promise<number[] | null> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutResult = new Promise<null>((resolve) => {
    timeout = setTimeout(() => resolve(null), timeoutMs);
    if (timeout.unref) timeout.unref();
  });
  const embedding = Promise.resolve()
    .then(() => embed(text))
    .then(normalizeEmbedding)
    .catch(() => null);
  try {
    return await Promise.race([embedding, timeoutResult]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function normalizeEmbedding(value: readonly number[]): number[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8192) return null;
  let magnitudeSquared = 0;
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item)) return null;
    magnitudeSquared += item * item;
  }
  if (!Number.isFinite(magnitudeSquared) || magnitudeSquared <= 0) return null;
  const magnitude = Math.sqrt(magnitudeSquared);
  return value.map((item) => item / magnitude);
}

function dotProduct(left: readonly number[], right: readonly number[]): number {
  let sum = 0;
  for (let index = 0; index < left.length; index++) sum += left[index] * right[index];
  return Math.max(-1, Math.min(1, sum));
}

function boundedSimilarityThreshold(value: unknown): number {
  const threshold = Number(value);
  return Number.isFinite(threshold) ? Math.max(0.5, Math.min(1, threshold)) : 0.92;
}

function boundedPositiveInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" && Number.isInteger(value) ? value : fallback;
  return Math.max(min, Math.min(max, parsed));
}

function boundedFiniteNumber(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.min(max, parsed));
}

function stableStringify(value: unknown): string {
  return JSON.stringify(normalizeJson(value));
}

function normalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeJson);
  if (value != null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, nested]) => nested !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, nested]) => [key, normalizeJson(nested)]),
    );
  }
  return value;
}

function responseCostBasis(
  response: unknown,
  providerOverride?: CostEvent["provider"],
  modelHint?: string,
): ExactCacheCostBasis {
  const value = response as {
    type?: unknown;
    object?: unknown;
    model?: unknown;
    usage?: {
      inputTokens?: unknown;
      outputTokens?: unknown;
      input_tokens?: unknown;
      output_tokens?: unknown;
      prompt_tokens?: unknown;
      completion_tokens?: unknown;
      cache_read_input_tokens?: unknown;
      cache_creation_input_tokens?: unknown;
      cacheReadInputTokens?: unknown;
      cacheWriteInputTokens?: unknown;
      inputTokenDetails?: { cacheReadTokens?: unknown; cacheWriteTokens?: unknown };
      input_tokens_details?: { cached_tokens?: unknown };
      prompt_tokens_details?: { cached_tokens?: unknown };
    };
  };
  // Converse responses do not name the model, so the caller passes the model it served.
  const model = typeof value?.model === "string" ? value.model : (modelHint ?? "unknown");
  const converse = isConverseUsage(value);
  const provider =
    providerOverride ??
    (converse
      ? "aws-bedrock"
      : value?.type === "message"
        ? "anthropic"
        : value?.object === "response" || value?.usage?.prompt_tokens !== undefined
          ? "openai"
          : "custom");
  const anthropic = provider === "anthropic";
  const cacheRead = nonNegativeNumber(
    converse
      ? value?.usage?.cacheReadInputTokens
      : anthropic
        ? value?.usage?.cache_read_input_tokens
        : (value?.usage?.inputTokenDetails?.cacheReadTokens ??
          value?.usage?.input_tokens_details?.cached_tokens ??
          value?.usage?.prompt_tokens_details?.cached_tokens),
  );
  const cacheWrite = nonNegativeNumber(
    converse
      ? value?.usage?.cacheWriteInputTokens
      : anthropic
        ? value?.usage?.cache_creation_input_tokens
        : value?.usage?.inputTokenDetails?.cacheWriteTokens,
  );
  const rawInput = nonNegativeNumber(
    anthropic
      ? value?.usage?.input_tokens
      : (value?.usage?.inputTokens ?? value?.usage?.input_tokens ?? value?.usage?.prompt_tokens),
  );
  const input = anthropic || converse ? rawInput + cacheRead + cacheWrite : rawInput;
  const output = nonNegativeNumber(
    anthropic
      ? value?.usage?.output_tokens
      : (value?.usage?.outputTokens ?? value?.usage?.output_tokens ?? value?.usage?.completion_tokens),
  );
  const { totalCostUSD } = calculateCost(provider, model, input, output, cacheRead, cacheWrite);
  return {
    provider,
    model,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    savingsUsdMicros: Math.max(0, Math.round(totalCostUSD * 1_000_000)),
  };
}

/** Bedrock Converse usage: `output.message` with camel-case input and output token counts. */
function isConverseUsage(value: unknown): boolean {
  const response = value as { output?: { message?: unknown }; usage?: { inputTokens?: unknown }; stopReason?: unknown };
  return (
    response?.output?.message !== undefined &&
    response?.usage?.inputTokens !== undefined &&
    response?.stopReason !== undefined
  );
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

export function toCloudEvent(
  event: CostEvent,
  options: { captureContent?: boolean; fingerprintSecret?: string } = {},
): CloudCostEvent {
  return omitUndefined({
    source: "traice-sdk",
    // A callId you chose names the call, so reportOutcome can find it later.
    externalId: normalizeCallId(event.callId) ?? event.id,
    ts: event.timestamp,
    provider: event.provider,
    model: event.model,
    feature: event.feature,
    userId: event.userId,
    tenantId: event.tenantId ?? stringTag(event.tags, "tenantId"),
    agentId: event.agentId ?? stringTag(event.tags, "agentId"),
    workflowId: event.workflowId ?? stringTag(event.tags, "workflowId"),
    runId: event.runId ?? stringTag(event.tags, "runId"),
    stepId: event.stepId ?? stringTag(event.tags, "stepId"),
    toolName: event.toolName ?? stringTag(event.tags, "toolName"),
    retryCount: event.retryCount ?? numberTag(event.tags, "retryCount"),
    outcome: event.outcome ?? stringTag(event.tags, "outcome"),
    promptHash:
      event.promptHash ??
      (event.prompt && options.fingerprintSecret
        ? promptFingerprint(event.prompt, options.fingerprintSecret)
        : undefined),
    prompt: options.captureContent ? event.prompt : undefined,
    output: options.captureContent ? event.output : undefined,
    request: options.captureContent ? event.request : undefined,
    promptTokens: event.inputTokens,
    outputTokens: event.outputTokens,
    totalTokens: event.totalTokens,
    cacheReadTokens: event.cacheReadTokens,
    cacheWriteTokens: event.cacheWriteTokens,
    costUsd: event.totalCostUSD,
    latencyMs: event.latencyMs,
    status: event.status,
    metadata: toCloudMetadata(event),
    capReservationIds: event.capReservationIds?.length
      ? event.capReservationIds.slice(0, STRICT_CAP_MAX_RESERVATIONS_PER_EVENT)
      : undefined,
  });
}

/**
 * Create an API-key-scoped prompt identity without exposing prompt content.
 * Normalization is intentionally conservative so distinct prompts are not
 * merged merely because their formatting differs beyond whitespace.
 */
export function promptFingerprint(prompt: string, secret: string): string {
  const normalized = prompt.trim().replace(/\s+/g, " ");
  return `v1:${crypto.createHmac("sha256", secret).update(normalized, "utf8").digest("hex")}`;
}

/** Signals per request to /api/v1/outcomes (trAIce takes at most 500). */
const OUTCOME_BATCH_SIZE = 100;

function deliverySummary(value: unknown, batchSize: number): CloudDeliverySummary {
  const body = value != null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const accepted = nonNegativeNumber(body.accepted ?? body.received ?? batchSize);
  const deduplicated = nonNegativeNumber(body.deduplicated);
  const quotaDropped = nonNegativeNumber(body.quotaDropped);
  const dropped = nonNegativeNumber(body.dropped ?? quotaDropped);
  const plan = typeof body.plan === "string" ? body.plan : undefined;
  return { accepted, deduplicated, quotaDropped, dropped, ...(plan ? { plan } : {}) };
}

function isRetryableDeliveryStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

const PLATFORM_CHALLENGE_MESSAGE =
  "the hosting platform's bot protection challenged the request (x-vercel-mitigated: challenge), so trAIce never saw it; the batch stays queued and is sent again";

/**
 * Vercel's platform protection can answer a server's request with a challenge
 * page (usually a 403) before it reaches trAIce. That is not trAIce refusing
 * the events, so the batch is kept and retried. trAIce's own refusals never
 * carry this header.
 */
function isPlatformChallenge(response: Response): boolean {
  return response.headers.get("x-vercel-mitigated")?.trim().toLowerCase() === "challenge";
}

function retryDelayMs(response: Response, attempt: number, capMs: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.min(capMs, Math.max(0, seconds * 1000));
    const dateMs = new Date(retryAfter).getTime();
    if (Number.isFinite(dateMs)) return Math.min(capMs, Math.max(0, dateMs - Date.now()));
  }
  const resetHeader = response.headers.get("x-ratelimit-reset");
  const resetSeconds = resetHeader == null ? Number.NaN : Number(resetHeader);
  if (Number.isFinite(resetSeconds) && resetSeconds >= 0) {
    return Math.min(capMs, resetSeconds * 1000);
  }
  return jitteredBackoffMs(attempt, capMs);
}

function jitteredBackoffMs(attempt: number, capMs: number): number {
  const base = Math.min(capMs, 250 * 2 ** attempt);
  return Math.min(capMs, Math.max(0, Math.round(base * (0.5 + Math.random()))));
}

function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function toCloudMetadata(event: CostEvent): CloudEventMetadata {
  const metadata: CloudEventMetadata = { ...(event.metadata ?? {}) };

  if (event.errorMessage !== undefined) metadata.errorMessage = event.errorMessage;
  if (event.cached !== undefined) metadata.cached = event.cached;
  if (event.promptName !== undefined) metadata.promptName = event.promptName;
  if (event.promptVersion !== undefined) metadata.promptVersion = event.promptVersion;
  if (event.sessionId !== undefined) metadata.sessionId = event.sessionId;
  if (event.env !== undefined) metadata.env = event.env;
  if (event.tags !== undefined) metadata.tags = event.tags;

  return metadata;
}

function stringTag(tags: Record<string, string> | undefined, key: string): string | undefined {
  const value = tags?.[key];
  return value && value.trim() !== "" ? value : undefined;
}

function numberTag(tags: Record<string, string> | undefined, key: string): number | undefined {
  const value = stringTag(tags, key);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function omitUndefined<T extends object>(value: T): T {
  for (const key of Object.keys(value)) {
    if ((value as Record<string, unknown>)[key] === undefined) {
      delete (value as Record<string, unknown>)[key];
    }
  }
  return value;
}
