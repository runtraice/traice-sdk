import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { logoutCollector } from "./auth";
import { loadCollectorConfig, resolveConfigPath } from "./config";
import { deleteCollectorCredential } from "./credentials";
import { resolveHome } from "./fs";
import { collectorServiceDefinitionPath } from "./service";
import { claudeCodeEnv, unpatchCodexToml } from "./settings";
import type { CollectorConfig } from "./types";

export interface CollectorUninstallResult {
  dryRun: boolean;
  /** What was removed or changed, in order, or what would be in a dry run. */
  actions: string[];
  /** What was left in place, and why. */
  kept: string[];
}

export interface CollectorUninstallOptions {
  configPath?: string;
  /** Keep the config and credentials, so a later setup can reuse them. */
  keepConfig?: boolean;
  dryRun?: boolean;
}

interface UninstallDependencies {
  platform?: NodeJS.Platform;
  home?: string;
  appData?: string;
  uid?: number;
  run?: (command: string, args: string[]) => { status: number | null; stdout: string };
  logout?: typeof logoutCollector;
  deleteCredential?: typeof deleteCollectorCredential;
  fetchImpl?: typeof fetch;
}

const WINDOWS_TASK_NAME = "trAIce Collector";

/**
 * Stops the background collector and removes what setup installed: the service definition, the
 * pinned runtime, logs, the telemetry settings setup wrote into Claude Code and Codex, and, unless
 * keepConfig is set, the config, local data and credentials (browser authorizations are revoked
 * on the server too, when it answers).
 */
export async function uninstallCollector(
  options: CollectorUninstallOptions = {},
  dependencies: UninstallDependencies = {},
): Promise<CollectorUninstallResult> {
  const platform = dependencies.platform ?? process.platform;
  const home = dependencies.home ?? homedir();
  const run = dependencies.run ?? runUninstallCommand;
  const dryRun = Boolean(options.dryRun);
  const configPath = resolveConfigPath(options.configPath);
  const collectorDir = resolve(home, ".traice/collector");
  const actions: string[] = [];
  const kept: string[] = [];

  let config: CollectorConfig | undefined;
  try {
    config = existsSync(configPath) ? loadCollectorConfig(configPath) : undefined;
  } catch (error) {
    kept.push(`Config ${configPath} could not be read (${errorMessage(error)}); agent settings were left unchanged.`);
  }

  const remove = (path: string, label: string) => {
    if (!existsSync(path)) return;
    actions.push(`Remove ${label}: ${path}`);
    if (!dryRun) rmSync(path, { recursive: true, force: true });
  };
  const execute = (label: string, command: string, args: string[]) => {
    actions.push(label);
    if (!dryRun) run(command, args);
  };

  // 1. Stop the background collector and remove its definition.
  const definitionPath = collectorServiceDefinitionPath({ platform, home, appData: dependencies.appData });
  if (platform === "darwin" && definitionPath) {
    if (existsSync(definitionPath)) {
      const domain = `gui/${dependencies.uid ?? process.getuid?.() ?? 0}`;
      execute("Stop the LaunchAgent", "launchctl", ["bootout", domain, definitionPath]);
    }
    remove(definitionPath, "LaunchAgent");
  } else if (platform === "linux" && definitionPath) {
    if (existsSync(definitionPath)) {
      execute("Stop and disable the systemd user service", "systemctl", [
        "--user",
        "disable",
        "--now",
        "traice-collector",
      ]);
    }
    remove(definitionPath, "systemd user service");
    if (actions.length > 0) execute("Reload systemd user services", "systemctl", ["--user", "daemon-reload"]);
  } else if (platform === "win32" && definitionPath) {
    // Remove the restart script first: once it is gone, its loop ends when the collector stops.
    remove(resolve(collectorDir, "service/traice-collector.cmd"), "restart script");
    remove(definitionPath, "Startup launcher");
    // Early versions used a scheduled task.
    if (run("schtasks.exe", ["/Query", "/TN", WINDOWS_TASK_NAME]).status === 0) {
      execute("Stop the scheduled task", "schtasks.exe", ["/End", "/TN", WINDOWS_TASK_NAME]);
      execute("Delete the scheduled task", "schtasks.exe", ["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"]);
    }
    execute("Stop running collector processes", "powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      windowsStopCollectorScript(process.pid),
    ]);
  }

  // 2. Undo the telemetry settings setup wrote into the coding agents.
  if (config) {
    const listen = { listenHost: config.listenHost, listenPort: config.listenPort };
    const claudeSettings = resolve(resolveHome(config.claudeHome ?? "~/.claude"), "settings.json");
    const settings = existsSync(claudeSettings) ? readJson(claudeSettings) : undefined;
    if (settings) {
      const next = unpatchClaudeSettings(settings, listen);
      const endpoint = (settings.env as Record<string, unknown> | undefined)?.OTEL_EXPORTER_OTLP_ENDPOINT;
      if (next !== settings) {
        actions.push(`Remove the trAIce telemetry settings from ${claudeSettings}`);
        if (!dryRun) writeFileSync(claudeSettings, `${JSON.stringify(next, null, 2)}\n`);
      } else if (typeof endpoint === "string") {
        kept.push(`${claudeSettings}: its telemetry endpoint ${endpoint} is not this collector's, so it was left.`);
      }
    }
    const codexConfig = resolve(resolveHome(config.codexHome ?? "~/.codex"), "config.toml");
    if (existsSync(codexConfig)) {
      const current = readFileSync(codexConfig, "utf8");
      const next = unpatchCodexToml(current);
      if (next !== current) {
        actions.push(`Remove the trAIce telemetry block from ${codexConfig}`);
        if (!dryRun) writeFileSync(codexConfig, next);
      }
    }
  }

  // 3. Credentials and config.
  if (options.keepConfig) {
    if (existsSync(configPath)) kept.push(`Config and credentials kept (--keep-config): ${configPath}`);
  } else if (config) {
    for (const [name, destination] of Object.entries(config.destinations ?? {})) {
      if (!destination.credential) continue;
      if (destination.authorization?.type === "oauth") {
        actions.push(`Sign out of destination "${name}" and revoke its browser authorization`);
        if (!dryRun) {
          const result = await (dependencies.logout ?? logoutCollector)(
            configPath,
            dependencies.fetchImpl ?? fetch,
            name,
          );
          if (!result.remoteRevoked) {
            kept.push(
              `Destination "${name}": the server grant could not be revoked. Revoke it in trAIce under Connected collectors.`,
            );
          }
        }
      } else {
        actions.push(`Delete the stored credential for destination "${name}"`);
        if (!dryRun) await (dependencies.deleteCredential ?? deleteCollectorCredential)(destination.credential);
      }
    }
  }

  // 4. Files setup created.
  remove(resolve(collectorDir, "runtime"), "collector runtime");
  remove(resolve(collectorDir, "service"), "service folder");
  remove(resolve(collectorDir, "logs"), "logs");
  if (!options.keepConfig) {
    if (configPath === resolve(collectorDir, "config.json")) {
      remove(collectorDir, "collector config and local data");
    } else {
      remove(configPath, "collector config");
    }
    const traiceDir = dirname(collectorDir);
    if (!dryRun && existsSync(traiceDir) && readdirSync(traiceDir).length === 0) rmSync(traiceDir, { recursive: true });
  }

  return { dryRun, actions, kept };
}

