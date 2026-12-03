---
"@traice/sdk": minor
---

`getPrompt()` reads prompts kept in trAIce's prompt registry (trAIce ADR 0039), by label (default `production`) or exact version, with a key that has the `prompts:read` scope.

- **Result:** the template with every `{{name}}` variable filled (`text`), the version, label, model and parameters, and `meter` tags (`promptName`, `promptVersion`) to pass to `meter()` so trAIce reports cost per version.
- **Caching:** copies are fresh for 60 seconds, concurrent reads share one request, a stale copy is served while it refreshes with `If-None-Match`, and the last good copy is kept when trAIce cannot be reached. A failed refresh waits 10 seconds before the next try.
- **Fallback:** an optional `fallback` template is used only when nothing is cached and trAIce cannot answer; those calls are tagged `promptVersion: "fallback"`. A prompt or label that does not exist still throws.
- **Other exports:** `PromptClient` for use without `configure()`, `renderPrompt()`, `promptVariables()`, `MissingPromptVariablesError` and `PromptRequestError`.
