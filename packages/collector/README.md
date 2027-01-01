# @traice/collector

Local coding-agent usage collector for trAIce Internal Spend.

## Interactive setup

```sh
npx @traice/collector@latest setup
```

Setup detects Codex and Claude Code, lets you select agents and workspace destinations, confirms attribution and local
changes, patches each selected agent, and installs one background user service. It starts OAuth 2.0 device
authorization when no suitable destination exists.

Restart every running coding-agent session after setup. Existing sessions do not reload telemetry settings.

Setup does not import local history by default. Add `--backfill-days 7` to offer an optional Codex import:

```sh
npx @traice/collector@latest setup --backfill-days 7
```

Local JSONL history can contain gaps, so live telemetry remains the source of truth.

## Destinations and routing

One browser authorization can connect multiple workspaces. Every workspace is stored as a separate destination with
its own scoped credential, durable queue, retries, and deduplication boundary.

```sh
npx @traice/collector@latest destination list
npx @traice/collector@latest route list
npx @traice/collector@latest route set codex live-demo sandbox
npx @traice/collector@latest route set claude-code live-demo
```

`route list` prints a readable agent-to-workspace map, including the account and server behind every destination.

Override routing for one repository or worktree:

```sh
npx @traice/collector@latest route set codex sandbox --folder "$PWD"
npx @traice/collector@latest route set all sandbox --folder "$PWD"
npx @traice/collector@latest route explain --agent codex --folder "$PWD"
npx @traice/collector@latest route remove --agent codex --folder "$PWD"
```

Folder routes match the selected directory and all descendants, including nested repositories and worktree
directories. Add a separate rule for a linked worktree outside that directory tree. Precedence is explicit command
override, longest matching folder route, per-agent route, then the single configured destination. At the same folder,
an agent-specific rule wins over `all`. `route explain` shows the winning rule and its complete fallback chain.
`route list` marks an agent without a default as unresolved, while `status` reports resolved and unresolved local
sessions when folder rules exist.

