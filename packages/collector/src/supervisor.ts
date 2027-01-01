import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { loadCollectorConfig } from "./config";

/** Asks the local listener whether a collector already runs on this device. */
export async function collectorListenerRunning(
  configPath: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 2000,
): Promise<boolean> {
  let url: string;
  try {
    const config = loadCollectorConfig(configPath);
    const host = config.listenHost === "0.0.0.0" || config.listenHost === "::" ? "127.0.0.1" : config.listenHost;
    url = `http://${host.includes(":") ? `[${host}]` : host}:${config.listenPort}`;
  } catch {
    return false;
  }
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await response.json().catch(() => null)) as { service?: unknown } | null;
    return response.ok && body?.service === "traice-collector";
  } catch {
    return false;
  }
}

/** Waits until the local listener answers, for up to timeoutMs. */
export async function waitForCollectorListener(
  configPath: string,
  options: { timeoutMs?: number; intervalMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const deadline = Date.now() + (options.timeoutMs ?? 20_000);
  for (;;) {
    if (await collectorListenerRunning(configPath, options.fetchImpl)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(options.intervalMs ?? 1000);
  }
}

interface SupervisorDependencies {
  nodePath?: string;
  cliPath?: string;
  logsDir?: string;
  isRunning?: () => Promise<boolean>;
  spawnCollector?: (stdoutFd: number, stderrFd: number) => ChildProcess;
  sleep?: (ms: number) => Promise<void>;
  /** Stops the loop; for tests. */
  shouldContinue?: () => boolean;
}

/**
 * Keeps one collector running: starts `collect` hidden, restarts it 5 seconds after it exits,
 * and waits while another collector already answers on the listener. Used by the Windows
 * Task Scheduler task, which has no restart policy of its own for a long-running process.
 */
export async function superviseCollector(configPath: string, dependencies: SupervisorDependencies = {}): Promise<void> {
  const nodePath = dependencies.nodePath ?? process.execPath;
  const cliPath = dependencies.cliPath ?? process.argv[1]!;
  const logsDir = dependencies.logsDir ?? resolve(homedir(), ".traice/collector/logs");
  const isRunning = dependencies.isRunning ?? (() => collectorListenerRunning(configPath));
  const wait = dependencies.sleep ?? sleep;
  const shouldContinue = dependencies.shouldContinue ?? (() => true);
  const spawnCollector =
    dependencies.spawnCollector ??
    ((stdoutFd: number, stderrFd: number) =>
      spawn(nodePath, [cliPath, "collect", "--config", configPath], {
        stdio: ["ignore", stdoutFd, stderrFd],
        windowsHide: true,
      }));
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });

  while (shouldContinue()) {
    if (await isRunning()) {
      await wait(30_000);
      continue;
    }
    const stdoutFd = openSync(resolve(logsDir, "collector.log"), "a");
    const stderrFd = openSync(resolve(logsDir, "collector.err"), "a");
    try {
      const child = spawnCollector(stdoutFd, stderrFd);
      await new Promise<void>((done) => {
        child.once("exit", () => done());
        child.once("error", () => done());
      });
    } finally {
      closeSync(stdoutFd);
      closeSync(stderrFd);
    }
    await wait(5000);
  }
}

/**
 * Starts the supervisor as a hidden, detached process and returns at once, so the Task Scheduler
 * task ends and its console window closes. Does nothing when a collector already runs.
 */
export async function startDetachedSupervisor(
  configPath: string,
  dependencies: { isRunning?: () => Promise<boolean>; spawnDetached?: (args: string[]) => void } = {},
): Promise<"already-running" | "started"> {
  const isRunning = dependencies.isRunning ?? (() => collectorListenerRunning(configPath));
  if (await isRunning()) return "already-running";
  const spawnDetached =
    dependencies.spawnDetached ??
    ((args: string[]) => {
      spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
    });
  spawnDetached([process.argv[1]!, "supervise", "--config", configPath]);
  return "started";
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}
