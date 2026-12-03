import { v4 as uuidv4 } from "uuid";

/**
 * Outcome signals: what happened after a call, a run or a session, reported by
 * your app (trAIce PRD 41). trAIce shows outcome rates per feature and model,
 * and compares them when you switch to a cheaper model. Signals carry no text.
 */
export const OUTCOME_SIGNALS = [
  "resolved",
  "accepted",
  "thumbs_up",
  "edited",
  "rejected",
  "escalated",
  "retried",
  "abandoned",
  "thumbs_down",
] as const;

export type OutcomeSignal = (typeof OUTCOME_SIGNALS)[number];

export type ReportOutcomeInput = {
  signal: OutcomeSignal;
  /** Optional score from 0 to 1, for example a rating. */
  score?: number;
  /** When it happened. Defaults to when trAIce receives it. */
  at?: Date | string;
  /** Your id for this signal, so a resend is stored once. Defaults to a new id. */
  signalId?: string;
} & (
  | { /** The `callId` you passed to `meter()`. */ callId: string; runId?: never; sessionId?: never }
  | { /** A run: the signal counts toward its last call. */ runId: string; callId?: never; sessionId?: never }
  | { /** A session: the signal counts toward its last call. */ sessionId: string; callId?: never; runId?: never }
);

/** One signal as `POST /api/v1/outcomes` takes it. */
export type OutcomePayload = {
  signal: OutcomeSignal;
  signalId: string;
  source?: "traice-sdk";
  externalId?: string;
  runId?: string;
  sessionId?: string;
  score?: number;
  at?: string;
};

const MAX_ID_LENGTH = 256;
const MAX_RUN_OR_SESSION_LENGTH = 128;
const MAX_SIGNAL_ID_LENGTH = 128;

/** A call id as trAIce stores it: trimmed, at most 256 characters, one line. Otherwise null. */
export function normalizeCallId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_ID_LENGTH && !/[\r\n\0]/.test(trimmed) ? trimmed : null;
}

function requiredId(value: unknown, name: string, max: number): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (!id || id.length > max || /[\r\n\0]/.test(id)) {
    throw new TypeError(`reportOutcome: ${name} must be a string of 1 to ${max} characters on one line.`);
  }
  return id;
}

/** Checks one signal and turns it into its API form. Throws a TypeError for an invalid signal. */
export function toOutcomePayload(input: ReportOutcomeInput): OutcomePayload {
  if (!input || typeof input !== "object") throw new TypeError("reportOutcome: pass an object.");
  const signal = typeof input.signal === "string" ? input.signal.trim().toLowerCase() : input.signal;
  if (!(OUTCOME_SIGNALS as readonly unknown[]).includes(signal)) {
    throw new TypeError(`reportOutcome: signal must be one of ${OUTCOME_SIGNALS.join(", ")}.`);
  }
  const targets = (["callId", "runId", "sessionId"] as const).filter(
    (key) => (input as Record<string, unknown>)[key] !== undefined,
  );
  if (targets.length !== 1) {
    throw new TypeError("reportOutcome: name exactly one of callId, runId or sessionId.");
  }
  const payload: OutcomePayload = {
    signal: signal as OutcomeSignal,
    signalId: input.signalId === undefined ? uuidv4() : requiredId(input.signalId, "signalId", MAX_SIGNAL_ID_LENGTH),
  };
  if (targets[0] === "callId") {
    payload.source = "traice-sdk";
    payload.externalId = requiredId(input.callId, "callId", MAX_ID_LENGTH);
  } else if (targets[0] === "runId") {
    payload.runId = requiredId(input.runId, "runId", MAX_RUN_OR_SESSION_LENGTH);
  } else {
    payload.sessionId = requiredId(input.sessionId, "sessionId", MAX_RUN_OR_SESSION_LENGTH);
  }
  if (input.score !== undefined) {
    if (typeof input.score !== "number" || !Number.isFinite(input.score) || input.score < 0 || input.score > 1) {
      throw new TypeError("reportOutcome: score must be a number from 0 to 1.");
    }
    payload.score = input.score;
  }
  if (input.at !== undefined) {
    const at = input.at instanceof Date ? input.at : new Date(input.at);
    if (Number.isNaN(at.getTime())) throw new TypeError("reportOutcome: at must be a valid time.");
    payload.at = at.toISOString();
  }
  return payload;
}
