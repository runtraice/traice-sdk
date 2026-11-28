/**
 * Safety checks (enforcement protocol 6, ADR 0033). A `SAFETY_CHECK` rule
 * looks for personal data, secrets or prompt-injection phrasing in the text a
 * request sends, or asks a moderation endpoint about it, and then redacts the
 * matches, blocks the call or only flags it.
 *
 * `decide()` skips these rules: every matching safety rule runs, before every
 * other rule, so the cache key, the embedding and the provider call all see
 * the redacted text. What a client reports to TrAIce is the rule, the response
 * and `findings` (types and counts); never the text or where it was found.
 */
import { matchCondition, type EnforcementRequest, type EnforcementRule } from "./enforcement";
import {
  findInjection,
  findPii,
  findSecrets,
  INJECTION_TYPES,
  PII_TYPES,
  SECRET_TYPES,
  type DetectorMatch,
  type PiiType,
} from "./safety-detectors";
import {
  replaceSegments,
  SAFETY_ROLES,
  textSegments,
  type SafetyBodyShape,
  type SafetyRole,
  type TextSegment,
} from "./safety-bodies";

export const SAFETY_PROTOCOL_VERSION = 6;
export const SAFETY_FIXTURE_VERSION = "safety-v1";

export const SAFETY_CHECKS = ["pii", "secrets", "prompt_injection", "moderation"] as const;
export type SafetyCheck = (typeof SAFETY_CHECKS)[number];

export const SAFETY_RESPONSES = ["redact", "block", "flag"] as const;
export type SafetyResponse = (typeof SAFETY_RESPONSES)[number];

/** The categories OpenAI's moderation endpoint reports (omni-moderation). */
export const MODERATION_CATEGORIES = [
  "harassment",
  "harassment/threatening",
  "hate",
  "hate/threatening",
  "illicit",
  "illicit/violent",
  "self-harm",
  "self-harm/intent",
  "self-harm/instructions",
  "sexual",
  "sexual/minors",
  "violence",
  "violence/graphic",
] as const;
export type ModerationCategory = (typeof MODERATION_CATEGORIES)[number];

export const MODERATION_UNAVAILABLE = "moderation_unavailable";

/** Every finding type a client may report; the decisions route accepts no other. */
export const SAFETY_FINDING_TYPES = [
  ...PII_TYPES,
  ...SECRET_TYPES,
  ...INJECTION_TYPES,
  ...MODERATION_CATEGORIES,
  MODERATION_UNAVAILABLE,
] as const;
export type SafetyFindingType = (typeof SAFETY_FINDING_TYPES)[number];

export const DEFAULT_SAFETY_ROLES: readonly SafetyRole[] = ["user", "tool"];
export const MODERATION_DEFAULT_TIMEOUT_MS = 2_000;
export const MODERATION_MIN_TIMEOUT_MS = 100;
export const MODERATION_MAX_TIMEOUT_MS = 10_000;

export type SafetyParams = {
  check: SafetyCheck;
  response: SafetyResponse;
  /** Which message roles are read. */
  roles: SafetyRole[];
  /** For `pii`: the types looked for. */
  piiTypes: PiiType[];
  /** For `moderation`: the categories that count, what a failed call does, and its time limit. */
  moderation: { categories: ModerationCategory[]; onError: "allow" | "block"; timeoutMs: number } | null;
};

export type SafetyMatch = SafetyParams & { ruleId: string; ruleName: string; mode: "active" | "shadow" };

export type SafetyFinding = { type: SafetyFindingType; count: number };

/** What a rule did: `allowed` only after a moderation call failed under `onError: "allow"`. */
export type SafetyOutcome = "redacted" | "blocked" | "flagged" | "allowed";

export type SafetyResult = {
  ruleId: string;
  ruleName: string;
  mode: "active" | "shadow";
  check: SafetyCheck;
  response: SafetyResponse;
  /** In shadow mode, what the rule would have done; nothing was changed. */
  outcome: SafetyOutcome;
  findings: SafetyFinding[];
};

const REDACTION_MARKERS: Record<string, string> = {
  email: "[EMAIL]",
  phone: "[PHONE]",
  card: "[CARD]",
  iban: "[IBAN]",
  national_id: "[NATIONAL_ID]",
};
const SECRET_MARKER = "[SECRET]";

