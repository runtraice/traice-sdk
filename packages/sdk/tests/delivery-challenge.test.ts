import { CloudAdapter } from "../src/adapters/cloud";
import type { CostEvent } from "../src/types";

function makeEvent(overrides: Partial<CostEvent> = {}): CostEvent {
  return {
    id: "evt-1",
    timestamp: "2026-12-30T10:00:00Z",
    provider: "openai",
    model: "gpt-5-mini",
    inputTokens: 400,
    outputTokens: 200,
    totalTokens: 600,
    inputCostUSD: 0.0001,
    outputCostUSD: 0.0004,
    totalCostUSD: 0.0005,
    latencyMs: 300,
    feature: "support",
    ...overrides,
  };
}

/** What Vercel's bot protection sends instead of passing the request on to trAIce. */
function vercelChallenge(): Response {
  return new Response("<!DOCTYPE html><html><title>Vercel Security Checkpoint</title></html>", {
    status: 403,
    headers: { "content-type": "text/html; charset=utf-8", "x-vercel-mitigated": "challenge" },
  });
}

/** trAIce's own refusal: a JSON 403 without the platform header. */
function traiceRefusal(): Response {
  return Response.json({ error: "insufficient_scope" }, { status: 403 });
}

type Answer = () => Response;

function mockFetch(routes: { events?: Answer[]; outcomes?: Answer[] }) {
  const calls = { events: 0, outcomes: 0 };
  const fetchMock = jest.fn(async (input: string | URL | Request) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    const route = path.endsWith("/events") ? "events" : path.endsWith("/outcomes") ? "outcomes" : null;
    if (!route) return Response.json({}, { status: 404 });
    const answers = routes[route] ?? [];
    const answer = answers[Math.min(calls[route], answers.length - 1)];
    calls[route]++;
    return answer ? answer() : Response.json({ accepted: 1 });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return calls;
}

function adapter(errors: Error[] = []) {
  return new CloudAdapter({
    apiKey: "workspace-key",
    endpoint: "https://www.runtraice.com/api/v1/events",
    flushIntervalMs: 60_000,
    maxDeliveryAttempts: 2,
    maxRetryDelayMs: 1,
    onDeliveryError: (error) => errors.push(error),
  });
}

describe("CloudAdapter and Vercel's bot protection", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("retries a batch that Vercel challenged and delivers it", async () => {
    const calls = mockFetch({ events: [vercelChallenge, () => Response.json({ accepted: 1 })] });
    const cloud = adapter();

    await cloud.write(makeEvent());
    await cloud.flush();

    expect(calls.events).toBe(2);
    expect(cloud.getDeliveryStats()).toMatchObject({
      queued: 0,
      accepted: 1,
      rejected: 0,
      challenged: 1,
      retries: 1,
      failedBatches: 0,
    });
  });

  it("keeps the batch queued when every attempt is challenged, then sends it on the next flush", async () => {
    const errors: Error[] = [];
    const calls = mockFetch({ events: [vercelChallenge, vercelChallenge, () => Response.json({ accepted: 1 })] });
    const cloud = adapter(errors);

    await cloud.write(makeEvent());
    await expect(cloud.flush()).rejects.toThrow("x-vercel-mitigated: challenge");

    expect(cloud.getDeliveryStats()).toMatchObject({ queued: 1, rejected: 0, challenged: 2, failedBatches: 1 });
    expect(errors).toEqual([]);

    await cloud.flush();

    expect(calls.events).toBe(3);
    expect(cloud.getDeliveryStats()).toMatchObject({ queued: 0, accepted: 1, rejected: 0 });
  });

  it("still drops a batch that trAIce itself refused", async () => {
    const errors: Error[] = [];
    const calls = mockFetch({ events: [traiceRefusal] });
    const cloud = adapter(errors);

    await cloud.write(makeEvent());
    await expect(cloud.flush()).rejects.toThrow("403");

    expect(calls.events).toBe(1);
    expect(cloud.getDeliveryStats()).toMatchObject({ queued: 0, rejected: 1, challenged: 0 });
    expect(errors[0]?.message).toContain("insufficient_scope");
  });

  it("retries outcome signals that Vercel challenged", async () => {
    const calls = mockFetch({ outcomes: [vercelChallenge, () => Response.json({ accepted: 1, rejected: 0 })] });
    const cloud = adapter();

    expect(cloud.reportOutcome({ callId: "msg-1", signal: "resolved", signalId: "sig-1" })).toBe(true);
    await cloud.flush();

    expect(calls.outcomes).toBe(2);
    expect(cloud.getDeliveryStats()).toMatchObject({
      outcomesQueued: 0,
      outcomesAccepted: 1,
      outcomesRejected: 0,
      challenged: 1,
    });
  });
});
