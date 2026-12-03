import * as http from "http";
import { CloudAdapter, toCloudEvent, type CloudCostEvent } from "../src/adapters/cloud";
import {
  applyCollectionPolicy,
  collectionToggleOn,
  contentAllowed,
  outcomeSignalsOffEverywhere,
  parseCollectionPolicy,
  type CollectionPolicy,
} from "../src/collection";
import { normalizeCallId, toOutcomePayload } from "../src/outcomes";
import { configure, reportOutcome, resetConfig } from "../src/index";
import type { CostEvent } from "../src/types";

/** The shape trAIce returns as `collection` in GET /api/v1/policy. */
function serverPolicy(overrides: Partial<CollectionPolicy> = {}): CollectionPolicy {
  return {
    version: 1,
    identifiers: { userId: "send", tenantId: "send", sessionId: "send" },
    metadata: { mode: "keep", keys: ["pricedAs", "promptName", "promptVersion"] },
    errorMessages: { enabled: true, exceptFeatures: [] },
    promptFingerprints: { enabled: true, exceptFeatures: [] },
    outcomeSignals: { enabled: true, exceptFeatures: [] },
    content: { enabled: true, features: null, ratePct: 100 },
    ...overrides,
  };
}

function makeEvent(overrides: Partial<CostEvent> = {}): CostEvent {
  return {
    id: "evt-1",
    timestamp: "2026-12-03T10:00:00Z",
    provider: "openai",
    model: "gpt-4.1-mini",
    inputTokens: 100,
    outputTokens: 20,
    totalTokens: 120,
    inputCostUSD: 0.0001,
    outputCostUSD: 0.0001,
    totalCostUSD: 0.0002,
    latencyMs: 300,
    feature: "support-reply",
    ...overrides,
  };
}

function cloudEvent(overrides: Partial<CloudCostEvent> = {}): CloudCostEvent {
  return {
    source: "traice-sdk",
    externalId: "evt-1",
    ts: "2026-12-03T10:00:00Z",
    provider: "openai",
    model: "gpt-4.1-mini",
    feature: "support-reply",
    userId: "user-1",
    tenantId: "acme",
    promptHash: "v1:abc",
    prompt: "hello",
    output: "hi",
    promptTokens: 100,
    outputTokens: 20,
    totalTokens: 120,
    costUsd: 0.0002,
    metadata: {
      sessionId: "s-1",
      errorMessage: "boom",
      plan: "gold",
      customer_id: "acme",
      promptName: "reply",
      tags: { region: "eu", user_id: "user-1" },
    },
    ...overrides,
  };
}

