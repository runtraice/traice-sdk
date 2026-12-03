---
"@traice/sdk": minor
---

Outcome signals and the workspace's data collection settings (trAIce PRDs 40 and 41).

- **`callId`:** `meter()`, `CostMeter.record()` and the event types take your own id for a call. It is sent as the call's `externalId`, so you can name the call later.
- **`reportOutcome()`:** reports what happened after a call (`callId`), a run (`runId`) or a session (`sessionId`): `resolved`, `accepted`, `thumbs_up`, `edited`, `rejected`, `escalated`, `retried`, `abandoned` or `thumbs_down`, with an optional score and time. Signals are queued on the cloud adapter and sent with its flush to `POST /api/v1/outcomes`, retried like events, each with a `signalId` so a resend is stored once. `CloudAdapter.reportOutcome()` does the same on one adapter, and delivery stats gain four outcome counters.
- **Data collection settings:** the cloud adapter reads `collection` from its policy poll and leaves out what the workspace turned off before sending: dropped ids and their metadata copies, unlisted metadata keys, error messages and prompt fingerprints where off, and content outside the sampled features. Until the policy is read it sends what it always sent. `getCollectionPolicy()` returns the settings in use.