function subsetOf<T extends string>(value: unknown, allowed: readonly T[], fallback: readonly T[]): T[] | null {
  if (value === undefined || value === null) return [...fallback];
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: T[] = [];
  for (const item of value) {
    if (!allowed.includes(item as T)) return null;
    if (!out.includes(item as T)) out.push(item as T);
  }
  return out;
}

/** Validated parameters of a `SAFETY_CHECK` rule, or null when they are not usable (the rule is then ignored). */
export function safetyParams(actionParams: Record<string, unknown> | null | undefined): SafetyParams | null {
  const params = actionParams ?? {};
  const check = params.check;
  const response = params.response;
  if (!SAFETY_CHECKS.includes(check as SafetyCheck)) return null;
  if (!SAFETY_RESPONSES.includes(response as SafetyResponse)) return null;
  if (response === "redact" && check !== "pii" && check !== "secrets") return null;
  const roles = subsetOf(params.roles, SAFETY_ROLES, DEFAULT_SAFETY_ROLES);
  if (!roles) return null;
  const piiTypes = check === "pii" ? subsetOf(params.piiTypes, PII_TYPES, PII_TYPES) : [];
  if (!piiTypes) return null;
  let moderation: SafetyParams["moderation"] = null;
  if (check === "moderation") {
    const raw = (params.moderation ?? {}) as Record<string, unknown>;
    const categories = subsetOf(raw.categories, MODERATION_CATEGORIES, MODERATION_CATEGORIES);
    if (!categories) return null;
    const onError = raw.onError ?? "allow";
    if (onError !== "allow" && onError !== "block") return null;
    const timeoutMs = raw.timeoutMs ?? MODERATION_DEFAULT_TIMEOUT_MS;
    if (
      typeof timeoutMs !== "number" ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < MODERATION_MIN_TIMEOUT_MS ||
      timeoutMs > MODERATION_MAX_TIMEOUT_MS
    ) {
      return null;
    }
    moderation = { categories, onError, timeoutMs };
  }
  return { check: check as SafetyCheck, response: response as SafetyResponse, roles, piiTypes, moderation };
}

/**
 * Every safety rule that applies to a request, by ascending priority. Only
 * `always`, `model` and `feature` conditions apply; a rule with unusable
 * parameters is ignored.
 */
export function matchSafetyRules(req: EnforcementRequest, rules: EnforcementRule[]): SafetyMatch[] {
  return rules
    .filter((rule) => rule.action === "SAFETY_CHECK" && (rule.state === "ACTIVE" || rule.state === "SHADOW"))
    .sort((a, b) => a.priority - b.priority)
    .flatMap((rule): SafetyMatch[] => {
      const type = rule.condition?.type;
      if (type !== "always" && type !== "model" && type !== "feature") return [];
      if (!matchCondition(rule.condition, req, {})) return [];
      const params = safetyParams(rule.actionParams);
      if (!params) return [];
      return [{ ruleId: rule.id, ruleName: rule.name, mode: rule.state === "ACTIVE" ? "active" : "shadow", ...params }];
    });
}

function detect(text: string, params: SafetyParams): DetectorMatch[] {
  if (params.check === "pii") return findPii(text, params.piiTypes);
  if (params.check === "secrets") return findSecrets(text);
  if (params.check === "prompt_injection") return findInjection(text);
  return [];
}

function marker(match: DetectorMatch, check: SafetyCheck): string {
  return check === "secrets" ? SECRET_MARKER : (REDACTION_MARKERS[match.type] ?? SECRET_MARKER);
}

/** `text` with each match replaced by its marker. Matches must not overlap (the detectors guarantee it). */
export function redactText(text: string, matches: readonly DetectorMatch[], check: SafetyCheck): string {
  let out = "";
  let cursor = 0;
  for (const match of [...matches].sort((a, b) => a.start - b.start)) {
    if (match.start < cursor) continue;
    out += text.slice(cursor, match.start) + marker(match, check);
    cursor = match.end;
  }
  return out + text.slice(cursor);
}

