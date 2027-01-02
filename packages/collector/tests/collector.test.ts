import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InternalUsageEvent } from "@traice/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import packageMetadata from "../package.json";
import { loginAndStoreCollectorAuthorization } from "../src/auth";
import { buildDefaultConfig, defaultSourceForAgent, loadCollectorConfig, writeCollectorConfig } from "../src/config";
import { backfillCodex, dryRunCodexBackfill } from "../src/backfill";
import { readCollectorCredential, storeCollectorCredential } from "../src/credentials";
import { installAgent } from "../src/install";
import { normalizeClaudeCodeOtlpLogs, normalizeClaudeCodeOtlpMetrics } from "../src/adapters/claude-code";
import { normalizeCodexOtlpLogs } from "../src/adapters/codex";
import { CollectorOutbox } from "../src/outbox";
import {
  createSerializedEventForwarder,
  forwardEvents,
  forwardEventsToDestinations,
  inferAgents,
  normalizeDirectInternalUsagePayload,
  normalizePayloadForRequest,
  routeEvents,
  warmDestinationAuthorizations,
} from "../src/run";
import {
  installCollectorService,
  installedCollectorServiceVersion,
  refreshCollectorServiceIfOutdated,
} from "../src/service";
import { setupAgent } from "../src/setup";
import { codexTomlBlock, patchCodexConfig } from "../src/settings";
import {
  allRoutedDestinationNames,
  collectorDestinationSummaries,
  canonicalFolderPath,
  collectorFolderRouteSummaries,
  collectorRouteSummaries,
  formatCollectorRouteExplanation,
  formatCollectorRouteList,
  destinationNameFromWorkspace,
  removeCollectorFolderRoute,
  resolveCollectorRoute,
  routedDestinationNames,
  setCollectorFolderRoute,
  setCollectorRoute,
} from "../src/destinations";
import { CollectorSessionFolderResolver, sessionFolderFromFile } from "../src/session-folders";
import { formatCollectorStatus, getCollectorServiceStatus, getCollectorStatus } from "../src/status";
import type { CollectorConfig } from "../src/types";
import type { ResolvedCollectorConfig } from "../src/destinations";
import { checkCollectorUpdate, updateCollector } from "../src/updates";

