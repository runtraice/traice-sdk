---
"@traice/sdk": minor
---

The SDK's own cost figures now match trAIce's rate card (checked 9 and 19 Nov 2026). Stored spend on trAIce was already priced from the rate card; this changes only what the SDK reports locally: `calculateCost()`, `meter()` events before delivery, the local dashboard, the CLI and `optimizeModels()`.

- **Google Vertex AI and Gemini API:** a new `google-vertex` table prices Gemini 2.5 Pro, Flash and Flash-Lite, Gemini 3 Flash Preview, 3.1 Flash-Lite, 3.1 Pro Preview and 3.5 Flash, with cache reads at Vertex AI's listed cached rate. These calls used to cost $0 with a "No pricing found" warning. The provider names `google`, `vertex`, `vertex-ai`, `vertex_ai` and `gemini` use the same table.
- **Claude:** current models are listed (Fable 5 and 5.1, Mythos 5.1, Opus 4.1 to 5.5, Sonnet 4.5 to 5.5, Haiku 5.5) with their cache read and 5-minute cache write rates. Haiku 4.5 is corrected from $0.80 / $4 to $1 / $5 per 1M tokens.
- **OpenAI:** GPT-5, GPT-5 mini and nano, GPT-4.1 and its mini and nano, o4-mini, GPT-6 Luna, GPT-6.1 Terra, GPT-5.5 Pro and the text-embedding models are listed. o3 is corrected from $10 / $40 to $2 / $8, GPT-5.6 Terra from $2.50 / $15 to $2 / $12, and GPT-5.6 Luna from $1 / $6 to $0.20 / $1.20.
- **Model names with a release stamp:** a dated or numbered snapshot (`claude-sonnet-4-5-20250929`, `gpt-4.1-2025-04-14`, `gemini-2.5-flash-001`) is priced as the listed model when only that is listed. An exact row still wins, and a different model never borrows a price.
- **`optimizeModels()`** compares against the larger table, so it can suggest the newly listed models, and it never suggests an embedding model for a feature that writes text.