/** Findings by type in a stable order (the order of SAFETY_FINDING_TYPES). */
export function countFindings(types: readonly string[]): SafetyFinding[] {
  const counts = new Map<string, number>();
  for (const type of types) counts.set(type, (counts.get(type) ?? 0) + 1);
  return SAFETY_FINDING_TYPES.filter((type) => counts.has(type)).map((type) => ({ type, count: counts.get(type)! }));
}

function outcomeFor(response: SafetyResponse): SafetyOutcome {
  return response === "redact" ? "redacted" : response === "block" ? "blocked" : "flagged";
}

/** The text a rule reads: the body's segments in the rule's roles. */
export function segmentsFor(body: unknown, shape: SafetyBodyShape, roles: readonly SafetyRole[]): TextSegment[] {
  return textSegments(body, shape).filter((segment) => roles.includes(segment.role));
}

export type LocalSafetyRun<T> = {
  /** The body to send on: redacted by every active redact rule that found something. */
  body: T;
  /** One entry per rule that found something; rules that found nothing are left out and report nothing. */
  results: SafetyResult[];
  /** The first active rule that blocks the call, if any; later rules did not run. */
  blockedBy: SafetyResult | null;
};

/**
 * Runs the local checks (personal data, secrets, prompt injection) in
 * priority order. Each rule reads the body as the rules before it left it.
 * Moderation rules are skipped here: the caller runs them after, with
 * `moderationInput` and `moderationResult`.
 */
export function runLocalSafetyChecks<T>(
  body: T,
  shape: SafetyBodyShape,
  matches: readonly SafetyMatch[],
): LocalSafetyRun<T> {
  let current = body;
  const results: SafetyResult[] = [];
  for (const match of matches) {
    if (match.check === "moderation") continue;
    const segments = segmentsFor(current, shape, match.roles);
    const replacements: Array<{ path: TextSegment["path"]; text: string }> = [];
    const types: string[] = [];
    for (const segment of segments) {
      const found = detect(segment.text, match);
      if (found.length === 0) continue;
      types.push(...found.map((m) => m.type));
      if (match.response === "redact")
        replacements.push({ path: segment.path, text: redactText(segment.text, found, match.check) });
    }
    if (types.length === 0) continue;
    const result: SafetyResult = {
      ruleId: match.ruleId,
      ruleName: match.ruleName,
      mode: match.mode,
      check: match.check,
      response: match.response,
      outcome: outcomeFor(match.response),
      findings: countFindings(types),
    };
    results.push(result);
    if (match.mode !== "active") continue;
    if (match.response === "redact") current = replaceSegments(current, replacements);
    if (match.response === "block") return { body: current, results, blockedBy: result };
  }
  return { body: current, results, blockedBy: null };
}

/** The texts a moderation rule sends to the moderation endpoint, in body order. */
export function moderationInput(body: unknown, shape: SafetyBodyShape, match: SafetyMatch): string[] {
  return segmentsFor(body, shape, match.roles)
    .map((segment) => segment.text)
    .filter((text) => text.trim().length > 0);
}

type ModerationResponse = { results?: Array<{ flagged?: unknown; categories?: Record<string, unknown> }> };

/**
 * What a moderation rule did, from the moderation endpoint's answer, or from
 * `null` when the call failed or timed out. Returns null when nothing in the
 * rule's categories was flagged (the rule then reports nothing).
 */
export function moderationResult(match: SafetyMatch, response: ModerationResponse | null): SafetyResult | null {
  const base = {
    ruleId: match.ruleId,
    ruleName: match.ruleName,
    mode: match.mode,
    check: match.check,
    response: match.response,
  };
  if (response === null || !Array.isArray(response.results)) {
    const onError = match.moderation?.onError ?? "allow";
    return {
      ...base,
      outcome: onError === "block" ? "blocked" : "allowed",
      findings: [{ type: MODERATION_UNAVAILABLE, count: 1 }],
    };
  }
  const wanted = match.moderation?.categories ?? MODERATION_CATEGORIES;
  const types: string[] = [];
  for (const item of response.results) {
    if (!item || item.categories === undefined) continue;
    for (const category of wanted) if (item.categories[category] === true) types.push(category);
  }
  if (types.length === 0) return null;
  return { ...base, outcome: outcomeFor(match.response), findings: countFindings(types) };
}
