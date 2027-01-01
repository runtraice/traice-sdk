import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { patchClaudeSettings, patchCodexToml, unpatchCodexToml } from "../src/settings";
import {
  formatCollectorStatus,
  getCollectorServiceStatus,
  reconcileWindowsServiceState,
  type CollectorStatusResult,
} from "../src/status";
import { windowsStopCollectorScript } from "../src/service";
import { formatUninstallResult, uninstallCollector, unpatchClaudeSettings } from "../src/uninstall";

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempHome(): string {
  const directory = mkdtempSync(join(tmpdir(), "traice-collector-uninstall-"));
  temporaryDirectories.push(directory);
  return directory;
}

const listen = { listenHost: "127.0.0.1", listenPort: 4318 };

function writeInstalledCollector(home: string, credentialPath: string) {
  const collectorDir = join(home, ".traice", "collector");
  mkdirSync(join(collectorDir, "runtime", "versions", "0.11.0"), { recursive: true });
  mkdirSync(join(collectorDir, "service"), { recursive: true });
  mkdirSync(join(collectorDir, "logs"), { recursive: true });
  writeFileSync(join(collectorDir, "service", "traice-collector.cmd"), "@echo off\r\n");
  writeFileSync(join(collectorDir, "logs", "collector.log"), "log\n");
  writeFileSync(credentialPath, "secret");
  const configPath = join(collectorDir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      version: 2,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      destinations: {
        default: {
          serverUrl: "https://www.runtraice.com",
          credential: { backend: "file", path: credentialPath },
        },
      },
      ...listen,
      includePrompts: false,
      enabledAgents: ["claude-code", "codex"],
      identity: {},
      sources: {},
      claudeHome: join(home, ".claude"),
      codexHome: join(home, ".codex"),
    }),
  );
  return { collectorDir, configPath };
}

describe("uninstallCollector", () => {
  it("removes the Windows launcher, files, credential, and agent settings, and keeps the user's own settings", async () => {
    const home = tempHome();
    const appData = join(home, "AppData", "Roaming");
    const startup = join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
    mkdirSync(startup, { recursive: true });
    const launcher = join(startup, "trAIce Collector.vbs");
    writeFileSync(launcher, "");
    const credentialPath = join(home, "credential.json");
    const { collectorDir, configPath } = writeInstalledCollector(home, credentialPath);

    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus", env: { MY_VAR: "1" } }));
    patchClaudeSettings({ claudeHome: join(home, ".claude"), ...listen, includePrompts: false, patch: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      patchCodexToml('model = "gpt-5"\n\n[otel]\nmy_own = true\n', { ...listen, includePrompts: false }),
    );

    const commands: Array<{ command: string; args: string[] }> = [];
    const result = await uninstallCollector(
      { configPath },
      {
        platform: "win32",
        home,
        appData,
        run: (command, args) => {
          commands.push({ command, args });
          return { status: 1, stdout: "" };
        },
      },
    );

    expect(existsSync(launcher)).toBe(false);
    expect(existsSync(collectorDir)).toBe(false);
    expect(existsSync(credentialPath)).toBe(false);
    expect(existsSync(join(home, ".traice"))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"))).toEqual({
      model: "opus",
      env: { MY_VAR: "1" },
    });
    const codex = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(codex).not.toContain("trAIce");
    expect(codex).not.toContain("otlp-http");
    expect(codex).toContain('model = "gpt-5"');
    expect(codex).toContain("my_own = true");
    expect(commands.map((entry) => entry.command)).toEqual(["schtasks.exe", "powershell.exe"]);
    expect(result.actions.join("\n")).toContain("Startup launcher");
    expect(formatUninstallResult(result)).toContain("Uninstalled the trAIce collector");
  });

  it("changes nothing in a dry run and keeps the config with --keep-config", async () => {
    const home = tempHome();
    const credentialPath = join(home, "credential.json");
    const { collectorDir, configPath } = writeInstalledCollector(home, credentialPath);
    const unit = join(home, ".config", "systemd", "user", "traice-collector.service");
    mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(unit, "[Service]\n");
    const commands: string[][] = [];
    const run = (command: string, args: string[]) => {
      commands.push([command, ...args]);
      return { status: 0, stdout: "" };
    };

    const dryRun = await uninstallCollector({ configPath, dryRun: true }, { platform: "linux", home, run });
    expect(dryRun.actions.length).toBeGreaterThan(0);
    expect(commands).toEqual([]);
    expect(existsSync(unit)).toBe(true);
    expect(existsSync(credentialPath)).toBe(true);
    expect(formatUninstallResult(dryRun)).toContain("Uninstall would:");

    await uninstallCollector({ configPath, keepConfig: true }, { platform: "linux", home, run });
    expect(commands[0]).toEqual(["systemctl", "--user", "disable", "--now", "traice-collector"]);
    expect(existsSync(unit)).toBe(false);
    expect(existsSync(join(collectorDir, "runtime"))).toBe(false);
    expect(existsSync(configPath)).toBe(true);
    expect(existsSync(credentialPath)).toBe(true);
  });

  it("says when there is nothing to remove", async () => {
    const home = tempHome();
    const result = await uninstallCollector(
      { configPath: join(home, ".traice", "collector", "config.json") },
      { platform: "darwin", home, run: () => ({ status: 0, stdout: "" }) },
    );
    expect(result.actions).toEqual([]);
    expect(formatUninstallResult(result)).toContain("Nothing to remove");
  });
});

