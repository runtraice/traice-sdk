import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, resolve } from "node:path";
const SERVICE_LABEL = "com.traice.collector";
export const WINDOWS_TASK_NAME = "trAIce Collector";
export const WINDOWS_TASK_DEFINITION = `Task Scheduler: ${WINDOWS_TASK_NAME}`;

export interface CollectorServiceResult {
  platform: NodeJS.Platform;
  status: "installed";
  definitionPath: string;
  nodePath: string;
  cliPath: string;
  /** Windows only: how the collector starts at sign-in. */
  windowsStart?: "task-scheduler" | "startup-launcher";
  /** Why setup used a fallback, when it did. */
  note?: string;
}

interface ServiceDependencies {
  platform?: NodeJS.Platform;
  home?: string;
  appData?: string;
  nodePath?: string;
  uid?: number;
  prepareRuntime?: () => { nodePath: string; cliPath: string };
  run?: (command: string, args: string[], ignoreFailure?: boolean) => void;
  /** Windows: the signed-in user as DOMAIN\name, for the Task Scheduler sign-in trigger. */
  windowsUser?: string;
}

interface ServiceLocationDependencies {
  platform?: NodeJS.Platform;
  home?: string;
  appData?: string;
}

interface RefreshServiceDependencies extends ServiceDependencies {
  installService?: typeof installCollectorService;
}

export function installCollectorService(
  options: {
    /** @deprecated The collector service now discovers each source per OTLP request. */
    agent?: import("./types").AgentName;
    configPath: string;
    packageVersion: string;
  },
  dependencies: ServiceDependencies = {},
): CollectorServiceResult {
  const platform = dependencies.platform ?? process.platform;
  const home = dependencies.home ?? homedir();
  const runtime = (dependencies.prepareRuntime ?? (() => prepareRuntime(home, options.packageVersion)))();
  const run = dependencies.run ?? runCommand;

  if (platform === "darwin") {
    const definitionPath = resolve(home, "Library/LaunchAgents", `${SERVICE_LABEL}.plist`);
    const logsDir = resolve(home, ".traice/collector/logs");
    mkdirSync(dirname(definitionPath), { recursive: true });
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      definitionPath,
      launchAgentPlist({
        nodePath: runtime.nodePath,
        cliPath: runtime.cliPath,
        configPath: options.configPath,
        stdoutPath: resolve(logsDir, "collector.log"),
        stderrPath: resolve(logsDir, "collector.err"),
      }),
    );
    const domain = `gui/${dependencies.uid ?? process.getuid?.() ?? 0}`;
    run("launchctl", ["bootout", domain, definitionPath], true);
    run("launchctl", ["bootstrap", domain, definitionPath]);
    run("launchctl", ["kickstart", "-k", `${domain}/${SERVICE_LABEL}`]);
    return { platform, status: "installed", definitionPath, ...runtime };
  }

  if (platform === "linux") {
    const definitionPath = resolve(home, ".config/systemd/user/traice-collector.service");
    mkdirSync(dirname(definitionPath), { recursive: true });
    writeFileSync(definitionPath, systemdUnit({ ...runtime, configPath: options.configPath }));
    run("systemctl", ["--user", "daemon-reload"]);
    run("systemctl", ["--user", "enable", "--now", "traice-collector"]);
    return { platform, status: "installed", definitionPath, ...runtime };
  }

  if (platform === "win32") {
    const serviceDir = resolve(home, ".traice/collector/service");
    const logsDir = resolve(home, ".traice/collector/logs");
    const commandPath = resolve(serviceDir, "traice-collector.cmd");
    const taskPath = resolve(serviceDir, "traice-collector-task.xml");
    const startupPath = collectorServiceDefinitionPath({ platform, home, appData: dependencies.appData })!;
    mkdirSync(serviceDir, { recursive: true, mode: 0o700 });
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });

    // Stop the collector this device runs now (an older version, or one started by the Startup
    // launcher), so exactly one runs after setup.
    run("schtasks.exe", ["/End", "/TN", WINDOWS_TASK_NAME], true);
    run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsStopCollectorScript(process.pid)], true);

    // Preferred: a Task Scheduler task for this user only. It needs no Administrator access and
    // no script host. The task starts a hidden supervisor and ends at once.
    writeFileSync(
      taskPath,
      utf16Document(
        windowsTaskXml({
          ...runtime,
          configPath: options.configPath,
          userId: dependencies.windowsUser ?? windowsUserId(),
        }),
      ),
    );
    let taskError: unknown;
    try {
      run("schtasks.exe", ["/Create", "/TN", WINDOWS_TASK_NAME, "/XML", taskPath, "/F"]);
    } catch (error) {
      taskError = error;
    }
    if (!taskError) {
      rmSync(startupPath, { force: true });
      rmSync(commandPath, { force: true });
      run("schtasks.exe", ["/Run", "/TN", WINDOWS_TASK_NAME]);
      return {
        platform,
        status: "installed",
        definitionPath: WINDOWS_TASK_DEFINITION,
        windowsStart: "task-scheduler",
        ...runtime,
      };
    }

    // Fallback: the hidden Startup launcher, as before.
    rmSync(taskPath, { force: true });
    mkdirSync(dirname(startupPath), { recursive: true });
    writeFileSync(
      commandPath,
      windowsRestartScript({
        ...runtime,
        configPath: options.configPath,
        stdoutPath: resolve(logsDir, "collector.log"),
        stderrPath: resolve(logsDir, "collector.err"),
      }),
    );
    writeFileSync(startupPath, windowsHiddenLauncher(commandPath));
    run("schtasks.exe", ["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"], true);
    run("wscript.exe", [startupPath]);
    return {
      platform,
      status: "installed",
      definitionPath: startupPath,
      windowsStart: "startup-launcher",
      note: "Task Scheduler refused the sign-in task, so setup used the Startup launcher instead.",
      ...runtime,
    };
  }

  throw new Error(`Automatic background service setup is not supported on ${platform}.`);
}