See the public [Collector Routing guide](https://runtraice.github.io/traice-sdk/docs/collector-routing) for exact
precedence, worktree behavior, missing session folders, backfill, and machine-readable output.

Add one explicitly named destination:

```sh
npx @traice/collector@latest auth login --destination sandbox --workspace sandbox
```

For a remote host, print one copy-ready approval URL with the intended workspace, account, and device name prefilled:

```bash
npx @traice/collector@latest auth login --no-browser \
  --destination production \
  --workspace production-operations \
  --identity alex@example.com \
  --device-name "Alex workstation"
```

New authorization defaults to the production trAIce service and never inherits another destination's deployment.

## Repository benchmarks

Benchmark initialization, recording, activity reduction, and local comparison work without an account. Uploading a
durable private draft authorizes the signed-in account, not a workspace:

```sh
npx @traice/collector@latest benchmark upload
```

Upload opens the browser automatically when a My Benchmarks credential is missing. For a remote host, run
`benchmark login --no-browser --identity you@example.com --device-name "Build host"` first. The resulting credential
has only `benchmarks:write`, is not added to live collector routes, and cannot ingest general usage or publish reports.

## Opt-in task context

Identity and task context can be scoped to one destination. Nothing beyond normal usage metadata is added until the
user runs `context set`.

```sh
npx @traice/collector@latest context set \
  --destination engineering-workspace \
  --employee-email engineer@example.com \
  --role "Staff Engineer" \
  --department Engineering \
  --repository auto \
  --description "Improve collector attribution" \
  --labels-json '{"workType":"product","priority":"p1"}'

npx @traice/collector@latest context show --destination engineering-workspace
npx @traice/collector@latest context clear --destination engineering-workspace
```

`--repository auto` reads the current local Git remote only when explicitly requested. Descriptions are limited to
280 characters. Labels must be a JSON object and are limited to 24 keys, three nesting levels, 2 KiB, 256 characters
per string, and 20 items per array. Secret-looking keys and values are redacted. The complete manual context is capped
at 4 KiB.

Context is added to the same internal-usage row as model, token, and cost data, so existing spend reporting attributes
the cost to the selected labels. This command does not ask an LLM to classify work and does not collect prompts or raw
OTLP payloads. Historical backfill keeps destination identity, role, and department, but excludes the current task
description, repository, and labels so old work is not mislabeled.

Local applications can also send normalized platform usage to
`http://127.0.0.1:4318/v1/internal-usage`. The endpoint accepts a bounded `{ "events": [...] }` payload, applies the
collector's destination routing and identity policy, and uses the same durable per-destination outboxes. It is intended
for trusted applications on the same device and is never exposed beyond the collector's loopback listener.

## Health, service, and updates

```sh
npx @traice/collector@latest status
npx @traice/collector@latest update --check
npx @traice/collector@latest update
```

By default, `status` checks every unique destination used by configured agent and folder routes. Each destination
reports its credential and authenticated server access separately. Use `status --destination <name>` for a focused
check.

The service starts at user login and restarts on failure:

- macOS: a `launchd` LaunchAgent
- Linux: a `systemd --user` service
- Windows: a per-user Task Scheduler task that starts at sign-in, or the hidden Startup launcher where Task Scheduler
  refuses it

Administrator access is not required. The service runs an exact installed package version. `status` reports when the
CLI and service versions differ. On Windows, `status` asks the local listener whether the collector runs, and reports
"installed, but not running" with the next step when it does not, including when a security tool has emptied the
Startup launcher. Setup also waits up to 20 seconds for the collector to answer and says so when it does not. Config inspection does not persist a schema migration underneath an older service,
and commands that change destinations or routes refresh an outdated installed service automatically. `update`
installs the latest stable runtime and restarts the service explicitly.

## Uninstall

```sh
npx @traice/collector@latest uninstall --dry-run
npx @traice/collector@latest uninstall
```

`uninstall` stops the background collector and removes its start-at-login entry, runtime, logs, config, local queues,
and credentials, and revokes browser authorizations when the server answers. It removes the telemetry settings setup
added to Claude Code and Codex and keeps the user's other settings. `--keep-config` keeps the config and credentials
for a later setup. `--dry-run` lists what would change. IT administrators can read
[Collector for IT Administrators](https://runtraice.github.io/traice-sdk/docs/collector-it-admins) for paths, processes, and network
endpoints.

## Durable delivery

The listener binds to `127.0.0.1:4318`. It writes accepted telemetry to an isolated destination outbox under
`~/.traice/collector/state/` before returning HTTP 202. Queues survive restarts. A failing destination does not block
the others. Each outbox retains at most 10,000 events.

Run in the foreground only when another process manager owns the collector:

```sh
npx @traice/collector@latest collect
```

## Codex backfill

Inspect local history without sending it:

```sh
npx @traice/collector@latest backfill codex --since 14d --dry-run
```

Upload a bounded window:

```sh
npx @traice/collector@latest backfill codex --destination live-demo --since 7d
```

Without `--destination`, Codex backfill uses the same folder and agent routing rules as live collection. Backfill uses
stable source event IDs and paginated live-only reconciliation. Repeated or interrupted uploads are retry-safe.
Duplicates do not increase stored usage or spend.

## Repository benchmark activity

For the complete Baseline-versus-Candidate workflow, exact agent prompt, upload boundary, and public-report privacy
model, read the [Repository Benchmarks guide](https://runtraice.github.io/traice-sdk/docs/repository-benchmarks).

Repository benchmarks can capture a privacy-safe summary of Codex tool activity from local OpenTelemetry logs:

```sh
npx @traice/collector@latest benchmark observe start --variant baseline
# Run the public benchmark prompts.
npx @traice/collector@latest benchmark observe stop
```

Repeat for `--variant candidate`. The collector records only fixed activity categories, counts, aggregate duration,
and failed counts. Codex tool events can contain commands, arguments, output, and paths. Those raw fields are inspected
only on the device for classification and are not written to the benchmark manifest or uploaded report. Only one
activity capture can run on a device at a time, so avoid unrelated Codex work until it is stopped.

## Credentials

Non-secret configuration lives at `~/.traice/collector/config.json`. Renewable credentials are stored in macOS
Keychain, Windows Credential Manager, or Linux Secret Service. If a native store is unavailable, `auto` mode uses a
user-only protected file and reports the fallback.

Folder paths are read from local session metadata and remain in the local collector config. They are used only to
choose an already-authorized destination and are not added to uploaded events.

For SSH:

```sh
npx @traice/collector@latest setup --no-browser
```

For unattended API-key automation:

```sh
printf '%s\n' "$TRAICE_API_KEY" |
  npx @traice/collector@latest install codex \
    --destination ci \
    --api-key-stdin \
    --patch-settings
```

The API key is stored through the selected credential backend, not in `config.json`. Avoid passing secrets directly
on a shared command line.

See the public [Collector Configuration guide](https://runtraice.github.io/traice-sdk/docs/collector-configuration)
for the configuration model, schema compatibility, backups, and local data boundary.

## Important options

| Option                        | Purpose                                               |
| ----------------------------- | ----------------------------------------------------- |
| `--agent <agent>`             | Preselect an agent in setup; repeat for more than one |
| `--destination <name>`        | Select a workspace destination                        |
| `--workspace <slug-or-id>`    | Preselect a workspace during setup or explicit login  |
| `--server-url <url>`          | Use another trAIce deployment                         |
| `--employee-email <email>`    | Set employee attribution                              |
| `--team-name <name>`          | Set reporting team                                    |
| `--seat-monthly-usd <amount>` | Record an optional subscription commitment            |
| `--backfill-days <1-30>`      | Offer an optional bounded Codex history import        |
| `--no-service`                | Skip background service installation                  |
| `--no-browser`                | Print the authorization URL instead of opening it     |
| `--credential-store <mode>`   | Select `auto`, `keyring`, or `file`                   |
| `--json`                      | Print machine-readable output                         |

Run `npx @traice/collector@latest help <command>` for the full CLI reference.