describe("unpatching agent settings", () => {
  it("leaves Claude Code settings that point at another telemetry endpoint", () => {
    const settings = { env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com", OTEL_LOGS_EXPORTER: "otlp" } };
    expect(unpatchClaudeSettings(settings, listen)).toBe(settings);
  });

  it("removes a Codex block that setup added as a new [otel] table", () => {
    const patched = patchCodexToml('model = "gpt-5"\n', { ...listen, includePrompts: true });
    expect(unpatchCodexToml(patched)).toBe('model = "gpt-5"\n');
    expect(unpatchCodexToml('model = "gpt-5"\n')).toBe('model = "gpt-5"\n');
  });

  it("builds a process filter that matches only the collector's runtime and service folders", () => {
    const script = windowsStopCollectorScript(4242);
    expect(script).toContain("$_.ProcessId -ne 4242");
    const pattern = /\.traice[\\/]collector[\\/](runtime|service)[\\/]/;
    expect(script).toContain(String.raw`'\.traice[\\/]collector[\\/](runtime|service)[\\/]'`);
    expect(
      pattern.test(
        String.raw`"C:\Program Files\nodejs\node.exe" "C:\Users\a\.traice\collector\runtime\versions\0.11.0\node_modules\@traice\collector\dist\cli.cjs" "collect"`,
      ),
    ).toBe(true);
    expect(
      pattern.test(
        String.raw`C:\WINDOWS\system32\cmd.exe /c ""C:\Users\a\.traice\collector\service\traice-collector.cmd""`,
      ),
    ).toBe(true);
    expect(
      pattern.test(
        String.raw`node C:\Users\a\AppData\Local\npm-cache\_npx\1\node_modules\@traice\collector\dist\cli.cjs uninstall`,
      ),
    ).toBe(false);
  });
});

describe("Windows service status", () => {
  function windowsService(home: string, launcherContent: string) {
    const appData = join(home, "AppData", "Roaming");
    const startup = join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
    mkdirSync(startup, { recursive: true });
    writeFileSync(join(startup, "trAIce Collector.vbs"), launcherContent);
    return getCollectorServiceStatus({
      platform: "win32",
      home,
      appData,
      run: () => ({ status: 1, stdout: "", stderr: "ERROR: The system cannot find the file specified." }),
    });
  }

  it("reports an empty launcher as stopped and names a security tool as a likely cause", () => {
    const service = windowsService(tempHome(), "");
    expect(service).toMatchObject({ ok: false, state: "stopped" });
    expect(service.message).toContain("security tool");
    expect(service.message).toContain("uninstall");
  });

  it("uses the local listener to tell running from installed but not running", () => {
    const service = windowsService(tempHome(), 'Set shell = CreateObject("WScript.Shell")\r\n');
    expect(reconcileWindowsServiceState(service, { ok: true, url: "http://127.0.0.1:4318" })).toMatchObject({
      ok: true,
      state: "running",
    });
    const stopped = reconcileWindowsServiceState(service, { ok: false, message: "connection refused" });
    expect(stopped).toMatchObject({ ok: false, state: "stopped" });
    expect(stopped.message).toContain("Installed, but not running");
    expect(stopped.message).toContain("wscript.exe");

    const status = {
      ok: false,
      config: { ok: true, path: "config.json" },
      destinations: [],
      credential: { ok: true },
      service: stopped,
      listener: { ok: false, message: "connection refused" },
      server: { ok: true },
    } as CollectorStatusResult;
    expect(formatCollectorStatus(status)).toContain("Background service: ");
    expect(formatCollectorStatus(status)).toContain("installed, but not running (win32)");
  });

  it("leaves other platforms unchanged", () => {
    const service = { ok: true, platform: "darwin" as const, state: "running" as const };
    expect(reconcileWindowsServiceState(service, { ok: false })).toBe(service);
  });
});
