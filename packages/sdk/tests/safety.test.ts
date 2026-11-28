import fixtures from "./fixtures/safety-v1.json";
import { decide, type EnforcementRule } from "../src/enforcement";
import {
  MAX_INSPECTED_CHARS,
  findInjection,
  findPii,
  findSecrets,
  ibanValid,
  luhnValid,
  type PiiType,
} from "../src/safety-detectors";
import { replaceSegments, textSegments, type SafetyBodyShape } from "../src/safety-bodies";
import {
  countFindings,
  matchSafetyRules,
  moderationInput,
  moderationResult,
  redactText,
  runLocalSafetyChecks,
  SAFETY_FINDING_TYPES,
  SAFETY_PROTOCOL_VERSION,
  safetyParams,
  type SafetyMatch,
} from "../src/safety";

const secrets = fixtures.secrets as Record<string, string[]>;

/** Fills `{{NAME}}` with the joined secret parts, in a string or anywhere in a JSON value. */
function fill<T>(value: T): T {
  const replace = (text: string) =>
    text.replace(/\{\{([A-Z_]+)\}\}/g, (_match, name: string) => {
      const parts = secrets[name];
      if (!parts) throw new Error(`unknown secret ${name}`);
      return parts.join("");
    });
  if (typeof value === "string") return replace(value) as T;
  return JSON.parse(
    JSON.stringify(value, (_key, inner: unknown) => (typeof inner === "string" ? replace(inner) : inner)),
  ) as T;
}

describe("safety protocol v6 conformance", () => {
  it("keeps the safety fixture on protocol version 6", () => {
    expect(fixtures.protocolVersion).toBe(SAFETY_PROTOCOL_VERSION);
    expect(fixtures.version).toBe("safety-v1");
  });

  it.each(fixtures.matchCases)("matches: $name", (fixture) => {
    const rules = fixture.rules as EnforcementRule[];
    expect(matchSafetyRules(fixture.request, rules)).toEqual(fixture.expectedMatches);
    expect(decide(fixture.request, rules)).toEqual(fixture.expectedDecision);
  });

  it.each(fixtures.detectCases)("detects: $name", (fixture) => {
    const text = fill(fixture.text);
    const matches =
      fixture.check === "pii"
        ? findPii(text, (fixture.piiTypes ?? undefined) as PiiType[] | undefined)
        : fixture.check === "secrets"
          ? findSecrets(text)
          : findInjection(text);
    expect(countFindings(matches.map((match) => match.type))).toEqual(fixture.expectedFindings);
    if ("expectedRedacted" in fixture) {
      const redacted = redactText(text, matches, fixture.check as "pii" | "secrets");
      expect(redacted).toBe(fill(fixture.expectedRedacted as string));
    }
  });

  it.each(fixtures.bodyCases)("runs on a body: $name", (fixture) => {
    const body = fill(fixture.body);
    const before = JSON.stringify(body);
    const run = runLocalSafetyChecks(
      body,
      fixture.shape as SafetyBodyShape,
      matchSafetyRules(fixture.request, fixture.rules as EnforcementRule[]),
    );
    expect(run.body).toEqual(fill(fixture.expected.body));
    expect(run.results).toEqual(fixture.expected.results);
    expect(run.blockedBy).toEqual(fixture.expected.blockedBy);
    // The caller's body is never changed; redaction returns a copy.
    expect(JSON.stringify(body)).toBe(before);
  });

  it.each(fixtures.moderationCases)("moderation: $name", (fixture) => {
    expect(moderationResult(fixture.match as SafetyMatch, fixture.response)).toEqual(fixture.expected);
  });

  it("reports only finding types the decisions route accepts", () => {
    const reported = [
      ...fixtures.detectCases.flatMap((fixture) => fixture.expectedFindings.map((finding) => finding.type)),
      ...fixtures.bodyCases.flatMap((fixture) =>
        fixture.expected.results.flatMap((result) => result.findings.map((finding) => finding.type)),
      ),
      ...fixtures.moderationCases.flatMap((fixture) => fixture.expected?.findings.map((finding) => finding.type) ?? []),
    ];
    for (const type of reported) expect(SAFETY_FINDING_TYPES).toContain(type);
  });
});

