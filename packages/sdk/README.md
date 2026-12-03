# @traice/sdk

Runtime LLM cost attribution for TypeScript and JavaScript applications.

## Install

```sh
npm install @traice/sdk
```

## TypeScript

```ts
import { configure, meter } from "@traice/sdk";

configure({
  adapters: ["cloud"],
  cloudApiKey: process.env.TRAICE_API_KEY,
});

const completion = await meter(
  "ticket-summary",
  () =>
    openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "Summarize this ticket" }],
    }),
  {
    userId: "user_123",
    tenantId: "acme",
    env: process.env.NODE_ENV ?? "development",
  },
);
```

## JavaScript

```js
const { configure, meter } = require("@traice/sdk");

configure({
  adapters: ["local"],
  localPath: "./.traice-costs/events.ndjson",
});
```

ES modules work too:

```js
import { configure, meter } from "@traice/sdk";
```

## CLI

The CLI is bundled with `@traice/sdk`; no separate global package is required.

```sh
npx @traice/sdk --version
npx @traice/sdk report --file ./.traice-costs/events.ndjson
npx @traice/sdk forecast
npx @traice/sdk anomalies --threshold 2
```

## OpenTelemetry and vendor imports

Point an OTLP HTTP/JSON exporter at `https://www.runtraice.com/api/v1/otel/v1/traces` to ingest GenAI spans. Existing LiteLLM and Langfuse data can be previewed and backfilled through the same CLI credential:

```sh
export LITELLM_BASE_URL='https://litellm.example.com'
export LITELLM_MASTER_KEY='<spend-reader-key>'
traice import litellm --since 7d --dry-run
traice import litellm --since 30d
```

Langfuse uses `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` with `traice import langfuse`. Importers request usage/cost fields, not prompts or responses, and stable vendor IDs make repeated backfills idempotent. See the [integration guide](../../apps/docs/content/docs/integrations.md).

Export a versioned snapshot of user-authored rules, experiment evidence, and budget utilization for a gateway adapter or custom wrapper:

```sh
traice policy export --output traice-policy.json
```

The portable bundle contains no credentials and is not a lossy conversion to vendor-specific gateway configuration.

## Adapters

- `console`: print cost events locally.
- `local`: write newline-delimited JSON to disk.
- `cloud`: send product runtime events to trAIce.
- `webhook`: send events to an HTTP endpoint.
- `otel`: emit OpenTelemetry metrics.

## Serverless runtimes

Create clients and adapters outside the handler so warm environments can reuse
connections and process-local caches. Lambda may freeze unfinished timers,
fetches, and worker threads after the handler returns, so fire-and-forget
delivery remains best-effort. `CloudAdapter.flush()` is shutdown-oriented and
stops its periodic timers.

For delivery confirmation with the current SDK, configure `batchSize: 1` and
set `awaitWrites: true` on the metered call. This adds the event-upload network
round trip. `awaitWrites: true` alone does not confirm an event that remains
below the batch threshold.

