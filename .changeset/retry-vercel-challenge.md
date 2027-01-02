---
"@traice/sdk": patch
"@traice/collector": patch
---

Keep and retry events when Vercel's bot protection challenges a request. trAIce is hosted on Vercel, which can answer a server's request with a challenge (a 403 with `x-vercel-mitigated: challenge`) before trAIce sees it. The SDK used to count that batch as refused and drop it; it now keeps the batch queued and sends it again, for events and outcome signals, and `getDeliveryStats()` counts it as `challenged`. The collector already kept its events and now retries a challenged request right away. trAIce's own refusals, such as an invalid API key, are handled as before.