describe("safety detectors", () => {
  it("checks card numbers with the Luhn checksum", () => {
    expect(luhnValid("4111111111111111")).toBe(true);
    expect(luhnValid("4111111111111112")).toBe(false);
    expect(luhnValid("4111-1111")).toBe(false);
  });

  it("checks IBANs with the mod-97 check", () => {
    expect(ibanValid("DE89370400440532013000")).toBe(true);
    expect(ibanValid("GB82WEST12345698765432")).toBe(true);
    expect(ibanValid("DE89370400440532013001")).toBe(false);
    expect(ibanValid("de89370400440532013000")).toBe(false);
  });

  it("finds nothing more in text it has redacted", () => {
    const text = fill(
      "dana@acme.io +44 20 7946 0958 4111 1111 1111 1111 DE89 3704 0044 0532 0130 00 123-45-6789 {{OPENAI}} {{JWT}}",
    );
    const pii = redactText(text, findPii(text), "pii");
    const both = redactText(pii, findSecrets(pii), "secrets");
    expect(findPii(both)).toEqual([]);
    expect(findSecrets(both)).toEqual([]);
    expect(both).toBe("[EMAIL] [PHONE] [CARD] [IBAN] [NATIONAL_ID] [SECRET] [SECRET]");
  });

  it("reads at most MAX_INSPECTED_CHARS of one part, quickly", () => {
    const filler = "lorem ipsum 1234 ".repeat(Math.ceil((MAX_INSPECTED_CHARS * 2) / 17));
    const text = `dana@acme.io ${filler} late@acme.io`;
    const started = Date.now();
    const found = findPii(text);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(found.map((match) => match.type)).toEqual(["email"]);
  });

  it("does not take a hyphenated slug or prose for a key", () => {
    // Joined from parts so no key-shaped string is stored in the file.
    expect(findSecrets(["sk-", "learn-", "pipeline-configuration-for-the-quarter"].join(""))).toEqual([]);
    expect(findSecrets("Bearer token-based-authentication-mechanism")).toEqual([]);
  });
});

describe("safety rule parameters", () => {
  it("fills in the default roles, types and moderation settings", () => {
    expect(safetyParams({ check: "pii", response: "flag" })).toMatchObject({
      roles: ["user", "tool"],
      piiTypes: ["email", "phone", "card", "iban", "national_id"],
      moderation: null,
    });
    expect(safetyParams({ check: "moderation", response: "flag" })?.moderation).toMatchObject({
      onError: "allow",
      timeoutMs: 2_000,
    });
  });

  it("refuses redaction for checks that cannot redact", () => {
    expect(safetyParams({ check: "prompt_injection", response: "redact" })).toBeNull();
    expect(safetyParams({ check: "moderation", response: "redact" })).toBeNull();
    expect(safetyParams({ check: "secrets", response: "redact" })).not.toBeNull();
  });

  it("refuses unknown roles, types, categories and out-of-range time limits", () => {
    expect(safetyParams({ check: "pii", response: "flag", roles: ["robot"] })).toBeNull();
    expect(safetyParams({ check: "pii", response: "flag", piiTypes: ["passport"] })).toBeNull();
    expect(safetyParams({ check: "moderation", response: "block", moderation: { categories: ["spam"] } })).toBeNull();
    expect(safetyParams({ check: "moderation", response: "block", moderation: { timeoutMs: 20_000 } })).toBeNull();
    expect(safetyParams({ check: "moderation", response: "block", moderation: { onError: "retry" } })).toBeNull();
  });
});

describe("safety request bodies", () => {
  it("lists moderation input in body order, without empty text", () => {
    const match = matchSafetyRules({ model: "gpt-4.1-mini" }, [
      {
        id: "mod",
        name: "mod",
        state: "ACTIVE",
        priority: 1,
        condition: { type: "always" },
        action: "SAFETY_CHECK",
        actionParams: { check: "moderation", response: "block" },
        requireEquivalencePct: null,
        modelAllowlist: [],
      },
    ])[0]!;
    const body = {
      messages: [
        { role: "system", content: "be nice" },
        { role: "user", content: "first" },
        { role: "assistant", content: "ok" },
        {
          role: "user",
          content: [
            { type: "text", text: "  " },
            { type: "text", text: "second" },
          ],
        },
      ],
    };
    expect(moderationInput(body, "openai_chat", match)).toEqual(["first", "second"]);
  });

  it("copies only what it replaces", () => {
    const untouched = { role: "assistant", content: "ok" };
    const body = { model: "m", messages: [{ role: "user", content: "dana@acme.io" }, untouched] };
    const [segment] = textSegments(body, "openai_chat");
    const next = replaceSegments(body, [{ path: segment!.path, text: "[EMAIL]" }]);
    expect(next.messages[0]).toEqual({ role: "user", content: "[EMAIL]" });
    expect(next.messages[1]).toBe(untouched);
    expect(body.messages[0]!.content).toBe("dana@acme.io");
  });

  it("ignores bodies and parts it does not understand", () => {
    expect(textSegments(null, "openai_chat")).toEqual([]);
    expect(textSegments({ messages: "nope" }, "openai_chat")).toEqual([]);
    expect(textSegments({ input: [1, 2] }, "openai_embeddings")).toEqual([]);
  });
});
