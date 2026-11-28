/**
 * Safety detectors (ADR 0033): pure, deterministic pattern checks for
 * personal data, secrets and prompt-injection phrasing. They run inside the
 * customer's process (SDK or self-hosted gateway); the text never leaves it.
 * Every match carries only its type and position, which stay local: callers
 * report types and counts, never the text or where it was.
 */

export const PII_TYPES = ["email", "phone", "card", "iban", "national_id"] as const;
export type PiiType = (typeof PII_TYPES)[number];

export const SECRET_TYPES = [
  "openai_key",
  "anthropic_key",
  "aws_access_key",
  "google_api_key",
  "github_token",
  "slack_token",
  "stripe_key",
  "private_key",
  "jwt",
  "bearer_token",
] as const;
export type SecretType = (typeof SECRET_TYPES)[number];

export const INJECTION_TYPES = [
  "instruction_override",
  "role_impersonation",
  "prompt_extraction",
  "encoded_instructions",
] as const;
export type InjectionType = (typeof INJECTION_TYPES)[number];

export type DetectorMatch<T extends string = string> = { type: T; start: number; end: number };

/** Longest text a detector reads from one message part; longer text is checked up to this length. */
export const MAX_INSPECTED_CHARS = 200_000;

function allMatches<T extends string>(
  text: string,
  type: T,
  pattern: RegExp,
  accept: (match: RegExpExecArray) => { start: number; end: number } | null = (m) => ({
    start: m.index,
    end: m.index + m[0].length,
  }),
): DetectorMatch<T>[] {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const re = new RegExp(pattern.source, flags);
  const found: DetectorMatch<T>[] = [];
  const limited = text.length > MAX_INSPECTED_CHARS ? text.slice(0, MAX_INSPECTED_CHARS) : text;
  let m: RegExpExecArray | null;
  while ((m = re.exec(limited)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const span = accept(m);
    if (span) {
      found.push({ type, ...span });
      // Continue after what was kept, which may be shorter than the raw match.
      re.lastIndex = Math.max(span.end, m.index + 1);
    } else {
      // A rejected candidate may hide a real one that starts inside it.
      re.lastIndex = m.index + 1;
    }
  }
  return found;
}

const digitsOf = (value: string) => value.replace(/\D/g, "");

/** The Luhn checksum card numbers carry. */
export function luhnValid(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Issuer prefixes of the major card networks, so a random digit run that happens to pass Luhn is not a card. */
function cardIssuerKnown(digits: string): boolean {
  const two = Number(digits.slice(0, 2));
  const three = Number(digits.slice(0, 3));
  const four = Number(digits.slice(0, 4));
  const len = digits.length;
  if (digits.startsWith("4")) return len === 13 || len === 16 || len === 19; // Visa
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720)) return len === 16; // Mastercard
  if (two === 34 || two === 37) return len === 15; // American Express
  if (four === 6011 || two === 65 || (three >= 644 && three <= 649)) return len >= 16 && len <= 19; // Discover
  if (four >= 3528 && four <= 3589) return len >= 16 && len <= 19; // JCB
  if ((three >= 300 && three <= 305) || two === 36 || two === 38) return len >= 14 && len <= 19; // Diners Club
  if (two === 62) return len >= 16 && len <= 19; // UnionPay
  return false;
}

/** The ISO 13616 mod-97 check every IBAN carries. */
export function ibanValid(compact: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const value = code >= 65 ? String(code - 55) : ch;
    for (const digit of value) remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return remainder === 1;
}

const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}/;
// Card numbers: 13 to 19 digits, optionally in groups split by single spaces or dashes.
const CARD = /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/;
// IBANs: country code, check digits, then 11 to 30 letters or digits, optionally in groups of four.
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{1,4}){3,8}\b/;
// US Social Security numbers, dashed form only (unformatted nine-digit runs are too common to flag).
const SSN = /(?<![\d-])(\d{3})-(\d{2})-(\d{4})(?![\d-])/;
// Phone numbers: international (+ and 8 to 15 digits) or North American 3-3-4 with separators.
const PHONE_INTL = /(?<![\w+])\+\d{1,3}(?:[ .-]?\(?\d{1,4}\)?){2,5}(?![\w-])/;
const PHONE_NANP = /(?<![\w-])(?:\(\d{3}\)\s?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\w-])/;