describe("collection policy", () => {
  it("reads the policy trAIce sends and refuses a malformed one", () => {
    expect(parseCollectionPolicy(serverPolicy())).toEqual(serverPolicy());
    expect(parseCollectionPolicy(undefined)).toBeNull();
    expect(parseCollectionPolicy({ ...serverPolicy(), identifiers: { userId: "keep" } })).toBeNull();
    expect(parseCollectionPolicy({ ...serverPolicy(), metadata: { mode: "some", keys: [] } })).toBeNull();
    expect(parseCollectionPolicy({ ...serverPolicy(), content: { enabled: "yes" } })).toBeNull();
  });

  it("treats outcome signals as on when an older server does not send them", () => {
    const { outcomeSignals: _omitted, ...older } = serverPolicy();
    expect(parseCollectionPolicy(older)?.outcomeSignals).toEqual({ enabled: true, exceptFeatures: [] });
  });

  it("applies per-feature exceptions the way trAIce does", () => {
    expect(collectionToggleOn({ enabled: true, exceptFeatures: ["a"] }, "a")).toBe(false);
    expect(collectionToggleOn({ enabled: true, exceptFeatures: ["a"] }, "b")).toBe(true);
    expect(collectionToggleOn({ enabled: false, exceptFeatures: ["a"] }, "a")).toBe(true);
    expect(collectionToggleOn({ enabled: false, exceptFeatures: [] }, undefined)).toBe(false);
  });

  it("changes nothing until the policy is read", () => {
    const event = cloudEvent();
    expect(applyCollectionPolicy(event, null)).toBe(event);
    expect(contentAllowed(null, "x")).toBe(true);
    expect(outcomeSignalsOffEverywhere(null)).toBe(false);
  });

  it("does not send dropped identifiers or their copies", () => {
    const policy = serverPolicy({ identifiers: { userId: "drop", tenantId: "drop", sessionId: "drop" } });
    const sent = applyCollectionPolicy(cloudEvent(), policy);
    expect(sent.userId).toBeUndefined();
    expect(sent.tenantId).toBeUndefined();
    expect(sent.metadata).toEqual({
      errorMessage: "boom",
      plan: "gold",
      promptName: "reply",
      tags: { region: "eu" },
    });
  });

  it("sends only listed metadata keys, and the session id trAIce reads", () => {
    const policy = serverPolicy({ metadata: { mode: "allowlist", keys: ["plan", "region", "promptName"] } });
    const sent = applyCollectionPolicy(cloudEvent(), policy);
    expect(sent.metadata).toEqual({ sessionId: "s-1", plan: "gold", promptName: "reply", tags: { region: "eu" } });
    // Identifiers that are sent keep their own fields.
    expect(sent.userId).toBe("user-1");
    expect(sent.tenantId).toBe("acme");
  });

  it("leaves out error messages and fingerprints where they are off for the feature", () => {
    const policy = serverPolicy({
      errorMessages: { enabled: true, exceptFeatures: ["support-reply"] },
      promptFingerprints: { enabled: false, exceptFeatures: [] },
    });
    const sent = applyCollectionPolicy(cloudEvent(), policy);
    expect(sent.metadata).not.toHaveProperty("errorMessage");
    expect(sent.promptHash).toBeUndefined();
    expect(applyCollectionPolicy(cloudEvent({ feature: "other" }), policy).metadata).toHaveProperty("errorMessage");
  });

  it("sends content only for the features trAIce samples", () => {
    const policy = serverPolicy({ content: { enabled: true, features: ["summaries"], ratePct: 50 } });
    const sent = applyCollectionPolicy(cloudEvent({ request: { messages: [] } as never }), policy);
    expect(sent.prompt).toBeUndefined();
    expect(sent.output).toBeUndefined();
    expect(sent.request).toBeUndefined();
    expect(applyCollectionPolicy(cloudEvent({ feature: "summaries" }), policy).prompt).toBe("hello");
    expect(contentAllowed(serverPolicy({ content: { enabled: false, features: [], ratePct: 100 } }), "x")).toBe(false);
  });

  it("knows when outcome signals are off for every feature", () => {
    expect(outcomeSignalsOffEverywhere(serverPolicy({ outcomeSignals: { enabled: false, exceptFeatures: [] } }))).toBe(
      true,
    );
    expect(
      outcomeSignalsOffEverywhere(serverPolicy({ outcomeSignals: { enabled: false, exceptFeatures: ["a"] } })),
    ).toBe(false);
  });
});

