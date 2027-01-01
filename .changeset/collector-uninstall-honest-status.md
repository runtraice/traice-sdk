---
"@traice/collector": minor
---

Add `uninstall`, which stops the background collector and removes what setup installed: the start-at-login entry, runtime, logs, config, local queues, credentials, and the telemetry settings setup added to Claude Code and Codex. `--dry-run` lists the changes and `--keep-config` keeps the config and credentials. On Windows, `status` now asks the local listener whether the collector runs and reports "installed, but not running" with the next step, including when a security tool has emptied the Startup launcher.