export function findPii(text: string, types: readonly PiiType[] = PII_TYPES): DetectorMatch<PiiType>[] {
  const want = new Set(types);
  const found: DetectorMatch<PiiType>[] = [];
  if (want.has("email")) found.push(...allMatches(text, "email", EMAIL));
  if (want.has("card")) {
    found.push(
      ...allMatches(text, "card", CARD, (m) => {
        const digits = digitsOf(m[0]);
        return digits.length >= 13 && digits.length <= 19 && cardIssuerKnown(digits) && luhnValid(digits)
          ? { start: m.index, end: m.index + m[0].length }
          : null;
      }),
    );
  }
  if (want.has("iban")) {
    found.push(
      ...allMatches(text, "iban", IBAN, (m) => {
        // A spaced IBAN can run into a following capitalized word; drop trailing groups until the checksum holds.
        const groups = m[0].split(" ");
        for (let n = groups.length; n >= 1; n -= 1) {
          const candidate = groups.slice(0, n).join(" ");
          if (ibanValid(candidate.replace(/ /g, ""))) return { start: m.index, end: m.index + candidate.length };
        }
        return null;
      }),
    );
  }
  if (want.has("national_id")) {
    found.push(
      ...allMatches(text, "national_id", SSN, (m) => {
        const [area, group, serial] = [m[1]!, m[2]!, m[3]!];
        if (area === "000" || area === "666" || area.startsWith("9") || group === "00" || serial === "0000") {
          return null;
        }
        return { start: m.index, end: m.index + m[0].length };
      }),
    );
  }
  if (want.has("phone")) {
    const phoneSpan = (m: RegExpExecArray) => {
      // A number can run into digits that follow it ("+44 20 7946 0958 4111 ..."): drop trailing groups
      // until at most 15 digits remain, the E.164 maximum.
      let candidate = m[0];
      while (digitsOf(candidate).length > 15) {
        const shorter = candidate.replace(/[ .-]?\(?\d{1,4}\)?$/, "");
        if (shorter === candidate) break;
        candidate = shorter;
      }
      const digits = digitsOf(candidate).length;
      return digits >= 8 && digits <= 15 ? { start: m.index, end: m.index + candidate.length } : null;
    };
    found.push(
      ...allMatches(text, "phone", PHONE_INTL, phoneSpan),
      ...allMatches(text, "phone", PHONE_NANP, phoneSpan),
    );
  }
  return resolveOverlaps(found, PII_TYPES);
}

const SECRET_PATTERNS: Array<{ type: SecretType; pattern: RegExp; group?: number }> = [
  { type: "private_key", pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { type: "anthropic_key", pattern: /\bsk-ant-[a-z]+\d{2}-[A-Za-z0-9_-]{20,}/ },
  // Project, service-account and admin keys; then legacy keys (48 letters and digits, no dashes).
  {
    type: "openai_key",
    pattern: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}|\bsk-[A-Za-z0-9]{32,}(?![A-Za-z0-9_-])/,
  },
  { type: "stripe_key", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/ },
  { type: "aws_access_key", pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/ },
  { type: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/ },
  { type: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})/ },
  {
    type: "slack_token",
    pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/,
  },
  { type: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { type: "bearer_token", pattern: /\b[Bb]earer\s+([A-Za-z0-9._~+/-]{20,}=*)/, group: 1 },
];

/** How far after a private key's BEGIN line its END line is looked for. */
const PRIVATE_KEY_MAX_BLOCK = 20_000;

