---
"@traice/sdk": minor
---

Safety checks (enforcement protocol v6, trAIce ADR 0033). `CloudAdapter` now polls rules with `X-Traice-Enforcement-Version: 6` and receives `SAFETY_CHECK` rules. `enforceRequest()` runs every matching rule before rate limits, caps, caches, swaps and fallbacks. It reads OpenAI chat, Responses and embeddings requests and Anthropic messages requests; set `safetyShape` in the context to name the shape. Other shapes pass through unchanged and are counted as `uninspected`.

- **Checks:** personal data (email, phone, card numbers checked with Luhn, IBANs checked with mod-97, US Social Security numbers), secrets (OpenAI, Anthropic, AWS, Google, GitHub, Slack and Stripe keys, private key blocks, JWTs and bearer tokens) and prompt-injection phrasing run in your process. Moderation rules call your `safety.moderate` function, or OpenAI's moderation endpoint with `safety.openaiApiKey`, within the rule's time limit. Without either, the rule's `onError` choice applies.
- **Responses:**
  - redact sends a redacted copy on, so the exact-cache key and the provider call see the redacted text;
  - block throws `TraiceEnforcementError` with action `SAFETY_CHECK` before any provider call, naming the check and the finding types with counts;
  - flag, and rules in preview, change nothing.
- **Decisions:** each rule that found something posts one decision with its outcome and finding counts, never the text.
- **Internals:** `decide()` skips safety rules. The SDK's matching and detectors follow trAIce, with conformance cases in `safety-v1.json`; they are not exported. `getSafetyStats()` reports checked, redacted, blocked, flagged and uninspected requests.