const identity = {
  employeeEmail: "alex@example.com",
  employeeName: "Alex",
  teamName: "Engineering",
  sourcePrincipal: "host:user",
};
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("@traice/collector", () => {
  it("normalizes Claude Code OTLP log token records", () => {
    const events = normalizeClaudeCodeOtlpLogs(logPayload("claude", "claude-3-5-sonnet", 12, 8), {
      source: defaultSourceForAgent("claude-code"),
      identity,
      receivedAt: "2026-07-10T00:00:00.000Z",
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      sourceKey: "claude-code-local",
      tool: "claude-code",
      employeeEmail: "alex@example.com",
      model: "claude-3-5-sonnet",
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
    });
    expect(events[0]?.metadata).not.toHaveProperty("body");
  });

  it("only includes OTLP bodies after explicit prompt capture opt-in", () => {
    const events = normalizeClaudeCodeOtlpLogs(logPayload("claude", "claude-3-5-sonnet", 12, 8), {
      source: defaultSourceForAgent("claude-code"),
      identity,
      receivedAt: "2026-07-10T00:00:00.000Z",
      includePrompts: true,
    });

    expect(events[0]?.metadata).toMatchObject({ body: "response.completed" });
  });

  it("extracts reported cost and latency into first-class fields", () => {
    const payload = logPayload("codex", "gpt-5-codex", 7, 2);
    const attributes = (payload.resourceLogs[0].scopeLogs[0].logRecords[0] as any).attributes;
    attributes.push({ key: "cost_usd", value: { doubleValue: 0.42 } });
    attributes.push({ key: "duration_ms", value: { intValue: "875" } });
    const [event] = normalizeCodexOtlpLogs(payload, {
      source: defaultSourceForAgent("codex"),
      identity,
      receivedAt: "2026-07-10T00:00:00.000Z",
    });

    expect(event).toMatchObject({ costUsd: 0.42, costBasis: "reported", latencyMs: 875 });
  });

  it("normalizes Claude Code OTLP metric token points", () => {
    const events = normalizeClaudeCodeOtlpMetrics(metricPayload("gen_ai.client.token.usage.input", 42), {
      source: defaultSourceForAgent("claude-code"),
      identity,
      receivedAt: "2026-07-10T00:00:00.000Z",
    });

    expect(events).toHaveLength(1);
    expect(events[0]?.inputTokens).toBe(42);
  });

  it("normalizes Codex OTLP logs through the same protocol", () => {
    const events = normalizeCodexOtlpLogs(logPayload("codex", "gpt-5-codex", 7, 2), {
      source: defaultSourceForAgent("codex"),
      identity,
      receivedAt: "2026-07-10T00:00:00.000Z",
    });

    expect(events[0]).toMatchObject({
      sourceKey: "codex-local",
      tool: "codex",
      provider: "openai",
      model: "gpt-5-codex",
      totalTokens: 9,
    });
  });

  it("normalizes token attributes emitted by current Codex builds", () => {
    const events = normalizeCodexOtlpLogs(currentCodexLogPayload(), {
      source: defaultSourceForAgent("codex"),
      identity,
      receivedAt: "2026-07-18T00:00:00.000Z",
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      sourceKey: "codex-local",
      tool: "codex",
      occurredAt: "2026-07-18T14:33:35.712Z",
      model: "gpt-5.4",
      runId: "conversation-1",
      inputTokens: 16_151,
      outputTokens: 23,
      cacheReadTokens: 2_432,
      totalTokens: 16_174,
    });
  });

  it("generates a Codex-compatible OTLP HTTP exporter block", () => {
    const block = codexTomlBlock({ listenHost: "127.0.0.1", listenPort: 4318, includePrompts: false });

    expect(block).toContain(
      'exporter = { otlp-http = { endpoint = "http://127.0.0.1:4318/v1/logs", protocol = "json" } }',
    );
    expect(block).not.toContain("otlp =");
  });

  it("patches Codex settings idempotently without duplicating the managed block", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-codex-settings-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.toml");
    writeFileSync(configPath, 'model = "gpt-5.4"\n');

    const options = {
      codexHome: directory,
      listenHost: "127.0.0.1",
      listenPort: 4318,
      includePrompts: false,
      patch: true,
    };
    patchCodexConfig(options);
    const first = readFileSync(configPath, "utf8");
    patchCodexConfig(options);
    const second = readFileSync(configPath, "utf8");

    expect(second).toBe(first);
    expect(second).toContain('model = "gpt-5.4"');
    expect(second.match(/^# BEGIN trAIce Collector Codex OTel$/gm)).toHaveLength(1);
    expect(second.match(/^# END trAIce Collector Codex OTel$/gm)).toHaveLength(1);
  });

  it("merges into an existing Codex otel table and preserves unrelated settings", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-codex-existing-otel-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.toml");
    writeFileSync(
      configPath,
      [
        'model = "gpt-5.4"',
        "",
        "[otel]",
        'environment = "existing"',
        'exporter = "none"',
        "log_user_prompt = true",
        'metrics_exporter = "none"',
        "",
        "[otel.exporter.otlp-http]",
        'endpoint = "https://old.example/v1/logs"',
        "",
        "[history]",
        'persistence = "save-all"',
        "",
      ].join("\n"),
    );

    const options = {
      codexHome: directory,
      listenHost: "127.0.0.1",
      listenPort: 4318,
      includePrompts: false,
      patch: true,
    };
    patchCodexConfig(options);
    const first = readFileSync(configPath, "utf8");
    patchCodexConfig(options);
    const second = readFileSync(configPath, "utf8");

    expect(second).toBe(first);
    expect(second.match(/^\[otel\]$/gm)).toHaveLength(1);
    expect(second).toContain('metrics_exporter = "none"');
    expect(second).toContain("[history]");
    expect(second).toContain('persistence = "save-all"');
    expect(second).not.toContain("[otel.exporter.otlp-http]");
    expect(second).not.toContain("https://old.example");
    expect(second).toContain('environment = "traice-device"');
    expect(second).toContain("log_user_prompt = false");
  });

  it("repairs duplicate Codex otel tables created by an older setup", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-codex-duplicate-otel-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.toml");
    writeFileSync(
      configPath,
      [
        "[otel]",
        'environment = "existing"',
        'metrics_exporter = "none"',
        "",
        "[otel]",
        'environment = "traice-device"',
        'exporter = "none"',
        "log_user_prompt = false",
        "",
      ].join("\n"),
    );

    patchCodexConfig({
      codexHome: directory,
      listenHost: "127.0.0.1",
      listenPort: 4318,
      includePrompts: false,
      patch: true,
    });

    const patched = readFileSync(configPath, "utf8");
    expect(patched.match(/^\[otel\]$/gm)).toHaveLength(1);
    expect(patched).toContain('metrics_exporter = "none"');
    expect(patched.match(/^environment\s*=/gm)).toHaveLength(1);
    expect(patched.match(/^exporter\s*=/gm)).toHaveLength(1);
    expect(patched.match(/^log_user_prompt\s*=/gm)).toHaveLength(1);
  });

  it("leaves ambiguous duplicate Codex otel tables unchanged", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-codex-ambiguous-otel-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.toml");
    const original = ["[otel]", 'metrics_exporter = "none"', "", "[otel]", 'trace_exporter = "none"', ""].join("\n");
    writeFileSync(configPath, original);

    expect(() =>
      patchCodexConfig({
        codexHome: directory,
        listenHost: "127.0.0.1",
        listenPort: 4318,
        includePrompts: false,
        patch: true,
      }),
    ).toThrow("Setup left config.toml unchanged");
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  it("routes each coding agent to independent workspace destinations", () => {
    const credential = { backend: "protected-file" as const, path: "/tmp/credential.json" };
    let config: CollectorConfig = {
      ...buildDefaultConfig(),
      enabledAgents: ["codex", "claude-code"],
      destinations: {
        staging: { serverUrl: "https://staging.runtraice.com", credential },
        production: { serverUrl: "https://www.runtraice.com", credential },
      },
    };
    config = setCollectorRoute(config, "codex", ["staging", "production"]);
    config = setCollectorRoute(config, "claude-code", ["production"]);

    expect(routedDestinationNames(config, "codex")).toEqual(["staging", "production"]);
    expect(routedDestinationNames(config, "claude-code")).toEqual(["production"]);
    expect(collectorDestinationSummaries(config)).toHaveLength(2);
    expect(formatCollectorRouteList(config)).toBe(
      [
        "Collector routes",
        "",
        "Codex -> 2 destinations",
        "  - staging",
        "    API key workspace | staging.runtraice.com",
        "  - production",
        "    API key workspace | www.runtraice.com",
        "",
        "Claude Code -> 1 destination",
        "  - production",
        "    API key workspace | www.runtraice.com",
        "",
        "Precedence: command override, most specific folder route, agent default, single destination.",
        "Each live event is sent to every destination selected by its winning route.",
      ].join("\n"),
    );
  });

  it("uses the most specific folder route before the per-agent default", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-folder-route-"));
    temporaryDirectories.push(directory);
    const repository = join(directory, "repo");
    const nestedRepository = join(repository, "vendor", "nested-repo");
    const nested = join(repository, ".worktrees", "feature");
    mkdirSync(join(nestedRepository, ".git"), { recursive: true });
    mkdirSync(join(nested, "child"), { recursive: true });
    writeFileSync(join(nested, ".git"), "gitdir: ../../.git/worktrees/feature\n");
    const credential = { backend: "protected-file" as const, path: "/tmp/credential.json" };
    let config: CollectorConfig = {
      ...buildDefaultConfig(),
      enabledAgents: ["codex", "claude-code"],
      destinations: {
        default: { serverUrl: "https://default.example.com", credential },
        repository: { serverUrl: "https://repository.example.com", credential },
        feature: { serverUrl: "https://feature.example.com", credential },
        claude: { serverUrl: "https://claude.example.com", credential },
      },
    };
    config = setCollectorRoute(config, "codex", ["default"]);
    config = setCollectorRoute(config, "claude-code", ["default"]);
    config = setCollectorFolderRoute(config, "all", repository, ["repository"]);
    config = setCollectorFolderRoute(config, "all", nested, ["feature"]);
    config = setCollectorFolderRoute(config, "claude-code", nested, ["claude"]);

    expect(routedDestinationNames(config, "codex", undefined, nested)).toEqual(["feature"]);
    expect(routedDestinationNames(config, "claude-code", undefined, nested)).toEqual(["claude"]);
    expect(routedDestinationNames(config, "codex", undefined, join(directory, "repo", "other"))).toEqual([
      "repository",
    ]);
    expect(routedDestinationNames(config, "codex", undefined, nestedRepository)).toEqual(["repository"]);
    expect(routedDestinationNames(config, "codex", undefined, `${nested}/child/..`)).toEqual(["feature"]);
    expect(routedDestinationNames(config, "codex", ["default"], nested)).toEqual(["default"]);
    const explanation = resolveCollectorRoute(config, "codex", { folder: nested });
    expect(explanation).toMatchObject({
      source: "folder",
      matchedAgent: "all",
      destinations: ["feature"],
      fallbacks: [
        { source: "folder", matchedAgent: "all", destinations: ["repository"] },
        { source: "agent", destinations: ["default"] },
      ],
    });
    expect(formatCollectorRouteExplanation(explanation)).toContain(
      `all folder route at ${canonicalFolderPath(repository)} -> repository`,
    );
    expect(collectorFolderRouteSummaries(config)).toHaveLength(3);
    expect(allRoutedDestinationNames(config)).toEqual(["default", "repository", "feature", "claude"]);

    config = removeCollectorFolderRoute(config, nested, "all");
    expect(routedDestinationNames(config, "codex", undefined, nested)).toEqual(["repository"]);
  });

  it("keeps folder-only routes inspectable and preserves the single-destination fallback", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-folder-only-route-"));
    temporaryDirectories.push(directory);
    const workspace = join(directory, "workspace");
    mkdirSync(workspace, { recursive: true });
    const credential = { backend: "protected-file" as const, path: "/tmp/credential.json" };
    let config: CollectorConfig = {
      ...buildDefaultConfig(),
      enabledAgents: ["codex"],
      destinations: {
        default: { serverUrl: "https://default.example.com", credential },
        workspace: { serverUrl: "https://workspace.example.com", credential },
      },
    };
    expect(() => setCollectorFolderRoute(config, "codex", workspace, ["not-authorized"])).toThrow(
      'Collector destination "not-authorized" was not found.',
    );
    config = setCollectorFolderRoute(config, "all", workspace, ["workspace"]);
    config = setCollectorFolderRoute(config, "codex", workspace, ["workspace"]);

    expect(allRoutedDestinationNames(config)).toEqual(["workspace"]);
    expect(collectorRouteSummaries(config)).toEqual([{ agent: "codex", destinations: [] }]);
    expect(formatCollectorRouteList(config)).toContain(
      "Codex -> unresolved (no per-agent default and multiple destinations)",
    );
    expect(resolveCollectorRoute(config, "codex", { folder: workspace })).toMatchObject({
      source: "folder",
      matchedAgent: "codex",
      destinations: ["workspace"],
    });
    expect(() => resolveCollectorRoute(config, "codex", { folder: directory })).toThrow(
      "More than one destination is configured",
    );

    config = removeCollectorFolderRoute(config, workspace);
    expect(config.folderRoutes).toBeUndefined();

    const singleDestinationConfig: CollectorConfig = {
      ...buildDefaultConfig(),
      enabledAgents: ["codex"],
      destinations: { default: { serverUrl: "https://default.example.com", credential } },
    };
    expect(resolveCollectorRoute(singleDestinationConfig, "codex")).toMatchObject({
      source: "single-destination",
      destinations: ["default"],
    });
  });

  it("resolves session folders locally and routes events without uploading the path", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-session-folder-"));
    temporaryDirectories.push(directory);
    const codexHome = join(directory, "codex");
    const sessionDirectory = join(codexHome, "sessions", "2026", "07", "30");
    const workspace = join(directory, "workspace");
    mkdirSync(sessionDirectory, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const sessionId = "019c0000-0000-7000-8000-000000000001";
    const sessionFile = join(sessionDirectory, `rollout-2026-07-30T12-00-00-${sessionId}.jsonl`);
    writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd: workspace } })}\n`,
    );
    expect(sessionFolderFromFile("codex", sessionFile, sessionId)).toBe(canonicalFolderPath(workspace));

    const credential = { backend: "protected-file" as const, path: "/tmp/credential.json" };
    let config: CollectorConfig = {
      ...buildDefaultConfig(),
      codexHome,
      enabledAgents: ["codex"],
      destinations: {
        default: { serverUrl: "https://default.example.com", credential },
        workspace: { serverUrl: "https://workspace.example.com", credential },
      },
    };
    config = setCollectorRoute(config, "codex", ["default"]);
    config = setCollectorFolderRoute(config, "codex", workspace, ["workspace"]);
    const resolver = new CollectorSessionFolderResolver(config);
    const event: InternalUsageEvent = {
      ...defaultSourceForAgent("codex"),
      ...identity,
      sourceEventId: "event-1",
      occurredAt: "2026-07-30T12:00:00.000Z",
      runId: sessionId,
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      costBasis: "usage_only",
      status: "unknown",
      metadata: {},
    };

    const onRouting = vi.fn();
    const routed = routeEvents(config, [event], undefined, resolver, onRouting);
    expect([...routed.keys()]).toEqual(["workspace"]);
    expect(onRouting).toHaveBeenCalledWith({
      agent: "codex",
      sessionId,
      folder: canonicalFolderPath(workspace),
    });
    expect(JSON.stringify(routed.get("workspace"))).not.toContain(canonicalFolderPath(workspace));
  });

  it("indexes Claude Code session IDs from JSONL content and falls back when a folder is missing", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-claude-session-folder-"));
    temporaryDirectories.push(directory);
    const claudeHome = join(directory, "claude");
    const projectDirectory = join(claudeHome, "projects", "encoded-project");
    const workspace = join(directory, "workspace");
    mkdirSync(projectDirectory, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const sessionId = "session-from-jsonl-content";
    const sessionFile = join(projectDirectory, "agent-child-file.jsonl");
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "summary", summary: "local-only" }),
        JSON.stringify({ type: "assistant", sessionId, cwd: workspace }),
        "{partial",
      ].join("\n"),
    );

    expect(sessionFolderFromFile("claude-code", sessionFile, sessionId)).toBe(canonicalFolderPath(workspace));
    const resolver = new CollectorSessionFolderResolver({ claudeHome });
    expect(resolver.resolve("claude-code", sessionId)).toBe(canonicalFolderPath(workspace));
    expect(resolver.resolve("claude-code", "missing-session")).toBeUndefined();
    const lateSessionId = "session-created-after-index";
    const initialTime = Date.now();
    const now = vi.spyOn(Date, "now");
    expect(resolver.resolve("claude-code", lateSessionId)).toBeUndefined();
    writeFileSync(
      join(projectDirectory, "agent-late-file.jsonl"),
      `${JSON.stringify({ type: "assistant", sessionId: lateSessionId, cwd: workspace })}\n`,
    );
    now.mockReturnValue(initialTime + 3_000);
    expect(resolver.resolve("claude-code", lateSessionId)).toBe(canonicalFolderPath(workspace));
    now.mockRestore();

    const credential = { backend: "protected-file" as const, path: "/tmp/credential.json" };
    let config: CollectorConfig = {
      ...buildDefaultConfig(),
      enabledAgents: ["claude-code"],
      destinations: {
        default: { serverUrl: "https://default.example.com", credential },
        workspace: { serverUrl: "https://workspace.example.com", credential },
      },
      routes: { "claude-code": ["default"] },
    };
    config = setCollectorFolderRoute(config, "claude-code", workspace, ["workspace"]);
    const event: InternalUsageEvent = {
      ...defaultSourceForAgent("claude-code"),
      ...identity,
      sourceEventId: "event-missing-folder",
      occurredAt: "2026-07-30T12:00:00.000Z",
      runId: "missing-session",
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      costBasis: "usage_only",
      status: "unknown",
      metadata: {},
    };
    const onRouting = vi.fn();
    const routed = routeEvents(config, [event], undefined, resolver, onRouting);
    expect([...routed.keys()]).toEqual(["default"]);
    expect(onRouting).toHaveBeenCalledWith({
      agent: "claude-code",
      sessionId: "missing-session",
      folder: undefined,
    });
  });

  it("reads a v1 config without disrupting an older service, then persists it on an explicit write", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-v1-config-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        createdAt: "2026-07-10T00:00:00.000Z",
        updatedAt: "2026-07-10T00:00:00.000Z",
        serverUrl: "https://www.runtraice.com",
        credential: { backend: "protected-file", path: join(directory, "credential.json") },
        authorization: {
          type: "oauth",
          clientId: "traice-collector",
          workspaceId: "workspace-1",
          workspaceName: "Live Demo",
          workspaceSlug: "live-demo",
          scopes: ["internal_usage:write"],
          authorizedAt: "2026-07-10T00:00:00.000Z",
        },
        profiles: {
          sandbox: {
            serverUrl: "https://www.runtraice.com",
            credential: { backend: "protected-file", path: join(directory, "sandbox.json") },
          },
        },
        activeProfile: "default",
        mirrorProfiles: ["sandbox"],
        listenHost: "127.0.0.1",
        listenPort: 4318,
        includePrompts: false,
        enabledAgents: ["codex"],
        identity,
        sources: { codex: defaultSourceForAgent("codex") },
      }),
    );

    const config = loadCollectorConfig(configPath);

    expect(config.version).toBe(2);
    expect(Object.keys(config.destinations)).toEqual(["live-demo", "sandbox"]);
    expect(config.routes?.codex).toEqual(["live-demo", "sandbox"]);
    expect(readFileSync(configPath, "utf8")).toContain('"version":1');
    expect(readdirSync(directory)).not.toContain("backups");

    writeCollectorConfig(config, configPath);

    expect(readFileSync(configPath, "utf8")).toContain('"version": 2');
    expect(readFileSync(join(directory, "backups", readdirSync(join(directory, "backups"))[0]!), "utf8")).toContain(
      '"version": 1',
    );
  });

  it("does not overwrite a same-slug destination from another server", () => {
    expect(
      destinationNameFromWorkspace(
        { id: "workspace-1", name: "Acme", slug: "acme" },
        {
          acme: {
            serverUrl: "https://example.test",
            authorization: {
              type: "oauth",
              clientId: "traice-collector",
              workspaceId: "workspace-1",
              workspaceName: "Acme",
              scopes: [],
              authorizedAt: "2026-07-24T00:00:00.000Z",
            },
          },
        },
        "https://www.runtraice.com",
      ),
    ).toBe("acme-2");
  });

  it("isolates destination delivery failures while keeping the primary result authoritative", async () => {
    const event = {
      occurredAt: "2026-07-23T09:00:00.000Z",
      sourceKey: "codex-local",
      sourceName: "Codex local collector",
      sourceKind: "codex_otel",
      tool: "codex",
      category: "coding_agent",
      sourceEventId: "event-1",
      totalTokens: 2,
      costBasis: "usage_only",
    } satisfies InternalUsageEvent;
    const primary = vi.fn(async () => 1);
    const secondary = vi.fn(async () => {
      throw new Error("destination unavailable");
    });

    const deliveries = await forwardEventsToDestinations(
      [event],
      [
        { name: "live-demo", config: collectorConfig(), forward: primary },
        { name: "test-zoro", config: collectorConfig(), forward: secondary },
      ],
    );

    expect(deliveries).toEqual([
      { name: "live-demo", primary: true, accepted: 1 },
      { name: "test-zoro", primary: false, accepted: 0, error: "destination unavailable" },
    ]);
    expect(primary).toHaveBeenCalledOnce();
    expect(secondary).toHaveBeenCalledOnce();
  });

  it("warms destination authorization without blocking startup on an expired primary", async () => {
    const report = vi.fn();
    const expired = vi.fn(async () => {
      throw new Error("authorization expired");
    });
    const healthy = vi.fn(async () => "production-token");

    warmDestinationAuthorizations(
      [
        { name: "staging-alex", getAccessToken: expired },
        { name: "production-live-demo", getAccessToken: healthy },
      ],
      report,
    );

    expect(expired).toHaveBeenCalledOnce();
    expect(healthy).toHaveBeenCalledOnce();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(report).toHaveBeenCalledWith(
      '[traice-collector] destination "staging-alex" authorization delayed: authorization expired',
    );
  });

  it("dry-runs a bounded Codex backfill without reading transcript content into the result", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-codex-backfill-"));
    temporaryDirectories.push(directory);
    const sessions = join(directory, "sessions", "2026", "07", "10");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, "rollout.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "session-1" } }),
        JSON.stringify({
          timestamp: "2026-07-09T23:59:00.000Z",
          type: "event_msg",
          payload: { type: "token_count", info: { last_token_usage: { total_tokens: 99 } } },
        }),
        JSON.stringify({
          timestamp: "2026-07-10T12:00:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 10,
                cached_input_tokens: 4,
                output_tokens: 3,
                reasoning_output_tokens: 2,
                total_tokens: 13,
              },
              last_token_usage: {
                input_tokens: 10,
                cached_input_tokens: 4,
                output_tokens: 3,
                reasoning_output_tokens: 2,
                total_tokens: 13,
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-07-10T12:00:00.500Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 10,
                cached_input_tokens: 4,
                output_tokens: 3,
                reasoning_output_tokens: 2,
                total_tokens: 13,
              },
              last_token_usage: {
                input_tokens: 10,
                cached_input_tokens: 4,
                output_tokens: 3,
                reasoning_output_tokens: 2,
                total_tokens: 13,
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-07-10T12:00:01.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "must not appear" },
        }),
      ].join("\n"),
    );

    const result = dryRunCodexBackfill({
      codexHome: directory,
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-11T00:00:00.000Z",
    });

    expect(result).toMatchObject({
      dryRun: true,
      sendsData: false,
      filesDiscovered: 1,
      filesWithUsage: 1,
      sessionsWithUsage: 1,
      usageEvents: 1,
      duplicateEventIds: 0,
      repeatedSnapshotsSkipped: 1,
      tokens: { input: 10, cachedInput: 4, output: 3, reasoningOutput: 2, total: 13 },
    });
    expect(JSON.stringify(result)).not.toContain("must not appear");
  });

  it("finishes an empty folder-only backfill without requiring an unrelated default destination", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-empty-folder-backfill-"));
    temporaryDirectories.push(directory);
    const workspace = join(directory, "workspace");
    mkdirSync(join(directory, "codex", "sessions"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    let config: CollectorConfig = {
      ...buildDefaultConfig(),
      enabledAgents: ["codex"],
      destinations: {
        first: { serverUrl: "https://first.example.test", apiKey: "first-key" },
        second: { serverUrl: "https://second.example.test", apiKey: "second-key" },
      },
      sources: { codex: defaultSourceForAgent("codex") },
    };
    config = setCollectorFolderRoute(config, "codex", workspace, ["second"]);
    const configPath = join(directory, "collector.json");
    writeFileSync(configPath, JSON.stringify(config));
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(
      backfillCodex({
        configPath,
        codexHome: join(directory, "codex"),
        since: "2026-07-10T00:00:00.000Z",
        until: "2026-07-11T00:00:00.000Z",
      }),
    ).resolves.toMatchObject({ usageEvents: 0, uploadCandidates: 0, accepted: 0, dropped: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("skips matching live events before uploading a bounded Codex backfill", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-codex-backfill-upload-"));
    temporaryDirectories.push(directory);
    const sessions = join(directory, "codex", "sessions", "2026", "07", "10");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, "rollout.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "session-1" } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.4" } }),
        JSON.stringify({
          timestamp: "2026-07-10T12:00:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3, total_tokens: 13 },
              last_token_usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3, total_tokens: 13 },
            },
          },
        }),
      ].join("\n"),
    );
    const configPath = join(directory, "collector.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        ...collectorConfig(),
        serverUrl: "https://example.test",
        telemetryEnabledAt: { codex: "2026-07-10T13:00:00.000Z" },
      }),
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        usage: [
          {
            occurredAt: "2026-07-10T11:59:59.500Z",
            runId: "session-1",
            model: "gpt-5.4",
            inputTokens: 10,
            cacheReadTokens: 4,
            outputTokens: 3,
            totalTokens: 13,
            metadata: { eventName: "codex.sse_event" },
          },
        ],
      }),
    );

    const result = await backfillCodex({
      configPath,
      codexHome: join(directory, "codex"),
      since: "2026-07-10T00:00:00.000Z",
      now: new Date("2026-07-11T00:00:00.000Z"),
    });

    expect(result).toMatchObject({
      usageEvents: 1,
      liveEventsInspected: 1,
      crossModeDuplicatesSkipped: 1,
      uploadCandidates: 0,
      accepted: 0,
      dropped: 0,
      until: "2026-07-10T13:00:00.000Z",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
  });

  it("uses folder routes for Codex backfill without uploading the local path", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-codex-folder-backfill-"));
    temporaryDirectories.push(directory);
    const workspace = join(directory, "workspace");
    const sessions = join(directory, "codex", "sessions", "2026", "07", "10");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, "rollout.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "session-1", cwd: workspace } }),
        JSON.stringify({
          timestamp: "2026-07-10T12:00:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
              last_token_usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
            },
          },
        }),
      ].join("\n"),
    );
    const configPath = join(directory, "collector.json");
    let config: CollectorConfig = {
      ...buildDefaultConfig(),
      enabledAgents: ["codex"],
      destinations: {
        default: { serverUrl: "https://default.example.test", apiKey: "default-key" },
        workspace: { serverUrl: "https://workspace.example.test", apiKey: "workspace-key" },
      },
      routes: { codex: ["default"] },
      sources: { codex: defaultSourceForAgent("codex") },
    };
    config = setCollectorFolderRoute(config, "codex", workspace, ["workspace"]);
    writeFileSync(configPath, JSON.stringify(config));
    const uploadedBodies: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      expect(url).toContain("workspace.example.test");
      if (url.includes("/api/v1/collector/usage")) return Response.json({ usage: [] });
      uploadedBodies.push(String(init?.body));
      return Response.json({ accepted: 1 });
    });

    const result = await backfillCodex({
      configPath,
      codexHome: join(directory, "codex"),
      since: "2026-07-10T00:00:00.000Z",
      until: "2026-07-11T00:00:00.000Z",
    });

    expect(result).toMatchObject({ uploadCandidates: 1, accepted: 1, dropped: 0 });
    expect(uploadedBodies).toHaveLength(1);
    expect(uploadedBodies[0]).not.toContain(canonicalFolderPath(workspace));
    fetchSpy.mockRestore();

    const overrideBodies: string[] = [];
    const overrideFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      expect(url).toContain("default.example.test");
      if (url.includes("/api/v1/collector/usage")) return Response.json({ usage: [] });
      overrideBodies.push(String(init?.body));
      return Response.json({ accepted: 1 });
    });

    await expect(
      backfillCodex({
        configPath,
        codexHome: join(directory, "codex"),
        destination: "default",
        since: "2026-07-10T00:00:00.000Z",
        until: "2026-07-11T00:00:00.000Z",
      }),
    ).resolves.toMatchObject({ uploadCandidates: 1, accepted: 1, dropped: 0 });
    expect(overrideBodies).toHaveLength(1);
    expect(overrideBodies[0]).not.toContain(canonicalFolderPath(workspace));
    overrideFetchSpy.mockRestore();
  });

  it("paginates live usage so interrupted backfills with more than 500 rows remain retryable", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-codex-backfill-pagination-"));
    temporaryDirectories.push(directory);
    const sessions = join(directory, "codex", "sessions", "2026", "07", "10");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, "rollout.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "session-1" } }),
        JSON.stringify({
          timestamp: "2026-07-10T12:00:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
              last_token_usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
            },
          },
        }),
      ].join("\n"),
    );
    const configPath = join(directory, "collector.json");
    writeFileSync(configPath, JSON.stringify({ ...collectorConfig(), serverUrl: "https://example.test" }));
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({
          usage: [
            {
              occurredAt: "2026-07-10T10:00:00.000Z",
              runId: "another-session",
              inputTokens: 1,
              cacheReadTokens: 0,
              outputTokens: 1,
              totalTokens: 2,
            },
          ],
          nextCursor: "usage-500",
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          usage: [
            {
              occurredAt: "2026-07-10T11:59:59.500Z",
              runId: "session-1",
              inputTokens: 10,
              cacheReadTokens: 0,
              outputTokens: 3,
              totalTokens: 13,
            },
          ],
          nextCursor: null,
        }),
      );

    const result = await backfillCodex({
      configPath,
      codexHome: join(directory, "codex"),
      since: "2026-07-10T00:00:00.000Z",
      now: new Date("2026-07-11T00:00:00.000Z"),
    });

    expect(result).toMatchObject({
      liveEventsInspected: 2,
      crossModeDuplicatesSkipped: 1,
      uploadCandidates: 0,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("kind=live");
    expect(String(fetchSpy.mock.calls[1]?.[0])).toContain("cursor=usage-500");
    fetchSpy.mockRestore();
  });

  it("does not duplicate ambiguous payloads when multiple agents are enabled", () => {
    const config: CollectorConfig = {
      version: 2,
      createdAt: "2026-07-10T00:00:00.000Z",
      updatedAt: "2026-07-10T00:00:00.000Z",
      destinations: {},
      listenHost: "127.0.0.1",
      listenPort: 4318,
      includePrompts: false,
      enabledAgents: ["claude-code", "codex"],
      identity,
      sources: {
        "claude-code": defaultSourceForAgent("claude-code"),
        codex: defaultSourceForAgent("codex"),
      },
    };

    expect(
      normalizePayloadForRequest("/v1/logs", logPayload("unknown", "model", 1, 1), config, undefined, config.createdAt),
    ).toEqual([]);
    expect(
      normalizePayloadForRequest("/v1/logs", logPayload("codex", "model", 1, 1), config, undefined, config.createdAt),
    ).toHaveLength(1);
  });

  it("accepts bounded direct platform usage through the local collector", () => {
    const config: CollectorConfig = {
      version: 2,
      createdAt: "2026-07-10T00:00:00.000Z",
      updatedAt: "2026-07-10T00:00:00.000Z",
      destinations: {},
      listenHost: "127.0.0.1",
      listenPort: 4318,
      includePrompts: false,
      enabledAgents: ["codex"],
      identity,
      sources: { codex: defaultSourceForAgent("codex") },
    };

    expect(
      normalizeDirectInternalUsagePayload(
        {
          events: [
            {
              sourceKey: "traice-platform-local",
              sourceName: "trAIce platform (local)",
              sourceKind: "platform",
              tool: "generateText",
              category: "other",
              sourceEventId: "platform-call-1",
              occurredAt: "2026-07-10T12:00:00.000Z",
              provider: "google-vertex",
              model: "gemini-3.1-pro-preview",
              inputTokens: 100,
              outputTokens: 20,
              metadata: { env: "development", apiKey: "must-redact" },
            },
          ],
        },
        config,
      ),
    ).toEqual([
      expect.objectContaining({
        sourceEventId: "platform-call-1",
        employeeEmail: "alex@example.com",
        sourcePrincipal: "host:user",
        inputTokens: 100,
        outputTokens: 20,
        metadata: { env: "development", apiKey: "[redacted]" },
      }),
    ]);
  });

  it("detects Codex and Claude Code from structured OTLP attributes", () => {
    const enabled = ["claude-code", "codex"] as const;
    expect(inferAgents(logPayload("codex", "gpt-5.6-sol", 1, 1), [...enabled])).toEqual(["codex"]);
    expect(inferAgents(logPayload("claude-code", "claude-opus-4", 1, 1), [...enabled])).toEqual(["claude-code"]);
    expect(inferAgents(currentCodexLogPayload(), [...enabled])).toEqual(["codex"]);
    expect(inferAgents(logPayload("unknown", "unrecognized-model", 1, 1), [...enabled])).toEqual([]);
  });

  it("forwards large payloads in bounded batches", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { events: unknown[] };
      expect(new Headers(init?.headers).get("x-traice-collector-version")).toBe(packageMetadata.version);
      return Response.json({ accepted: body.events.length });
    });

    const onBatch = vi.fn();
    const sent = await forwardEvents(
      collectorConfig(),
      Array.from({ length: 23 }, (_, i) => usageEvent(i)),
      {
        fetchImpl,
        batchSize: 10,
        onBatch,
      },
    );

    expect(sent).toBe(23);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).events.length)).toEqual([10, 10, 3]);
    expect(onBatch.mock.calls.map(([progress]) => progress)).toEqual([
      { processed: 10, total: 23, accepted: 10 },
      { processed: 20, total: 23, accepted: 20 },
      { processed: 23, total: 23, accepted: 23 },
    ]);
  });

  it("retries transient downstream failures with exponential backoff", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ accepted: 1 }));
    const sleep = vi.fn(async () => undefined);

    await expect(
      forwardEvents(collectorConfig(), [usageEvent(1)], {
        fetchImpl,
        sleep,
        maxAttempts: 3,
        random: () => 0.5,
      }),
    ).resolves.toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(250);
  });

  it("retries a request that Vercel's bot protection challenged, but not trAIce's own 403", async () => {
    const challenge = () =>
      new Response("<html>Vercel Security Checkpoint</html>", {
        status: 403,
        headers: { "content-type": "text/html", "x-vercel-mitigated": "challenge" },
      });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(Response.json({ accepted: 1 }));
    const sleep = vi.fn(async () => undefined);

    await expect(
      forwardEvents(collectorConfig(), [usageEvent(1)], { fetchImpl, sleep, maxAttempts: 3, random: () => 0.5 }),
    ).resolves.toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const refused = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: "forbidden" }, { status: 403 }));
    await expect(
      forwardEvents(collectorConfig(), [usageEvent(1)], { fetchImpl: refused, sleep, maxAttempts: 3 }),
    ).rejects.toThrow("returned 403");
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("honors rate-limit retry guidance and caps the delay", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("busy", { status: 429, headers: { "Retry-After": "30" } }))
      .mockResolvedValueOnce(Response.json({ accepted: 1 }));
    const sleep = vi.fn(async () => undefined);

    await forwardEvents(collectorConfig(), [usageEvent(1)], {
      fetchImpl,
      sleep,
      maxAttempts: 2,
      maxRetryDelayMs: 500,
    });

    expect(sleep).toHaveBeenCalledWith(500);
  });

  it("persists, bounds, reloads, and acknowledges the durable outbox", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-outbox-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "state", "outbox.ndjson");
    const outbox = new CollectorOutbox(path, 2);
    await outbox.initialize();

    expect(await outbox.enqueue([usageEvent(1), usageEvent(2), usageEvent(3)])).toEqual({
      queued: 2,
      deduplicated: 0,
      dropped: 1,
    });
    expect(outbox.stats()).toMatchObject({ queued: 2, overflowDropped: 1 });

    const restored = new CollectorOutbox(path, 2);
    await restored.initialize();
    expect((await restored.peek(10)).map((event) => event.sourceEventId)).toEqual(["event-2", "event-3"]);
    expect(await restored.enqueue([usageEvent(3)])).toMatchObject({ deduplicated: 1, queued: 0 });
    await restored.acknowledge(["event-2", "event-3"]);
    expect(restored.stats()).toMatchObject({ queued: 0, delivered: 2 });
  });

  it("serializes concurrent forwarding requests", async () => {
    let releaseFirst!: () => void;
    const firstResponse = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let active = 0;
    let maxActive = 0;
    const fetchImpl = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (fetchImpl.mock.calls.length === 1) await firstResponse;
      active -= 1;
      return Response.json({ accepted: 1 });
    });
    const enqueue = createSerializedEventForwarder({ fetchImpl });

    const first = enqueue(collectorConfig(), [usageEvent(1)]);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const second = enqueue(collectorConfig(), [usageEvent(2)]);
    await Promise.resolve();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual([1, 1]);
    expect(maxActive).toBe(1);
  });

  it("stores credentials through an OS keyring reference without writing the secret to config", async () => {
    const passwords = new Map<string, string>();
    const dependencies = {
      createKeyringEntry: (service: string, account: string) => ({
        setPassword: async (password: string) => {
          passwords.set(`${service}:${account}`, password);
        },
        getPassword: async () => passwords.get(`${service}:${account}`),
      }),
    };
    const result = await storeCollectorCredential(
      "/tmp/traice-test/config.json",
      "secret-value",
      "keyring",
      dependencies,
    );

    expect(result.credential.backend).toBe("os-keyring");
    expect(await readCollectorCredential(result.credential, dependencies)).toBe("secret-value");
    expect(JSON.stringify(result.credential)).not.toContain("secret-value");
  });

  it("recovers when a native keyring requires deleting an existing item before replacement", async () => {
    let value = "old-secret";
    let firstWrite = true;
    const setPassword = vi.fn(async (next: string) => {
      if (firstWrite) {
        firstWrite = false;
        throw new Error("The specified item already exists in the keychain.");
      }
      value = next;
    });
    const deletePassword = vi.fn(async () => {
      value = "";
    });

    const result = await storeCollectorCredential("/tmp/traice-keyring-replace/config.json", "new-secret", "keyring", {
      createKeyringEntry: () => ({
        setPassword,
        getPassword: async () => value || undefined,
        deletePassword,
      }),
    });

    expect(result.credential.backend).toBe("os-keyring");
    expect(deletePassword).toHaveBeenCalledOnce();
    expect(setPassword).toHaveBeenCalledTimes(2);
    expect(value).toBe("new-secret");
  });

  it("uses a protected-file fallback without keeping the key in collector config", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-credentials-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.json");
    await installAgent({
      agent: "codex",
      configPath,
      apiKey: "lm_live_test_secret",
      credentialStore: "file",
      codexHome: join(directory, "codex"),
    });

    const configText = readFileSync(configPath, "utf8");
    const config = JSON.parse(configText) as CollectorConfig;
    expect(configText).not.toContain("lm_live_test_secret");
    expect(config.destinations["api-key"]?.credential?.backend).toBe("protected-file");
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(await readCollectorCredential(config.destinations["api-key"]!.credential!)).toBe("lm_live_test_secret");
  });

  it("writes a macOS LaunchAgent with absolute runtime paths", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-service-"));
    temporaryDirectories.push(directory);
    const commands: Array<{ command: string; args: string[]; ignoreFailure?: boolean }> = [];

    const result = installCollectorService(
      { agent: "codex", configPath: join(directory, "config.json"), packageVersion: "0.2.5" },
      {
        platform: "darwin",
        home: directory,
        uid: 501,
        prepareRuntime: () => ({ nodePath: "/absolute/node", cliPath: "/absolute/collector-cli.cjs" }),
        run: (command, args, ignoreFailure) => commands.push({ command, args, ignoreFailure }),
      },
    );

    const plist = readFileSync(result.definitionPath, "utf8");
    expect(plist).toContain("<string>/absolute/node</string>");
    expect(plist).toContain("<string>/absolute/collector-cli.cjs</string>");
    expect(plist).toContain(`<string>${join(directory, "config.json")}</string>`);
    expect(plist).not.toContain("<string>--agent</string>");
    expect(commands).toEqual([
      {
        command: "launchctl",
        args: ["bootout", "gui/501", result.definitionPath],
        ignoreFailure: true,
      },
      { command: "launchctl", args: ["bootstrap", "gui/501", result.definitionPath], ignoreFailure: undefined },
      {
        command: "launchctl",
        args: ["kickstart", "-k", "gui/501/com.traice.collector"],
        ignoreFailure: undefined,
      },
    ]);
  });

  it("detects and refreshes an outdated pinned collector service", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-service-version-"));
    temporaryDirectories.push(directory);
    const definitionDirectory = join(directory, "Library/LaunchAgents");
    const definitionPath = join(definitionDirectory, "com.traice.collector.plist");
    mkdirSync(definitionDirectory, { recursive: true });
    writeFileSync(
      definitionPath,
      `<string>${join(directory, ".traice/collector/runtime/versions/0.6.0/node_modules/@traice/collector/dist/cli.cjs")}</string>`,
    );
    const installService = vi.fn(() => ({
      platform: "darwin" as const,
      status: "installed" as const,
      definitionPath,
      nodePath: "/tmp/node",
      cliPath: "/tmp/collector",
    }));

    expect(installedCollectorServiceVersion({ platform: "darwin", home: directory })).toBe("0.6.0");
    expect(
      refreshCollectorServiceIfOutdated(
        { configPath: join(directory, "config.json"), packageVersion: "0.7.1" },
        { platform: "darwin", home: directory, installService },
      ),
    ).toMatchObject({ status: "installed" });
    expect(installService).toHaveBeenCalledWith(
      {
        configPath: join(directory, "config.json"),
        packageVersion: "0.7.1",
      },
      expect.objectContaining({
        platform: "darwin",
        home: directory,
      }),
    );
  });

  it("checks and installs collector updates through the singleton service", async () => {
    const installService = vi.fn(() => ({
      platform: "darwin" as const,
      status: "installed" as const,
      definitionPath: "/tmp/collector.plist",
      nodePath: "/tmp/node",
      cliPath: "/tmp/collector",
    }));
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ version: "0.6.0" }));

    await expect(checkCollectorUpdate(fetchImpl, "0.5.0")).resolves.toMatchObject({
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateAvailable: true,
    });
    await expect(
      updateCollector({ configPath: "/tmp/config.json", targetVersion: "0.6.0" }, { installService }),
    ).resolves.toMatchObject({ latestVersion: "0.6.0", service: { status: "installed" } });
    expect(installService).toHaveBeenCalledWith({
      configPath: "/tmp/config.json",
      packageVersion: "0.6.0",
    });
  });

  function installWindowsService(directory: string, refuseTask: boolean) {
    const appData = join(directory, "AppData", "Roaming");
    const configPath = join(directory, ".traice", "collector", "config.json");
    const commands: Array<{ command: string; args: string[]; ignoreFailure?: boolean }> = [];
    const result = installCollectorService(
      { agent: "codex", configPath, packageVersion: "0.2.8" },
      {
        platform: "win32",
        home: directory,
        appData,
        windowsUser: "CONTOSO\\alex",
        prepareRuntime: () => ({
          nodePath: "C:\\Program Files\\nodejs\\node.exe",
          cliPath: join(directory, ".traice", "collector", "runtime", "versions", "0.2.8", "cli.cjs"),
        }),
        run: (command, args, ignoreFailure) => {
          commands.push({ command, args, ignoreFailure });
          if (refuseTask && command === "schtasks.exe" && args[0] === "/Create") throw new Error("Access is denied.");
        },
      },
    );
    return { appData, configPath, commands, result };
  }

  it("installs a per-user Task Scheduler task on Windows and removes the Startup launcher", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-windows-service-"));
    temporaryDirectories.push(directory);
    const startup = join(directory, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
    mkdirSync(startup, { recursive: true });
    writeFileSync(join(startup, "trAIce Collector.vbs"), "");

    const { appData, commands, result } = installWindowsService(directory, false);

    expect(result).toMatchObject({
      windowsStart: "task-scheduler",
      definitionPath: "Task Scheduler: trAIce Collector",
    });
    expect(existsSync(join(startup, "trAIce Collector.vbs"))).toBe(false);
    const taskPath = join(directory, ".traice", "collector", "service", "traice-collector-task.xml");
    const bytes = readFileSync(taskPath);
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xfe]);
    const xml = bytes.subarray(2).toString("utf16le");
    expect(xml).toContain("<LogonTrigger><Enabled>true</Enabled><UserId>CONTOSO\\alex</UserId></LogonTrigger>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("<Command>C:\\Program Files\\nodejs\\node.exe</Command>");
    expect(xml).toContain("service-start");
    expect(xml).not.toContain("apiKey");
    expect(commands.map(({ command, args }) => [command, args[0]])).toEqual([
      ["schtasks.exe", "/End"],
      ["powershell.exe", "-NoProfile"],
      ["schtasks.exe", "/Create"],
      ["schtasks.exe", "/Run"],
    ]);
    expect(commands[2]!.args).toEqual(["/Create", "/TN", "trAIce Collector", "/XML", taskPath, "/F"]);
    expect(installedCollectorServiceVersion({ platform: "win32", home: directory, appData })).toBe("0.2.8");
    expect(
      getCollectorServiceStatus({
        platform: "win32",
        home: directory,
        appData,
        expectedVersion: "0.2.8",
        run: () => ({ status: 0, stdout: "TaskName: \\trAIce Collector", stderr: "" }),
      }),
    ).toMatchObject({
      ok: true,
      state: "installed",
      definitionPath: "Task Scheduler: trAIce Collector",
      version: "0.2.8",
    });
  });

  it("falls back to the hidden Startup launcher when Task Scheduler refuses the task", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-windows-fallback-"));
    temporaryDirectories.push(directory);

    const { appData, commands, result } = installWindowsService(directory, true);

    expect(result).toMatchObject({ windowsStart: "startup-launcher" });
    expect(result.note).toContain("Task Scheduler refused");
    const commandPath = join(directory, ".traice", "collector", "service", "traice-collector.cmd");
    const command = readFileSync(commandPath, "utf8");
    const launcher = readFileSync(result.definitionPath, "utf8");
    expect(command).toContain('"C:\\Program Files\\nodejs\\node.exe"');
    expect(command).toContain(":restart");
    expect(command).not.toContain("apiKey");
    expect(launcher).toContain("WScript.Shell");
    expect(launcher).toContain(commandPath);
    expect(existsSync(join(directory, ".traice", "collector", "service", "traice-collector-task.xml"))).toBe(false);
    expect(commands.at(-1)).toEqual({
      command: "wscript.exe",
      args: [result.definitionPath],
      ignoreFailure: undefined,
    });
    expect(
      getCollectorServiceStatus({
        platform: "win32",
        home: directory,
        appData,
        expectedVersion: "0.2.8",
        run: () => ({ status: 1, stdout: "", stderr: "not found" }),
      }),
    ).toMatchObject({ ok: true, state: "installed", definitionPath: result.definitionPath });
  });

  it("reuses a valid persisted credential without prompting", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-setup-reuse-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.json");
    await installAgent({
      agent: "codex",
      configPath,
      serverUrl: "https://runtraice.com",
      apiKey: "persisted-key",
      credentialStore: "file",
      codexHome: join(directory, "codex"),
    });
    const promptSecret = vi.fn(async () => {
      throw new Error("prompt should not run");
    });
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer persisted-key");
      return Response.json({ usage: [] });
    });

    const result = await setupAgent(
      { agent: "codex", configPath, service: false, backfill: false, codexHome: join(directory, "codex") },
      { fetchImpl, promptSecret },
    );

    expect(result.connection.ok).toBe(true);
    expect(promptSecret).not.toHaveBeenCalled();
  });

  it("does not backfill Codex history unless setup explicitly opts in", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-setup-no-backfill-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.json");
    await installAgent({
      agent: "codex",
      configPath,
      serverUrl: "https://runtraice.com",
      apiKey: "persisted-key",
      credentialStore: "file",
      codexHome: join(directory, "codex"),
    });
    const runBackfill = vi.fn();

    const result = await setupAgent(
      { agent: "codex", configPath, service: false, codexHome: join(directory, "codex") },
      { fetchImpl: async () => Response.json({ ok: true }), runBackfill },
    );

    expect(result.backfill).toBeUndefined();
    expect(runBackfill).not.toHaveBeenCalled();
    const configured = JSON.parse(readFileSync(configPath, "utf8")) as CollectorConfig;
    expect(configured.telemetryEnabledAt?.codex).toMatch(/^20\d\d-/);
    configured.telemetryEnabledAt = { codex: "2026-07-24T00:00:00.000Z" };
    writeFileSync(configPath, JSON.stringify(configured));

    await setupAgent(
      { agent: "codex", configPath, service: false, codexHome: join(directory, "codex") },
      { fetchImpl: async () => Response.json({ ok: true }), runBackfill },
    );
    expect((JSON.parse(readFileSync(configPath, "utf8")) as CollectorConfig).telemetryEnabledAt?.codex).toBe(
      "2026-07-24T00:00:00.000Z",
    );
  });

  it("replaces a persisted API key rejected by the server with browser authorization", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-setup-replace-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.json");
    await installAgent({
      agent: "codex",
      configPath,
      serverUrl: "https://runtraice.com",
      apiKey: "expired-key",
      credentialStore: "file",
      codexHome: join(directory, "codex"),
    });
    const promptSecret = vi.fn(async () => {
      throw new Error("API key prompt should not run");
    });
    const report = vi.fn();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: "invalid_api_key" }, { status: 401 }))
      .mockImplementationOnce(async (_url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tr_oauth_at_secret");
        return Response.json({ usage: [] });
      });
    const login = successfulBrowserLogin();

    await setupAgent(
      {
        agent: "codex",
        configPath,
        service: false,
        backfill: false,
        credentialStore: "file",
        codexHome: join(directory, "codex"),
      },
      { fetchImpl, promptSecret, report, login },
    );

    expect(report).toHaveBeenCalledWith(expect.stringContaining("rejected by https://www.runtraice.com"));
    expect(report).toHaveBeenCalledWith(expect.stringContaining("Opening browser authorization"));
    expect(promptSecret).not.toHaveBeenCalled();
    expect(login).toHaveBeenCalledOnce();
    const config = JSON.parse(readFileSync(configPath, "utf8")) as CollectorConfig;
    expect(config.destinations["api-key"]?.authorization).toMatchObject({
      type: "oauth",
      workspaceId: "workspace-1",
      workspaceName: "Staging Workspace",
    });
    expect(await readCollectorCredential(config.destinations["api-key"]!.credential!)).toContain("tr_oauth_at_secret");
  });

  it("authorizes a different server before presenting the saved credential", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-setup-server-change-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.json");
    await installAgent({
      agent: "codex",
      configPath,
      serverUrl: "https://www.runtraice.com",
      apiKey: "production-key",
      credentialStore: "file",
      codexHome: join(directory, "codex"),
    });
    const login = successfulBrowserLogin();
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe("https://staging.runtraice.com/api/v1/collector/me");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tr_oauth_at_secret");
      return Response.json({ usage: [] });
    });

    await setupAgent(
      {
        agent: "codex",
        configPath,
        serverUrl: "https://staging.runtraice.com",
        destination: "staging",
        workspaceHint: "friendly-workspace",
        service: false,
        backfill: false,
        credentialStore: "file",
        codexHome: join(directory, "codex"),
      },
      { fetchImpl, login },
    );

    expect(login).toHaveBeenCalledWith(
      expect.objectContaining({
        serverUrl: "https://staging.runtraice.com",
        destination: "staging",
        workspaceHint: "friendly-workspace",
      }),
      expect.any(Object),
    );
    expect(fetchImpl).toHaveBeenCalledOnce();
    const config = JSON.parse(readFileSync(configPath, "utf8")) as CollectorConfig;
    expect(config.destinations.staging?.serverUrl).toBe("https://staging.runtraice.com");
    expect(config.destinations.staging?.authorization?.workspaceName).toBe("Staging Workspace");
  });

  it("reports a healthy collector without exposing its credential", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-status-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.json");
    await installAgent({
      agent: "codex",
      configPath,
      serverUrl: "https://runtraice.com",
      apiKey: "status-secret-key",
      credentialStore: "file",
      codexHome: join(directory, "codex"),
    });
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:4318")) {
        return Response.json({
          ok: true,
          service: "traice-collector",
          agents: ["codex"],
          routing: { folderRoutes: 2, resolvedSessions: 3, unresolvedSessions: 1 },
        });
      }
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer status-secret-key");
      return Response.json({ usage: [] });
    });

    const result = await getCollectorStatus(
      { configPath, timeoutMs: 500 },
      {
        fetchImpl,
        checkService: () => ({ ok: true, platform: "darwin", state: "running" }),
      },
    );

    expect(result).toMatchObject({
      ok: true,
      config: { ok: true, serverUrl: "https://www.runtraice.com", agents: ["codex"] },
      credential: { ok: true, backend: "protected-file" },
      service: { ok: true, state: "running" },
      listener: {
        ok: true,
        routing: { folderRoutes: 2, resolvedSessions: 3, unresolvedSessions: 1 },
      },
      server: { ok: true },
    });
    expect(JSON.stringify(result)).not.toContain("status-secret-key");
    expect(formatCollectorStatus(result)).toContain("trAIce Collector: healthy");
    expect(formatCollectorStatus(result)).toContain("Folder routing: 3 resolved session(s), 1 unresolved session(s)");
  });

  it("checks every unique routed destination by default and keeps an explicit destination focused", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-status-routes-"));
    temporaryDirectories.push(directory);
    const configPath = await writeMultiDestinationStatusConfig(directory);
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:4318")) {
        return Response.json({ ok: true, service: "traice-collector", agents: ["codex", "claude-code"] });
      }
      const expectedCredential = url.startsWith("https://staging.runtraice.com")
        ? "Bearer staging-secret"
        : "Bearer production-secret";
      expect(new Headers(init?.headers).get("authorization")).toBe(expectedCredential);
      return Response.json({ ok: true });
    });
    const dependencies = {
      fetchImpl,
      checkService: () => ({ ok: true, platform: "darwin" as const, state: "running" as const }),
    };

    const result = await getCollectorStatus({ configPath, timeoutMs: 500 }, dependencies);

    expect(result).toMatchObject({
      ok: true,
      config: { ok: true, agents: ["codex", "claude-code"] },
      destinations: [
        {
          name: "staging-alex",
          ok: true,
          serverUrl: "https://staging.runtraice.com",
          credential: { ok: true, backend: "protected-file" },
          server: { ok: true },
        },
        {
          name: "production-live-demo",
          ok: true,
          serverUrl: "https://www.runtraice.com",
          credential: { ok: true, backend: "protected-file" },
          server: { ok: true },
        },
      ],
      credential: { ok: true, backend: "protected-file" },
      server: { ok: true },
    });
    expect(result.config).not.toHaveProperty("destination");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(formatCollectorStatus(result)).toContain("Destinations: 2 checked");
    expect(formatCollectorStatus(result)).toContain("  production-live-demo: ok");

    fetchImpl.mockClear();
    const focused = await getCollectorStatus(
      { configPath, destination: "production-live-demo", timeoutMs: 500 },
      dependencies,
    );

    expect(focused).toMatchObject({
      ok: true,
      config: {
        destination: "production-live-demo",
        serverUrl: "https://www.runtraice.com",
      },
      destinations: [{ name: "production-live-demo", ok: true }],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.some(([input]) => String(input).startsWith("https://staging.runtraice.com"))).toBe(
      false,
    );
  });

  it("fails aggregate status and scopes the issue when one routed destination is unavailable", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-status-route-failure-"));
    temporaryDirectories.push(directory);
    const configPath = await writeMultiDestinationStatusConfig(directory);
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:4318")) {
        return Response.json({ ok: true, service: "traice-collector", agents: ["codex", "claude-code"] });
      }
      if (url.startsWith("https://www.runtraice.com")) {
        return new Response("temporarily unavailable", { status: 503 });
      }
      return Response.json({ ok: true });
    });

    const result = await getCollectorStatus(
      { configPath, timeoutMs: 500 },
      {
        fetchImpl,
        checkService: () => ({ ok: true, platform: "darwin", state: "running" }),
      },
    );

    expect(result).toMatchObject({
      ok: false,
      destinations: [
        { name: "staging-alex", ok: true },
        {
          name: "production-live-demo",
          ok: false,
          credential: { ok: true },
          server: { ok: false },
        },
      ],
      credential: { ok: true },
      server: { ok: false },
    });
    expect(formatCollectorStatus(result)).toContain("  production-live-demo: failed");
    expect(formatCollectorStatus(result)).toContain("Issue (production-live-demo server):");
  });

  it("returns actionable status when the config is missing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-status-missing-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "missing.json");

    const result = await getCollectorStatus(
      { configPath },
      { checkService: () => ({ ok: false, platform: "darwin", state: "not-installed" }) },
    );

    expect(result.ok).toBe(false);
    expect(result.config).toMatchObject({ ok: false, path: configPath });
    expect(result.credential.message).toContain("Skipped");
  });

  it("distinguishes an installed but stopped macOS service", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-status-service-"));
    temporaryDirectories.push(directory);
    const definitionPath = join(directory, "Library/LaunchAgents/com.traice.collector.plist");
    mkdirSync(join(directory, "Library/LaunchAgents"), { recursive: true });
    writeFileSync(definitionPath, "<plist />");

    const result = getCollectorServiceStatus({
      platform: "darwin",
      home: directory,
      uid: 501,
      run: () => ({ status: 113, stdout: "", stderr: "Could not find service" }),
    });

    expect(result).toMatchObject({ ok: false, state: "stopped", definitionPath });
  });

  it("reports a running macOS service pinned to an incompatible collector version", () => {
    const directory = mkdtempSync(join(tmpdir(), "traice-collector-status-version-"));
    temporaryDirectories.push(directory);
    const definitionPath = join(directory, "Library/LaunchAgents/com.traice.collector.plist");
    mkdirSync(join(directory, "Library/LaunchAgents"), { recursive: true });
    writeFileSync(
      definitionPath,
      `<string>${join(directory, ".traice/collector/runtime/versions/0.6.0/node_modules/@traice/collector/dist/cli.cjs")}</string>`,
    );

    const result = getCollectorServiceStatus({
      platform: "darwin",
      home: directory,
      uid: 501,
      expectedVersion: "0.7.1",
      run: () => ({ status: 0, stdout: "state = running", stderr: "" }),
    });

    expect(result).toMatchObject({
      ok: false,
      state: "running",
      version: "0.6.0",
      expectedVersion: "0.7.1",
    });
    expect(result.message).toContain('Run "npx @traice/collector@latest update"');
  });
});

async function writeMultiDestinationStatusConfig(directory: string): Promise<string> {
  const configPath = join(directory, "config.json");
  const [staging, production] = await Promise.all([
    storeCollectorCredential(configPath, "staging-secret", "file", {}, "staging-alex"),
    storeCollectorCredential(configPath, "production-secret", "file", {}, "production-live-demo"),
  ]);
  writeCollectorConfig(
    {
      ...buildDefaultConfig(new Date("2026-07-25T00:00:00.000Z")),
      enabledAgents: ["codex", "claude-code"],
      destinations: {
        "staging-alex": {
          serverUrl: "https://staging.runtraice.com",
          credential: staging.credential,
        },
        "production-live-demo": {
          serverUrl: "https://www.runtraice.com",
          credential: production.credential,
        },
      },
      routes: {
        codex: ["staging-alex", "production-live-demo"],
        "claude-code": ["staging-alex"],
      },
    },
    configPath,
  );
  return configPath;
}

function successfulBrowserLogin() {
  return vi.fn(
    async (
      options: Parameters<typeof loginAndStoreCollectorAuthorization>[0],
      dependencies?: Parameters<typeof loginAndStoreCollectorAuthorization>[1],
    ) =>
      loginAndStoreCollectorAuthorization(
        {
          ...options,
          noBrowser: true,
        },
        {
          ...dependencies,
          fetchImpl: vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(
              Response.json({
                device_code: "device-secret",
                user_code: "ABCD-EFGH",
                verification_uri: "https://staging.runtraice.com/device",
                expires_in: 600,
                interval: 5,
              }),
            )
            .mockResolvedValueOnce(
              Response.json({
                access_token: "tr_oauth_at_secret",
                refresh_token: "tr_oauth_rt_secret",
                expires_in: 3600,
                scope: "collector:status internal_usage:dedupe internal_usage:write",
                workspace: { id: "workspace-1", name: "Staging Workspace" },
                user: { email: "alex@example.com" },
              }),
            ),
          report: () => {},
          sleep: async () => {},
          now: Date.now,
        },
      ),
  );
}

function collectorConfig(): ResolvedCollectorConfig {
  return {
    version: 2,
    createdAt: "2026-07-10T00:00:00.000Z",
    updatedAt: "2026-07-10T00:00:00.000Z",
    destinations: {
      "api-key": {
        serverUrl: "https://runtraice.com",
        apiKey: "lm_test",
      },
    },
    routes: { codex: ["api-key"] },
    serverUrl: "https://runtraice.com",
    apiKey: "lm_test",
    listenHost: "127.0.0.1",
    listenPort: 4318,
    includePrompts: false,
    enabledAgents: ["codex"],
    identity,
    sources: { codex: defaultSourceForAgent("codex") },
  };
}

function usageEvent(index: number): InternalUsageEvent {
  return {
    occurredAt: "2026-07-10T00:00:00.000Z",
    sourceKey: "codex-local",
    sourceName: "Codex local collector",
    sourceKind: "codex_otel",
    tool: "codex",
    category: "coding_agent",
    sourceEventId: `event-${index}`,
    inputTokens: 1,
    outputTokens: 1,
    totalTokens: 2,
    costUsd: 0,
    costBasis: "usage_only",
  };
}

function logPayload(serviceName: string, model: string, inputTokens: number, outputTokens: number) {
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: serviceName } }],
        },
        scopeLogs: [
          {
            logRecords: [
              {
                timeUnixNano: "1783641600000000000",
                severityText: "INFO",
                body: { stringValue: "response.completed" },
                attributes: [
                  { key: "event.name", value: { stringValue: "response.completed" } },
                  { key: "gen_ai.request.model", value: { stringValue: model } },
                  { key: "session.id", value: { stringValue: "session-1" } },
                  { key: "gen_ai.usage.input_tokens", value: { intValue: String(inputTokens) } },
                  { key: "gen_ai.usage.output_tokens", value: { intValue: String(outputTokens) } },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

function metricPayload(metricName: string, value: number) {
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: "claude-code" } }],
        },
        scopeMetrics: [
          {
            metrics: [
              {
                name: metricName,
                sum: {
                  dataPoints: [
                    {
                      timeUnixNano: "1783641600000000000",
                      attributes: [{ key: "gen_ai.request.model", value: { stringValue: "claude-3-5-sonnet" } }],
                      asInt: String(value),
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

function currentCodexLogPayload() {
  const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });
  return {
    resourceLogs: [
      {
        scopeLogs: [
          {
            logRecords: [
              {
                timeUnixNano: "0",
                attributes: [
                  attribute("event.name", "codex.sse_event"),
                  attribute("event.kind", "response.completed"),
                  attribute("event.timestamp", "2026-07-18T14:33:35.712Z"),
                  attribute("input_token_count", "16151"),
                  attribute("output_token_count", "23"),
                  attribute("cached_token_count", "2432"),
                  attribute("reasoning_token_count", "14"),
                  attribute("tool_token_count", "16174"),
                  attribute("conversation.id", "conversation-1"),
                  attribute("model", "gpt-5.4"),
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}