describe("outcome signals", () => {
  it("names a call by its callId, a run or a session", () => {
    expect(toOutcomePayload({ callId: " msg-42 ", signal: "accepted", signalId: "sig-1" })).toEqual({
      signal: "accepted",
      signalId: "sig-1",
      source: "traice-sdk",
      externalId: "msg-42",
    });
    expect(toOutcomePayload({ runId: "run-1", signal: "escalated", signalId: "s" })).toEqual({
      signal: "escalated",
      signalId: "s",
      runId: "run-1",
    });
    expect(toOutcomePayload({ sessionId: "sess-1", signal: "thumbs_down", signalId: "s" })).toMatchObject({
      sessionId: "sess-1",
    });
  });

  it("gives each signal an id, so a resend is stored once", () => {
    const first = toOutcomePayload({ callId: "c", signal: "resolved" });
    const second = toOutcomePayload({ callId: "c", signal: "resolved" });
    expect(first.signalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.signalId).not.toBe(second.signalId);
  });

  it("keeps a score and a time", () => {
    expect(
      toOutcomePayload({ callId: "c", signal: "edited", score: 0.5, at: new Date("2026-12-03T10:00:00Z") }),
    ).toMatchObject({ score: 0.5, at: "2026-12-03T10:00:00.000Z" });
  });

  it("refuses an invalid signal", () => {
    expect(() => toOutcomePayload({ callId: "c", signal: "great" as never })).toThrow(TypeError);
    expect(() => toOutcomePayload({ signal: "accepted" } as never)).toThrow(/exactly one/);
    expect(() => toOutcomePayload({ callId: "c", runId: "r", signal: "accepted" } as never)).toThrow(/exactly one/);
    expect(() => toOutcomePayload({ callId: "c", signal: "accepted", score: 2 })).toThrow(/score/);
    expect(() => toOutcomePayload({ callId: "c\nd", signal: "accepted" })).toThrow(/callId/);
    expect(() => toOutcomePayload({ callId: "c", signal: "accepted", at: "not a time" })).toThrow(/at must/);
  });

  it("uses a valid callId as the call's externalId", () => {
    expect(normalizeCallId("  m-1 ")).toBe("m-1");
    expect(normalizeCallId("")).toBeNull();
    expect(normalizeCallId("x".repeat(257))).toBeNull();
    expect(toCloudEvent(makeEvent({ callId: "msg-42" })).externalId).toBe("msg-42");
    expect(toCloudEvent(makeEvent({ callId: "bad\nid" })).externalId).toBe("evt-1");
    expect(toCloudEvent(makeEvent()).externalId).toBe("evt-1");
  });
});