export function collectorServiceDefinitionPath(dependencies: ServiceLocationDependencies = {}): string | undefined {
  const platform = dependencies.platform ?? process.platform;
  const home = dependencies.home ?? homedir();
  if (platform === "darwin") return resolve(home, "Library/LaunchAgents", `${SERVICE_LABEL}.plist`);
  if (platform === "linux") return resolve(home, ".config/systemd/user/traice-collector.service");
  if (platform === "win32") {
    const appData = dependencies.appData ?? process.env.APPDATA ?? resolve(home, "AppData/Roaming");
    return resolve(appData, "Microsoft/Windows/Start Menu/Programs/Startup/trAIce Collector.vbs");
  }
  return undefined;
}

export function installedCollectorServiceVersion(dependencies: ServiceLocationDependencies = {}): string | undefined {
  const platform = dependencies.platform ?? process.platform;
  const home = dependencies.home ?? homedir();
  const definitionPath = collectorServiceDefinitionPath(dependencies);
  const paths = [
    ...(platform === "win32"
      ? [
          resolve(home, ".traice/collector/service/traice-collector-task.xml"),
          resolve(home, ".traice/collector/service/traice-collector.cmd"),
        ]
      : []),
    ...(definitionPath ? [definitionPath] : []),
  ];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const match = readTextFile(path).match(/runtime[\\/]+versions[\\/]+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)[\\/]+/);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

export function refreshCollectorServiceIfOutdated(
  options: { configPath: string; packageVersion: string },
  dependencies: RefreshServiceDependencies = {},
): CollectorServiceResult | undefined {
  const installedVersion = installedCollectorServiceVersion(dependencies);
  if (!installedVersion || installedVersion === options.packageVersion) return undefined;
  const { installService = installCollectorService, ...serviceDependencies } = dependencies;
  return installService(options, serviceDependencies);
}

