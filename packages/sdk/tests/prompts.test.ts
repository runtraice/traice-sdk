import { configure, getPrompt, resetConfig } from "../src";
import {
  MissingPromptVariablesError,
  PromptClient,
  PromptRequestError,
  promptVariables,
  renderPrompt,
} from "../src/prompts";

const VERSION_2 = {
  name: "support-reply",
  version: 2,
  label: "production",
  template: "Answer {{ customer }}: {{question}}",
  variables: ["customer", "question"],
  model: "gpt-5.5",
  parameters: { temperature: 0.2 },
};
const values = { customer: "Ada", question: "Where is my invoice?" };

function reply(body: unknown, status = 200, etag = '"v2"') {
  return new Response(status === 304 ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ETag: etag },
  });
}

describe("prompt templates", () => {
  it("lists variables once and refuses to leave one unfilled", () => {
    expect(promptVariables("{{a}} {{ b }} {{a}} {{not-valid}}")).toEqual(["a", "b"]);
    expect(renderPrompt("Hi {{name}}, {{count}} left", { name: "Ada", count: 3 })).toBe("Hi Ada, 3 left");
    expect(() => renderPrompt("Hi {{name}} from {{team}}", { name: "Ada" })).toThrow(MissingPromptVariablesError);
  });
});

describe("PromptClient", () => {
  let now = 1_000_000;
  beforeEach(() => {
    now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  it("reads the production label with the key and returns filled text with meter tags", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(reply(VERSION_2));
    const client = new PromptClient({ apiKey: "lm_live_secret", serverUrl: "https://www.runtraice.com/" });

    const prompt = await client.getPrompt("support-reply", { variables: values });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://www.runtraice.com/api/v1/prompts/support-reply?label=production",
      expect.objectContaining({ headers: { Authorization: "Bearer lm_live_secret" } }),
    );
    expect(prompt).toMatchObject({
      version: 2,
      source: "traice",
      text: "Answer Ada: Where is my invoice?",
      meter: { promptName: "support-reply", promptVersion: "2" },
    });
  });

  it("serves a fresh copy from the cache and shares one request between concurrent callers", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(reply(VERSION_2));
    const client = new PromptClient({ apiKey: "k" });

    const [a, b] = await Promise.all([
      client.getPrompt("support-reply", { variables: values }),
      client.getPrompt("support-reply", { variables: values }),
    ]);
    now += 30_000;
    const c = await client.getPrompt("support-reply", { variables: values });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect([a.source, b.source, c.source]).toEqual(["traice", "traice", "cache"]);
  });

  it("serves a stale copy while it revalidates with If-None-Match", async () => {
    const fetchMock = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(reply(VERSION_2))
      .mockResolvedValueOnce(reply(null, 304));
    const client = new PromptClient({ apiKey: "k" });
    await client.getPrompt("support-reply", { variables: values });
    now += 61_000;

    const stale = await client.getPrompt("support-reply", { variables: values });
    await new Promise((resolve) => setImmediate(resolve));

    expect(stale.source).toBe("stale");
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: { Authorization: "Bearer k", "If-None-Match": '"v2"' } }),
    );
    expect((await client.getPrompt("support-reply", { variables: values })).source).toBe("cache");
  });

  it("keeps the last good copy when trAIce cannot be reached, and waits before retrying", async () => {
    const onError = jest.fn();
    const fetchMock = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(reply(VERSION_2))
      .mockRejectedValue(new TypeError("fetch failed"));
    const client = new PromptClient({ apiKey: "k", onError });
    await client.getPrompt("support-reply", { variables: values });
    now += 61_000;

    expect((await client.getPrompt("support-reply", { variables: values })).text).toBe(
      "Answer Ada: Where is my invoice?",
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(onError).toHaveBeenCalledTimes(1);
    await client.getPrompt("support-reply", { variables: values });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses the caller's fallback only when nothing is cached and trAIce cannot answer", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(reply({ error: "service_unavailable" }, 503));
    const client = new PromptClient({ apiKey: "k" });

    const prompt = await client.getPrompt("support-reply", {
      variables: values,
      fallback: "Reply to {{customer}}: {{question}}",
    });

    expect(prompt).toMatchObject({
      source: "fallback",
      text: "Reply to Ada: Where is my invoice?",
      meter: { promptName: "support-reply", promptVersion: "fallback" },
    });
    await expect(client.getPrompt("support-reply", { variables: values })).rejects.toBeInstanceOf(PromptRequestError);
  });

  it("treats a missing prompt as missing, even with a fallback", async () => {
    jest
      .spyOn(global, "fetch")
      .mockResolvedValue(reply({ error: "prompt_not_found", message: "No prompt named nope." }, 404));
    const client = new PromptClient({ apiKey: "k" });
    await expect(client.getPrompt("nope", { fallback: "x" })).rejects.toMatchObject({
      status: 404,
      code: "prompt_not_found",
    });
  });

  it("reads an exact version, cached apart from the label", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(reply({ ...VERSION_2, version: 1, label: null }));
    const client = new PromptClient({ apiKey: "k" });
    const prompt = await client.getPrompt("support-reply", { version: 1, variables: values });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://www.runtraice.com/api/v1/prompts/support-reply?version=1",
      expect.anything(),
    );
    expect(prompt.label).toBeNull();
  });
});

describe("getPrompt", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    resetConfig();
  });

  it("uses the configured key and the cloud endpoint's server", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(reply(VERSION_2));
    configure({ cloudApiKey: "lm_live_cfg", cloudEndpoint: "https://eu.runtraice.com/api/v1/events" });

    const prompt = await getPrompt("support-reply", { variables: values });

    expect(prompt.version).toBe(2);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://eu.runtraice.com/api/v1/prompts/support-reply?label=production",
      expect.objectContaining({ headers: { Authorization: "Bearer lm_live_cfg" } }),
    );
  });

  it("needs a configured key", async () => {
    await expect(getPrompt("support-reply")).rejects.toThrow("Set cloudApiKey");
  });
});
