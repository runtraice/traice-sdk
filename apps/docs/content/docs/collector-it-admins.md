---
title: Collector for IT Administrators
excerpt: What the collector installs, where it writes, what it connects to, and how to allow or remove it.
section: Internal spend
sectionOrder: 3
order: 7
---

# Collector for IT Administrators

This page is for the people who approve software on employee devices. It lists what `@traice/collector` installs, the
files it writes, the network connections it makes, and how to allow it in an endpoint security tool or remove it.

The collector is an open source npm package (MIT). It runs as the signed-in user. It never needs Administrator or root
access.

## What it does

The collector receives usage telemetry from Claude Code and Codex on the same device, over a listener bound to
`127.0.0.1:4318`. It normalizes that telemetry into usage events (model, token counts, cost, timestamps, and the
identity the employee confirmed at setup) and sends them to the trAIce workspace over HTTPS. Prompt text is not sent
unless the employee opts in with `--include-prompts` at setup.

## What setup installs

Setup installs one exact collector version into the user's home folder and starts it at sign-in.

| Item                   | macOS                                                           | Linux                                                                   | Windows                                                                                                                     |
| ---------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Pinned runtime         | `~/.traice/collector/runtime/versions/<version>/`               | same                                                                    | `%USERPROFILE%\.traice\collector\runtime\versions\<version>\`                                                               |
| Config and local queue | `~/.traice/collector/config.json`, `state/`                     | same                                                                    | `%USERPROFILE%\.traice\collector\config.json`, `state\`                                                                     |
| Logs                   | `~/.traice/collector/logs/`                                     | same                                                                    | `%USERPROFILE%\.traice\collector\logs\collector.log`, `collector.err`                                                       |
| Start at sign-in       | LaunchAgent `~/Library/LaunchAgents/com.traice.collector.plist` | `systemd --user` unit `~/.config/systemd/user/traice-collector.service` | Startup launcher `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\trAIce Collector.vbs`                             |
| Restart on failure     | `launchd` KeepAlive                                             | `Restart=on-failure`                                                    | `%USERPROFILE%\.traice\collector\service\traice-collector.cmd`, a loop that restarts the collector 5 seconds after it exits |
| Credential             | Keychain item, service `trAIce Collector`                       | Secret Service item, service `trAIce Collector`                         | Windows Credential Manager entry, service `trAIce Collector`                                                                |

If the operating system credential store is unavailable, the credential goes in a user-only file next to the config
(`credentials-*.json`) instead. Setup never puts a credential in the LaunchAgent, the systemd unit, the Startup
launcher, or the restart script.

Setup also adds telemetry settings to the coding agents, so they send usage to the local listener:

- Claude Code: the `env` block of `~/.claude/settings.json` (`CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_*` variables
  pointing at `http://127.0.0.1:4318`)
- Codex: an `[otel]` block in `~/.codex/config.toml`, between `# BEGIN trAIce Collector Codex OTel` and
  `# END trAIce Collector Codex OTel`

### Windows processes

At sign-in, Windows runs the Startup launcher with `wscript.exe`. The launcher starts the restart script hidden, and
the restart script runs:

```text
"<node.exe>" "%USERPROFILE%\.traice\collector\runtime\versions\<version>\node_modules\@traice\collector\dist\cli.cjs" collect --config "%USERPROFILE%\.traice\collector\config.json"
```

The process tree is `wscript.exe`, then `cmd.exe` (running `traice-collector.cmd`), then `node.exe`. The `node.exe` is
the one already installed on the device (the Node.js that ran setup).

## Network connections

| Destination                                                           | Why                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------- |
| `127.0.0.1:4318` (inbound, loopback only)                             | Claude Code and Codex send telemetry to the collector |
| `https://www.runtraice.com/api/v1/internal-usage`                     | Sends usage events                                    |
| `https://www.runtraice.com/api/v1/collector/me`                       | Checks the credential and signs the device out        |
| `https://www.runtraice.com/api/oauth/device/code`, `/api/oauth/token` | Browser sign-in, and token refresh                    |
| `https://registry.npmjs.org`                                          | Setup and `update` download the collector package     |

A workspace can point the collector at another trAIce server. Then that server's host replaces `www.runtraice.com`.

## Allowing it in an endpoint security tool

Some endpoint detection and response (EDR) tools block hidden script launchers. On Windows this can show up as an empty
(0 byte) `trAIce Collector.vbs`, or a `wscript.exe` that is stopped at sign-in. `status` reports both as
"installed, but not running".

To allow the collector, create an exclusion or allow rule that matches all of these:

- `wscript.exe` running `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\trAIce Collector.vbs`
- `cmd.exe` running `%USERPROFILE%\.traice\collector\service\traice-collector.cmd`
- `node.exe` running a script under `%USERPROFILE%\.traice\collector\runtime\`

Prefer rules on these exact paths over a rule for all of `wscript.exe` or `node.exe`. The file contents are plain text,
so you can read them before you allow them. After you allow it, the employee runs setup again to rewrite the launcher.

## Checking a device

```sh
npx @traice/collector@latest status
```

`status` checks the config, each destination's credential and server access, the background service, and the local
listener. On Windows, it asks the local listener whether the collector is running, and it reports "installed, but not
running" with the next step when it is not.

## Removing it

```sh
npx @traice/collector@latest uninstall
```

`uninstall` stops the background collector and removes the start-at-sign-in entry, the restart script, the pinned
runtime, the logs, the config, the local queue, and the credential. It revokes browser authorizations on the server
when the server answers. It removes the telemetry settings setup added to Claude Code and Codex, and keeps the user's
other settings. It leaves Claude Code telemetry settings that point at a different endpoint, and says so.

Options:

- `--dry-run` lists what it would remove and changes nothing
- `--keep-config` keeps the config and credential, so a later setup reuses them

Restart Claude Code and Codex afterwards so they stop sending telemetry to the local listener.
