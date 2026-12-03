import type { CloudCostEvent } from "./adapters/cloud";

/**
 * The workspace's data collection settings as trAIce tells clients
 * (`collection` in `GET /api/v1/policy`). Owners and admins set them in
 * Settings > Data collection. trAIce enforces them on ingest for every
 * client; the SDK applies them before sending, so turned-off data never
 * leaves the process. Until the policy has been read, the SDK sends what it
 * always sent and trAIce removes what the settings turn off.
 */
export type CollectionToggle = { enabled: boolean; exceptFeatures: string[] };

export type CollectionPolicy = {
  version: number;
  /** "drop": not sent at all. "send": sent; trAIce may keep only a pseudonym. */
  identifiers: Record<"userId" | "tenantId" | "sessionId", "send" | "drop">;
  /** "keep": every key; "allowlist": only `keys`; "drop": only the keys trAIce itself reads (in `keys`). */
  metadata: { mode: "keep" | "allowlist" | "drop"; keys: string[] };
  errorMessages: CollectionToggle;
  promptFingerprints: CollectionToggle;
  outcomeSignals: CollectionToggle;
  /** Whether prompt and answer content may be sent, and for which features. trAIce applies the share. */
  content: { enabled: boolean; features: string[] | null; ratePct: number };
};

const IDENTIFIER_KINDS = ["userId", "tenantId", "sessionId"] as const;

/** The same key rules trAIce applies on ingest. */
const ERROR_MESSAGE_KEY = /^error_?message$/i;
const IDENTIFIER_METADATA_KEYS: Record<(typeof IDENTIFIER_KINDS)[number], RegExp> = {
  userId: /^(user_?id|end_?user_?id)$/i,
  tenantId: /^(tenant_?id|customer_?id)$/i,
  sessionId: /^session_?id$/i,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? [...value] : null;
}

function parseToggle(value: unknown): CollectionToggle | null {
  if (!isRecord(value) || typeof value.enabled !== "boolean") return null;
  const exceptFeatures = stringList(value.exceptFeatures ?? []);
  return exceptFeatures ? { enabled: value.enabled, exceptFeatures } : null;
}

/** Parses `collection` from the policy response. Anything malformed reads as null, so the last good policy stays. */
export function parseCollectionPolicy(value: unknown): CollectionPolicy | null {
  if (!isRecord(value) || typeof value.version !== "number") return null;
  const identifiers = value.identifiers;
  if (!isRecord(identifiers)) return null;
  const parsedIdentifiers = {} as CollectionPolicy["identifiers"];
  for (const kind of IDENTIFIER_KINDS) {
    const handling = identifiers[kind];
    if (handling !== "send" && handling !== "drop") return null;
    parsedIdentifiers[kind] = handling;
  }
  const metadata = value.metadata;
  if (!isRecord(metadata) || !["keep", "allowlist", "drop"].includes(metadata.mode as string)) return null;
  const keys = stringList(metadata.keys ?? []);
  const errorMessages = parseToggle(value.errorMessages);
  const promptFingerprints = parseToggle(value.promptFingerprints);
  // Older servers do not send outcomeSignals; signals are then on.
  const outcomeSignals =
    value.outcomeSignals === undefined ? { enabled: true, exceptFeatures: [] } : parseToggle(value.outcomeSignals);
  const content = value.content;
  if (!keys || !errorMessages || !promptFingerprints || !outcomeSignals || !isRecord(content)) return null;
  if (typeof content.enabled !== "boolean") return null;
  const features = content.features === null ? null : stringList(content.features);
  if (content.features !== null && !features) return null;
  const ratePct = typeof content.ratePct === "number" && Number.isFinite(content.ratePct) ? content.ratePct : 100;
  return {
    version: value.version,
    identifiers: parsedIdentifiers,
    metadata: { mode: metadata.mode as CollectionPolicy["metadata"]["mode"], keys },
    errorMessages,
    promptFingerprints,
    outcomeSignals,
    content: { enabled: content.enabled, features, ratePct },
  };
}

/** A toggle with per-feature exceptions: listed features get the opposite of `enabled`. */
export function collectionToggleOn(toggle: CollectionToggle, feature: string | null | undefined): boolean {
  const listed = feature != null && toggle.exceptFeatures.includes(feature);
  return listed ? !toggle.enabled : toggle.enabled;
}

/** Whether prompt and answer content may be sent for a call of this feature. */
export function contentAllowed(policy: CollectionPolicy | null, feature: string | null | undefined): boolean {
  if (!policy) return true;
  if (!policy.content.enabled) return false;
  return policy.content.features === null || (feature != null && policy.content.features.includes(feature));
}

/**
 * Whether outcome signals are turned off for every feature. A signal names a
 * call, run or session, not a feature, so when some features are excepted the
 * SDK sends it and trAIce decides from the call it matches.
 */
export function outcomeSignalsOffEverywhere(policy: CollectionPolicy | null): boolean {
  return Boolean(policy && !policy.outcomeSignals.enabled && policy.outcomeSignals.exceptFeatures.length === 0);
}

function filterMetadata(
  record: Record<string, unknown>,
  policy: CollectionPolicy,
  keepErrorMessages: boolean,
  nested: boolean,
): Record<string, unknown> {
  const allowed = new Set(policy.metadata.keys);
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    if (!nested && key === "tags" && isRecord(child)) {
      const tags = filterMetadata(child, policy, keepErrorMessages, true);
      if (Object.keys(tags).length > 0) out[key] = tags;
      continue;
    }
    if (!keepErrorMessages && ERROR_MESSAGE_KEY.test(key)) continue;
    const identifier = IDENTIFIER_KINDS.find((kind) => IDENTIFIER_METADATA_KEYS[kind].test(key));
    if (identifier && policy.identifiers[identifier] === "drop") continue;
    // trAIce reads the session id from metadata; it decides whether to keep the copy.
    if (identifier === "sessionId") {
      out[key] = child;
      continue;
    }
    if (policy.metadata.mode !== "keep" && !allowed.has(key)) continue;
    out[key] = child;
  }
  return out;
}

/** Removes from one outgoing call what the workspace's settings turn off. */
export function applyCollectionPolicy(event: CloudCostEvent, policy: CollectionPolicy | null): CloudCostEvent {
  if (!policy) return event;
  const feature = event.feature;
  const next: CloudCostEvent = { ...event };
  if (policy.identifiers.userId === "drop") delete next.userId;
  if (policy.identifiers.tenantId === "drop") delete next.tenantId;
  if (!collectionToggleOn(policy.promptFingerprints, feature)) delete next.promptHash;
  if (!contentAllowed(policy, feature)) {
    delete next.prompt;
    delete next.output;
    delete next.request;
  }
  next.metadata = filterMetadata(
    event.metadata ?? {},
    policy,
    collectionToggleOn(policy.errorMessages, feature),
    false,
  ) as CloudCostEvent["metadata"];
  return next;
}