function prepareRuntime(home: string, packageVersion: string): { nodePath: string; cliPath: string } {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(packageVersion)) {
    throw new Error(`Invalid collector package version "${packageVersion}".`);
  }
  const runtimeRoot = resolve(home, ".traice/collector/runtime/versions", packageVersion);
  const npmCli = process.env.npm_execpath;
  if (!npmCli || !existsSync(npmCli)) {
    throw new Error("Could not locate npm. Run setup through npx or npm exec.");
  }
  mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
  runCommand(process.execPath, [
    npmCli,
    "install",
    "--no-audit",
    "--no-fund",
    "--prefix",
    runtimeRoot,
    `@traice/collector@${packageVersion}`,
  ]);
  return {
    nodePath: process.execPath,
    cliPath: resolve(runtimeRoot, "node_modules/@traice/collector/dist/cli.cjs"),
  };
}

function runCommand(command: string, args: string[], ignoreFailure = false): void {
  try {
    execFileSync(command, args, { stdio: ignoreFailure ? "ignore" : "inherit" });
  } catch (error) {
    if (!ignoreFailure) throw error;
  }
}

function launchAgentPlist(options: {
  nodePath: string;
  cliPath: string;
  configPath: string;
  stdoutPath: string;
  stderrPath: string;
}): string {
  const args = [options.nodePath, options.cliPath, "collect", "--config", options.configPath];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key><array>${args.map((value) => `<string>${xmlEscape(value)}</string>`).join("")}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xmlEscape(options.stdoutPath)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(options.stderrPath)}</string>
</dict></plist>
`;
}

function systemdUnit(options: { nodePath: string; cliPath: string; configPath: string }): string {
  return `[Unit]
Description=trAIce collector
After=network-online.target

[Service]
ExecStart=${systemdQuote(options.nodePath)} ${systemdQuote(options.cliPath)} collect --config ${systemdQuote(options.configPath)}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

function windowsRestartScript(options: {
  nodePath: string;
  cliPath: string;
  configPath: string;
  stdoutPath: string;
  stderrPath: string;
}): string {
  const command = [options.nodePath, options.cliPath, "collect", "--config", options.configPath]
    .map(windowsBatchQuote)
    .join(" ");
  return `@echo off\r\n:restart\r\n${command} 1>>${windowsBatchQuote(options.stdoutPath)} 2>>${windowsBatchQuote(options.stderrPath)}\r\ntimeout /t 5 /nobreak >nul\r\ngoto restart\r\n`;
}

function windowsHiddenLauncher(commandPath: string): string {
  return `Set shell = CreateObject("WScript.Shell")\r\nshell.Run Chr(34) & "${commandPath.replaceAll('"', '""')}" & Chr(34), 0, False\r\n`;
}

/** Task Scheduler task for the signed-in user: starts at sign-in, with the user's normal rights. */
export function windowsTaskXml(options: {
  nodePath: string;
  cliPath: string;
  configPath: string;
  userId: string;
}): string {
  const args = [options.cliPath, "service-start", "--config", options.configPath].map(windowsArgumentQuote).join(" ");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Starts the trAIce collector for this user at sign-in.</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>${xmlEscape(options.userId)}</UserId></LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlEscape(options.userId)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(options.nodePath)}</Command>
      <Arguments>${xmlEscape(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/**
 * Stops the collector's background processes: every process whose command line runs from the
 * collector's runtime or service folder. Setup and uninstall run through npx from the npm cache,
 * so they do not match.
 */
export function windowsStopCollectorScript(currentPid: number): string {
  return [
    "Get-CimInstance Win32_Process",
    `| Where-Object { $_.ProcessId -ne ${currentPid} -and $_.CommandLine -match '\\.traice[\\\\/]collector[\\\\/](runtime|service)[\\\\/]' }`,
    "| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
  ].join(" ");
}

function windowsUserId(): string {
  const name = process.env.USERNAME ?? userInfo().username;
  const domain = process.env.USERDOMAIN;
  return domain ? `${domain}\\${name}` : name;
}

function windowsArgumentQuote(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`;
}

function utf16Document(value: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(value, "utf16le")]);
}

/** Reads UTF-8, or UTF-16 with a byte order mark (Task Scheduler XML). */
function readTextFile(path: string): string {
  const bytes = readFileSync(path);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
  return bytes.toString("utf8");
}

function windowsBatchQuote(value: string): string {
  return `"${value.replaceAll("%", "%%")}"`;
}

function systemdQuote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function xmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