See the
[runtime architecture and performance guide](https://runtraice.github.io/traice-sdk/docs/runtime-performance)
for client-side diagrams, delivery options, cache behavior, benchmark results,
and reproduction commands.

## Prompts from trAIce

Teams on trAIce Pro and Team can keep prompt templates in trAIce, with
numbered versions and labels such as `production`. `getPrompt()` reads the
version a label points to (or an exact `version`), fills its `{{name}}`
variables, and returns tags for `meter()` so trAIce reports cost per version.
The key from `configure()` needs the `prompts:read` scope.

```ts
import { configure, getPrompt, meter } from "@traice/sdk";

configure({ adapters: ["cloud"], cloudApiKey: process.env.TRAICE_API_KEY });

const prompt = await getPrompt("support-reply", {
  variables: { customer: "Ada", question },
  fallback: "Answer {{customer}}'s question: {{question}}",
});
await meter(
  () => openai.chat.completions.create({ model: "gpt-5.5", messages: [{ role: "user", content: prompt.text }] }),
  { feature: "support", ...prompt.meter },
);
```

- **Caching:** a copy is fresh for 60 seconds. Concurrent reads share one
  request, a stale copy is returned while it refreshes with `If-None-Match`,
  and the last good copy is kept when trAIce cannot be reached.
- **Fallback:** when nothing is cached and trAIce cannot answer, `fallback`
  is used and calls are tagged `promptVersion: "fallback"`. A prompt or label
  that does not exist (404) throws even with a fallback.
- **Variables:** a variable without a value throws
  `MissingPromptVariablesError`; nothing is sent with a placeholder left in.
- **Other clients:** `new PromptClient({ apiKey, serverUrl })` reads prompts
  without the global configuration.

## Outcome signals

Tell trAIce what happened after a call: the user accepted the answer,
edited it, asked again, escalated to a person, gave a thumbs up or down.
trAIce shows outcome rates per feature and model on the Usage page, and
compares the current and the cheaper model when you switch. Signals carry no
text.

Give the call your own id with `callId` (unique per call, for example your
message id), then report against it later:

```ts
import { meter, reportOutcome } from "@traice/sdk";

const callId = message.id;
const reply = await meter(() => openai.chat.completions.create(request), { feature: "support-reply", callId });

// Later, when the customer accepts the answer:
reportOutcome({ callId, signal: "accepted" });
```

- **Signals:** `resolved`, `accepted`, `thumbs_up` (positive); `edited`
  (partial); `rejected`, `escalated`, `retried`, `abandoned`, `thumbs_down`
  (negative). An optional `score` from 0 to 1 and `at` time.
- **Targets:** `callId`, or a `runId` or `sessionId`, which counts toward the
  run's or session's last call. A signal sent before its call arrives waits
  24 hours to be matched.
- **Delivery:** signals are queued on the cloud adapter and sent with the next
  flush to `POST /api/v1/outcomes`, retried like events. Each gets a
  `signalId`, so a resend is stored once. They are kept in memory only, not in
  `durableQueuePath`. `getDeliveryStats()` reports `outcomesQueued`,
  `outcomesAccepted`, `outcomesRejected` and `outcomesDropped`.
- **Keys:** a key with `events:write`, which every SDK key has, or
  `outcomes:write`.
- `reportOutcome()` returns false when no cloud adapter is configured, the
  workspace turned outcome signals off, or the queue is full, and throws a
  `TypeError` for an invalid signal. `CloudAdapter.reportOutcome()` does the
  same on one adapter.
- A call's own `outcome` set to one of these words also records the signal.

## Advisory workspace budgets

Before opting into active rules, applications can consume workspace budget
policy as synchronous advice. Warm the cache at startup, then decide how your
own code responds:

```ts
const cloud = new CloudAdapter({ apiKey: process.env.TRAICE_API_KEY! });
await cloud.warmPolicy();

const budget = cloud.getBudgetAdvice({ feature: "support", userId });
if (budget.isBlocked) return fallbackWithoutAnLlm();

const model = budget.shouldDowngrade ? "gpt-4o-mini" : "gpt-4o";
const response = await openai.chat.completions.create({ model, messages });
```

`shouldDowngrade()` becomes true at 80% utilization and `isBlocked()` at
100%, based on matching workspace, feature, and user budgets. The methods read
only a TTL-bound memory cache. A cold, expired, or failed policy refresh returns
false for both helpers and refreshes in the background, so policy never adds
request latency or blocks traffic by accident. `getBudgetAdvice()` includes the
matched scopes and reason; `getEnforcementStats()` exposes policy refresh and
fail-open counters.

## Active request enforcement

`CloudAdapter.enforceRequest()` executes the wrapper actions: exact and semantic
cache, deny, retry cap, evidence-gated swap, downgrade, or route, and one-shot
fallback. Keep one adapter per process and pass the effective request to the
provider callback:

```ts
import { CloudAdapter, TraiceEnforcementError } from "@traice/sdk";

const cloud = new CloudAdapter({ apiKey: process.env.TRAICE_API_KEY! });
await cloud.warmEnforcement();
const request = { model: "gpt-4o-mini", messages, temperature: 0 };

try {
  const response = await cloud.enforceRequest(
    request,
    (effectiveRequest) => openai.chat.completions.create(effectiveRequest),
    { feature: "support", retryCount: 0, provider: "openai" },
  );
} catch (error) {
  if (error instanceof TraiceEnforcementError) {
    return { status: 429, body: error.toJSON() };
  }
  throw error;
}

console.log(cloud.getExactCacheStats());
```

An active `DENY` rule blocks a matching call. An active `CAP_RETRIES` rule
blocks only when `retryCount` is greater than its configured `maxRetries`.
Both return a structured `TraiceEnforcementError` and do not call the provider.
Shadow rules, unsupported actions, malformed rules, and rule API failures pass
through unchanged. Decision telemetry is best-effort and never includes the
request or response payload.

Rate-limit rules and strict budget caps are checked by trAIce, so they hold
across every instance. Before a call a rate-limit rule matches, the SDK asks
trAIce to count it; a refusal throws `TraiceEnforcementError` with action
`RATE_LIMIT` and `retryAfterMs`. Once a strictly capped budget passes 90% of its
limit, the SDK asks trAIce to check each call the cap applies to, right before
the provider call (cache hits make no check). trAIce refuses a call whose
estimated cost would pass the limit, and the SDK throws `TraiceEnforcementError`
with action `DENY` and `reason.strictCap` set to `true`. The SDK sends the
model, provider, feature, user, and rough token counts, never the request text.
Both checks wait at most a few hundred milliseconds and let the call through if
trAIce does not answer, unless a strict cap is set to block calls when trAIce is
unavailable. Pass `userId` in the context for per-user limits and caps.
`getRateLimitStats()` and `getStrictCapStats()` report the counts.

Load-balancing rules spread calls across your own provider keys: the SDK passes
the alias of the key to use to your provider callback as `options.keyAlias`,
your callback maps it to a client (trAIce never sees keys), and a key the
provider rate-limits rests while the call moves to the next key.
`getLoadBalanceStats()` reports the counts.

Swap and downgrade rules execute only when the cached rules response includes a
current experiment for the exact feature, source model, and target model. The
experiment must meet the required equivalence and maximum quality-drop limits. The SDK passes
the rewritten request to the callback and reports the experiment and verifiable
token cost basis in the Decision Record.

Route rules have the same evidence contract and additionally require a non-empty
model allowlist containing the one configured target. The SDK never chooses a
model autonomously and is not a provider gateway.

Experiment-derived rules also carry an explicit `sourceModel` guard. The SDK
passes through when the live request model differs from the model that was
validated, even if another experiment exists for the same feature and target.

Controlled model rollouts assign each eligible request locally from the cached
policy. Pass a non-PII `rolloutKey` in the enforcement context to keep an
account, conversation, or user on one arm as the percentage grows:

```ts
await cloud.enforceRequest(request, providerCall, {
  feature: "support",
  provider: "openai",
  rolloutKey: account.id,
});
```

The raw key never leaves the process. The SDK reports only the deterministic
bucket, arm, policy revision, a request-scoped correlation ID, and attempt
health. Successful, failed, and source-fallback outcomes include available
provider and retry provenance. Without `rolloutKey`, assignment is per request.
Candidate failures make at most one source fallback call when the rollout
policy enables it.

A fallback rule calls the original model first. After a provider error it makes
one call with the configured fallback model. If that call also fails, the SDK
rethrows the original provider error and does not add another retry.

A fallback rule can also set limits in its action parameters:

- `timeoutMs` (1 to 120000): give up on a call after this long. The original
  call and the fallback call each get their own deadline.
- `retryOn`: which failures lead to a retry or the fallback: `timeout`, `429`,
  `5xx`, or `error` for any failure (the default). A failure the list does not
  cover is thrown without a fallback.
- `maxRetries` (0 to 5, default 0) and `backoffMs` (default 250): retry the
  original model this many times, with jittered exponential backoff, before
  falling back.

The provider callback receives `{ signal }` as an optional second argument.
Forward it so a call past its deadline stops instead of finishing in the
background:

```ts
await cloud.enforceRequest(request, (effective, { signal } = {}) =>
  openai.chat.completions.create(effective, { signal }),
);
```

Fallback decisions report the failure type, the number of attempts on the
original model, and the fallback call's latency.

Call `warmEnforcement()` during application startup. Request-path evaluation
reads only the in-memory rules and evidence cache. A cold or expired cache
passes the request through immediately and refreshes in the background.

Run the enforcement smoke harness against the workspace saved by the collector.
It uses a simulated provider, so it does not incur model spend:

```sh
pnpm --filter @traice/sdk run test:enforcement
```

Set `TRAICE_API_KEY` and optionally `TRAICE_API_URL` to use a different
workspace. Set `OPENAI_API_KEY` to make a small real call. Use `TRAICE_MODEL`,
`TRAICE_FEATURE`, and `TRAICE_RETRY_COUNT` to match a rule. Set
`TRAICE_FAIL_MODEL` to simulate a primary error and test fallback.

For exact caching, the request hash includes the complete normalized request
and is scoped to the workspace API key and rule. Use `{ bypass: true }` for all
request enforcement, or the `x-traice-cache-bypass: 1` header for a cache-only
bypass. Streaming requests are never cached. The existing
`enforceExactCache()` method remains available for cache-only integrations.

Semantic caching is opt-in and process-local. Supply an embedding function that
uses infrastructure and credentials controlled by your application:

```ts
const cloud = new CloudAdapter({
  apiKey: process.env.TRAICE_API_KEY!,
  semanticCache: {
    embed: async (text) => myEmbeddingClient.embed(text),
    timeoutMs: 1_000,
    maxEntries: 250,
  },
});
```

The SDK sends no request text or response content to trAIce. By default the
embedder receives the normalized request; set `semanticCacheText` in the
enforcement context to supply a smaller approved representation. Entries are
scoped to the workspace, rule, and requested model, bounded by an LRU limit,
and governed by the rule TTL and similarity threshold. Streaming, explicit
bypass, missing configuration, invalid input, embedding errors, and embedding
timeouts call the provider normally. `getSemanticCacheStats()` exposes local
hits, misses, bypasses, failures, size, hit rate, and estimated savings.

### Safety checks

Safety-check rules (enforcement protocol 6) look for personal data, secrets or
prompt-injection phrasing in the text a request sends, or ask a moderation
endpoint about it. `enforceRequest()` runs every matching rule before any
other rule:

- **Redact** replaces each match with a marker such as `[EMAIL]` or `[SECRET]`
  in a copy of the request. The provider call and the exact-cache key see the
  redacted copy; your request object is not changed.
- **Block** throws `TraiceEnforcementError` with action `SAFETY_CHECK` before
  any provider call. Its `reason` names the check and the finding types with
  counts, never the text.
- **Flag**, and any rule in preview, sends the request unchanged.

The checks read OpenAI chat, Responses and embeddings requests and Anthropic
messages requests. The SDK tells them apart from the request (`messages`,
`input`, a top-level `system`, and `provider: "anthropic"` in the context).
Set `safetyShape` in the context to name the shape yourself. Other request
shapes pass through unchanged and are counted as `uninspected` in
`getSafetyStats()`. Model answers and streamed answers are not checked.

Personal data, secrets and prompt-injection checks run in your process and
need no configuration. Moderation rules need a moderation call, either your own
function or OpenAI's moderation endpoint with your key:

```ts
const cloud = new CloudAdapter({
  apiKey: process.env.TRAICE_API_KEY!,
  safety: {
    // Return OpenAI's moderation response shape: { results: [{ categories }] }.
    moderate: async (input, { signal }) => myModerationClient.check(input, { signal }),
    // Or let the SDK call https://api.openai.com/v1/moderations itself:
    // openaiApiKey: process.env.OPENAI_API_KEY,
  },
});
```

The moderation call has the rule's time limit. When it fails, times out or is
not configured, the rule's choice applies: let the call through and record it,
or block it. Neither the text nor your keys are sent to trAIce: each rule that
found something posts one decision with its outcome and the finding types and
counts.

## Enforcement decision core

`decide(request, rules, context)` is the pure, synchronous rule planner used by
the exact-cache wrapper. It evaluates rule state, priority, request conditions,
model allowlists, and optional equivalence evidence without network or file I/O.
It returns either `PASS_THROUGH` or an active/shadow decision with a structured
reason. The SDK exports its request, rule, context, and decision types for
custom wrappers and deterministic tests.

This API plans a decision; it does not itself call a model provider.
`CloudAdapter.enforceRequest()` executes exact-cache, semantic-cache, deny,
retry-cap, swap, downgrade, route, and fallback decisions under the contracts
described above.

## Privacy

Prompts and outputs are not required for cost attribution. Only pass `prompt` or `output` when your workspace has explicitly opted into sample capture.

### Data collection settings

Workspace owners and admins choose what trAIce stores in Settings > Data
collection. The cloud adapter reads those settings with its policy poll
(`GET /api/v1/policy`, every minute) and applies them before sending, so
turned-off data never leaves your process:

- end-user, customer and session ids the workspace does not store are left
  out, with their copies in `metadata` and `tags`. Ids kept as a pseudonym are
  still sent; trAIce makes the pseudonym;
- `metadata` holds only the listed keys when the workspace keeps a list, or
  only the keys trAIce reads for its own features when it keeps none;
- error messages and prompt fingerprints are left out for the features where
  they are off;
- prompt and answer content is sent only for the features trAIce samples. The
  sampling share is applied by trAIce.

Until the policy has been read, the adapter sends what it always sent, and
trAIce removes what the settings turn off on ingest. If a later policy cannot
be read, the last one stays. `getCollectionPolicy()` returns the settings in
use.