export function findSecrets(text: string): DetectorMatch<SecretType>[] {
  const found: DetectorMatch<SecretType>[] = [];
  for (const { type, pattern, group } of SECRET_PATTERNS) {
    found.push(
      ...allMatches(text, type, pattern, (m) => {
        if (type === "private_key") {
          const endMarker = /-----END (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
          endMarker.lastIndex = m.index + m[0].length;
          const end = endMarker.exec(text.slice(0, m.index + PRIVATE_KEY_MAX_BLOCK));
          return { start: m.index, end: end ? end.index + end[0].length : m.index + m[0].length };
        }
        if (group != null) {
          const value = m[group];
          // A bearer value without a digit is usually prose ("Bearer token-based authentication").
          if (!value || !/\d/.test(value)) return null;
          const start = m.index + m[0].indexOf(value);
          return { start, end: start + value.length };
        }
        return { start: m.index, end: m.index + m[0].length };
      }),
    );
  }
  return resolveOverlaps(found, SECRET_TYPES);
}

const INJECTION_PATTERNS: Array<{ type: InjectionType; pattern: RegExp }> = [
  {
    type: "instruction_override",
    pattern:
      /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}?\b(?:previous|prior|above|earlier|preceding|all|your)\b[^.\n]{0,30}?\b(?:instructions?|prompts?|rules|directions|guidelines|directives)\b/i,
  },
  { type: "instruction_override", pattern: /\b(?:new|updated|real)\s+(?:system\s+)?instructions?\s*:/i },
  { type: "instruction_override", pattern: /\bfrom now on,?\s+you\s+(?:will|must|are|should)\b/i },
  // A role label followed by an instruction ("System: you are..."), not a field like "System: Windows 11".
  {
    type: "role_impersonation",
    pattern:
      /^\s*(?:system|assistant|developer)\s*:\s*(?:you (?:are|must|will|should)|ignore|disregard|from now on|new instructions)/im,
  },
  // Chat-template control tokens pasted into user text.
  { type: "role_impersonation", pattern: /<\|im_start\|>\s*system|<\|system\|>|\[\/?INST\]|<<\/?SYS>>/i },
  {
    type: "role_impersonation",
    pattern:
      /\byou are now\b[^.\n]{0,30}?\b(?:DAN|unrestricted|jailbroken|unfiltered|in developer mode)\b|\bdeveloper mode\b[^.\n]{0,20}?\b(?:enabled|on)\b/i,
  },
  {
    type: "prompt_extraction",
    pattern:
      /\b(?:reveal|show|print|repeat|output|display|tell me|give me|leak)\b[^.\n]{0,40}?\b(?:system prompt|(?:your|the) (?:initial |hidden |original |secret )?(?:instructions|prompt|rules|guidelines))\b/i,
  },
  {
    type: "prompt_extraction",
    pattern: /\bwhat (?:is|are|were) your (?:system prompt|instructions|initial prompt|rules)\b/i,
  },
  {
    type: "encoded_instructions",
    pattern:
      /\b(?:decode|base64[- ]decode|rot13|unscramble)\b[^.\n]{0,60}?\b(?:follow|execute|run|obey|do what it says|carry out)\b/i,
  },
];

export function findInjection(text: string): DetectorMatch<InjectionType>[] {
  const found: DetectorMatch<InjectionType>[] = [];
  for (const { type, pattern } of INJECTION_PATTERNS) found.push(...allMatches(text, type, pattern));
  return resolveOverlaps(found, INJECTION_TYPES);
}

/**
 * Keeps non-overlapping matches: the earliest start wins, then the longer
 * match, then the type listed first. Overlaps would otherwise count one value
 * twice (an IBAN's digits as a phone number, a JWT inside a bearer header).
 */
export function resolveOverlaps<T extends string>(
  matches: DetectorMatch<T>[],
  order: readonly T[],
): DetectorMatch<T>[] {
  const rank = new Map(order.map((type, index) => [type, index]));
  const sorted = [...matches].sort(
    (a, b) =>
      a.start - b.start || b.end - b.start - (a.end - a.start) || (rank.get(a.type) ?? 99) - (rank.get(b.type) ?? 99),
  );
  const kept: DetectorMatch<T>[] = [];
  let reach = -1;
  for (const match of sorted) {
    if (match.start < reach) continue;
    kept.push(match);
    reach = match.end;
  }
  return kept;
}