describe("CloudAdapter with outcomes and the collection policy", () => {
  let server: http.Server;
  let port: number;
  let requests: Array<{ url: string; body: any }>;
  let policyBody: Record<string, unknown>;
  let outcomeStatus: number;

  beforeEach((done) => {
    requests = [];
    policyBody = { ttlSeconds: 60, budgets: [] };
    outcomeStatus = 200;
    server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/policy") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(policyBody));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        requests.push({ url: req.url ?? "", body: parsed });
        if (req.url === "/v1/outcomes") {
          res.writeHead(outcomeStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ accepted: parsed.signals.length, rejected: 0, errors: [] }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: parsed.events.length, deduplicated: 0, quotaDropped: 0 }));
      });
    });
    server.listen(0, () => {
      port = (server.address() as any).port;
      done();
    });
  });

  afterEach((done) => {
    resetConfig();
    server.close(done);
  });

  function adapter(overrides: Record<string, unknown> = {}) {
    return new CloudAdapter({
      apiKey: "lm_test",
      endpoint: `http://localhost:${port}/v1/events`,
      flushIntervalMs: 60_000,
      maxDeliveryAttempts: 1,
      ...overrides,
    });
  }

  it("sends the call under its callId and the outcome for it", async () => {
    const cloud = adapter();
    await cloud.write(makeEvent({ callId: "msg-42" }));
    expect(cloud.reportOutcome({ callId: "msg-42", signal: "accepted", signalId: "sig-1" })).toBe(true);
    expect(cloud.getDeliveryStats().outcomesQueued).toBe(1);
    await cloud.flush();

    const events = requests.find((request) => request.url === "/v1/events");
    expect(events?.body.events[0].externalId).toBe("msg-42");
    const outcomes = requests.find((request) => request.url === "/v1/outcomes");
    expect(outcomes?.body).toEqual({
      signals: [{ signal: "accepted", signalId: "sig-1", source: "traice-sdk", externalId: "msg-42" }],
    });
    expect(cloud.getDeliveryStats()).toMatchObject({ outcomesQueued: 0, outcomesAccepted: 1 });
  });

  it("sends what it always sent until the policy is read, then follows it", async () => {
    policyBody = {
      ttlSeconds: 60,
      budgets: [],
      collection: serverPolicy({
        identifiers: { userId: "drop", tenantId: "send", sessionId: "send" },
        content: { enabled: true, features: ["summaries"], ratePct: 100 },
      }),
    };
    const cloud = adapter({ captureContent: true });
    await cloud.write(makeEvent({ id: "before", userId: "user-1", prompt: "hello", output: "hi" }));
    await cloud.flush();
    const before = requests[0].body.events[0];
    expect(before.userId).toBe("user-1");
    expect(before.prompt).toBe("hello");

    const live = adapter({ captureContent: true });
    expect(await live.warmPolicy()).toBe(true);
    expect(live.getCollectionPolicy()?.identifiers.userId).toBe("drop");
    await live.write(makeEvent({ id: "after", userId: "user-1", prompt: "hello", output: "hi" }));
    await live.flush();
    const after = requests[1].body.events[0];
    expect(after.externalId).toBe("after");
    expect(after.userId).toBeUndefined();
    expect(after.prompt).toBeUndefined();
    expect(after.output).toBeUndefined();
  });

  it("keeps the last policy when a later one is unreadable", async () => {
    policyBody = { ttlSeconds: 1, budgets: [], collection: serverPolicy({ metadata: { mode: "drop", keys: [] } }) };
    const cloud = adapter();
    await cloud.warmPolicy();
    policyBody = { ttlSeconds: 1, budgets: [], collection: { version: 1 } };
    (cloud as unknown as { policyFetchedAt: number }).policyFetchedAt = 0;
    await cloud.warmPolicy();
    expect(cloud.getCollectionPolicy()?.metadata.mode).toBe("drop");
    await cloud.flush();
  });

  it("does not queue outcomes the workspace turned off", async () => {
    policyBody = {
      ttlSeconds: 60,
      budgets: [],
      collection: serverPolicy({ outcomeSignals: { enabled: false, exceptFeatures: [] } }),
    };
    const cloud = adapter();
    await cloud.warmPolicy();
    expect(cloud.reportOutcome({ callId: "c", signal: "resolved" })).toBe(false);
    await cloud.flush();
    expect(requests.filter((request) => request.url === "/v1/outcomes")).toHaveLength(0);
    expect(cloud.getDeliveryStats().outcomesDropped).toBe(1);
  });

  it("keeps outcomes for a retry when trAIce is unavailable, and drops them when it refuses the key", async () => {
    const errors: Error[] = [];
    const cloud = adapter({ onDeliveryError: (error: Error) => errors.push(error) });
    outcomeStatus = 503;
    cloud.reportOutcome({ runId: "run-1", signal: "escalated" });
    await expect(cloud.flush()).rejects.toThrow(/503/);
    expect(cloud.getDeliveryStats().outcomesQueued).toBe(1);

    outcomeStatus = 403;
    await cloud.flush();
    expect(cloud.getDeliveryStats()).toMatchObject({ outcomesQueued: 0, outcomesRejected: 1 });
    expect(errors.some((error) => /403/.test(error.message))).toBe(true);
  });

  it("reportOutcome reaches the configured cloud adapter", async () => {
    expect(reportOutcome({ callId: "c", signal: "accepted" })).toBe(false);
    configure({ adapters: ["cloud"], cloudApiKey: "lm_test", cloudEndpoint: `http://localhost:${port}/v1/events` });
    expect(reportOutcome({ callId: "c", signal: "thumbs_up", signalId: "sig-9" })).toBe(true);
    const { flush } = await import("../src/index");
    await flush();
    const outcomes = requests.find((request) => request.url === "/v1/outcomes");
    expect(outcomes?.body.signals[0]).toMatchObject({ signal: "thumbs_up", externalId: "c", signalId: "sig-9" });
  });
});
