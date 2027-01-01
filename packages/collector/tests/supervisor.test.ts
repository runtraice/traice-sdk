import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectorListenerRunning, startDetachedSupervisor, superviseCollector } from "../src/supervisor";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir() {
  const directory = mkdtempSync(join(tmpdir(), "traice-collector-supervisor-"));
  directories.push(directory);
  return directory;
}

function exitingChild(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  setTimeout(() => child.emit("exit", 1), 0);
  return child;
}

describe("superviseCollector", () => {
  it("restarts the collector 5 seconds after it exits and logs to the collector log files", async () => {
    const logsDir = tempDir();
    const sleeps: number[] = [];
    let rounds = 0;
    const spawnCollector = vi.fn((stdoutFd: number) => {
      writeFileSync(stdoutFd, `run ${spawnCollector.mock.calls.length}\n`);
      return exitingChild();
    });
    await superviseCollector("config.json", {
      logsDir,
      isRunning: async () => false,
      spawnCollector,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      shouldContinue: () => rounds++ < 2,
    });
    expect(spawnCollector).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([5000, 5000]);
    expect(readFileSync(join(logsDir, "collector.log"), "utf8")).toBe("run 1\nrun 2\n");
  });

  it("waits instead of starting a second collector while one already answers", async () => {
    const spawnCollector = vi.fn(exitingChild);
    const sleeps: number[] = [];
    let rounds = 0;
    await superviseCollector("config.json", {
      logsDir: tempDir(),
      isRunning: async () => true,
      spawnCollector,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      shouldContinue: () => rounds++ < 2,
    });
    expect(spawnCollector).not.toHaveBeenCalled();
    expect(sleeps).toEqual([30_000, 30_000]);
  });
});

describe("startDetachedSupervisor", () => {
  it("starts the hidden supervisor only when no collector runs", async () => {
    const spawnDetached = vi.fn();
    expect(await startDetachedSupervisor("C:\\cfg.json", { isRunning: async () => true, spawnDetached })).toBe(
      "already-running",
    );
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(await startDetachedSupervisor("C:\\cfg.json", { isRunning: async () => false, spawnDetached })).toBe(
      "started",
    );
    expect(spawnDetached.mock.calls[0]![0].slice(1)).toEqual(["supervise", "--config", "C:\\cfg.json"]);
  });
});

describe("collectorListenerRunning", () => {
  it("accepts only the collector's own listener answer", async () => {
    const directory = tempDir();
    const configPath = join(directory, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ version: 2, destinations: {}, listenHost: "127.0.0.1", listenPort: 4318 }),
    );
    const answer = (body: unknown) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body)));
    const ours = answer({ service: "traice-collector" });
    expect(await collectorListenerRunning(configPath, ours)).toBe(true);
    expect(ours.mock.calls[0]![0]).toBe("http://127.0.0.1:4318");
    expect(await collectorListenerRunning(configPath, answer({ service: "other" }))).toBe(false);
    const refused = vi.fn<typeof fetch>(async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(await collectorListenerRunning(configPath, refused)).toBe(false);
    expect(await collectorListenerRunning(join(directory, "missing.json"), ours)).toBe(false);
  });
});
