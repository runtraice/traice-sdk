---
"@traice/collector": minor
---

On Windows, setup now starts the collector with a per-user Task Scheduler task instead of a VBScript Startup launcher, which some endpoint security tools block. The task needs no Administrator access. It starts a hidden supervisor that restarts the collector 5 seconds after it exits and never starts a second copy. Setup stops an older running collector and removes the Startup launcher, and falls back to the launcher only when Task Scheduler refuses the task. On every platform, setup now waits up to 20 seconds for the collector to answer and says so when it does not.