export function formatUninstallResult(result: CollectorUninstallResult): string {
  const lines: string[] = [];
  if (result.actions.length === 0) {
    lines.push("Nothing to remove: the trAIce collector is not installed for this user.");
  } else {
    lines.push(result.dryRun ? "Uninstall would:" : "Uninstalled the trAIce collector:");
    for (const action of result.actions) lines.push(`- ${action}`);
  }
  for (const note of result.kept) lines.push(`Kept: ${note}`);
  if (!result.dryRun && result.actions.length > 0) {
    lines.push("Restart Claude Code and Codex so they stop sending telemetry to the collector.");
  }
  return lines.join("\n");
}

/**
 * Removes the variables setup added to Claude Code's settings, only where they still hold the
 * values setup wrote, and drops `env` when nothing else is in it.
 */
export function unpatchClaudeSettings(
  settings: Record<string, unknown>,
  listen: { listenHost: string; listenPort: number },
): Record<string, unknown> {
  const env = settings.env;
  if (!env || typeof env !== "object") return settings;
  const current = env as Record<string, unknown>;
  const ours = claudeCodeEnv({ ...listen, includePrompts: false });
  if (current.OTEL_EXPORTER_OTLP_ENDPOINT !== ours.OTEL_EXPORTER_OTLP_ENDPOINT) return settings;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(current)) {
    const ourValue = key === "OTEL_LOG_USER_PROMPTS" ? ["0", "1"] : [ours[key]];
    if (key in ours && ourValue.includes(value as string)) continue;
    next[key] = value;
  }
  const rest = { ...settings };
  delete rest.env;
  return Object.keys(next).length > 0 ? { ...rest, env: next } : rest;
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Stops the hidden restart loop and the collector it started: every process whose command line
 * runs from the collector's runtime or service folder. This uninstall runs through npx from the
 * npm cache, so it does not match.
 */
export function windowsStopCollectorScript(currentPid: number): string {
  return [
    "Get-CimInstance Win32_Process",
    `| Where-Object { $_.ProcessId -ne ${currentPid} -and $_.CommandLine -match '\\.traice[\\\\/]collector[\\\\/](runtime|service)[\\\\/]' }`,
    "| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
  ].join(" ");
}

function runUninstallCommand(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 20_000 });
  return { status: result.status, stdout: result.stdout ?? "" };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
