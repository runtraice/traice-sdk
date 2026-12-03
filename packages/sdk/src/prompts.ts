import { DEFAULT_TRAICE_SERVER_URL, normalizeServerUrl } from "./ask";

/**
 * Reads prompts kept in trAIce's prompt registry (trAIce ADR 0039):
 * `GET /api/v1/prompts/{name}` with a `prompts:read` key. Copies are cached
 * per name and label (or version) for a minute, one refresh is shared by
 * concurrent callers, a stale copy is served while it refreshes, and the last
 * good copy is kept when trAIce cannot be reached.
 */

export const DEFAULT_PROMPT_LABEL = "production";
export const PROMPT_CACHE_TTL_MS = 60_000;
/** After a failed refresh, wait this long before trying again; the last good copy is served meanwhile. */
const RETRY_AFTER_FAILURE_MS = 10_000;
const REQUEST_TIMEOUT_MS = 5_000;
const VARIABLE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g;

export type PromptParameters = { temperature?: number; maxTokens?: number };

/** One prompt version as trAIce returns it. */
export type PromptVersion = {
  name: string;
  version: number;
  /** The label that was read, or null when an exact version was. */
  label: string | null;
  template: string;
  variables: string[];
  model: string | null;
  parameters: PromptParameters | null;
};

export type PromptValues = Record<string, string | number | boolean>;

export type GetPromptOptions = {
  /** The label to read. Default `production`. Ignored when `version` is set. */
  label?: string;
  /** An exact version number. */
  version?: number;
  /** Values for the template's `{{name}}` variables. Every variable needs one. */
  variables?: PromptValues;
  /**
   * A template to use when trAIce cannot be reached and no copy is cached. Calls
   * made with it are tagged `promptVersion: "fallback"`.
   */
  fallback?: string;
};

export type PromptResult = PromptVersion & {
  /** The template with every variable filled. */
  text: string;
  /** Where this copy came from: trAIce now, the fresh cache, a stale copy being refreshed, or the fallback. */
  source: "traice" | "cache" | "stale" | "fallback";
  /** Pass to `meter()` so trAIce reports cost per prompt version. */
  meter: { promptName: string; promptVersion: string };
};

export type PromptClientOptions = {
  /** A trAIce API key with the `prompts:read` scope. */
  apiKey: string;
  /** Default `https://www.runtraice.com`. */
  serverUrl?: string;
  /** How long a copy is fresh. Default 60 seconds, the server's cache hint. */
  ttlMs?: number;
  /** Called when a refresh fails and a cached copy or the fallback is used instead. */
  onError?: (error: Error) => void;
};

export class MissingPromptVariablesError extends Error {
  constructor(readonly missing: string[]) {
    super(`Missing prompt variables: ${missing.join(", ")}`);
    this.name = "MissingPromptVariablesError";
  }
}

export class PromptRequestError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "PromptRequestError";
  }
}

/** The template's variable names, each once, in order of first use. */
export function promptVariables(template: string): string[] {
  const names: string[] = [];
  for (const match of template.matchAll(VARIABLE)) {
    const name = match[1]!;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** Fills every `{{name}}`. A variable without a value throws; nothing is left as a placeholder. */
export function renderPrompt(template: string, values: PromptValues = {}): string {
  const missing = promptVariables(template).filter((name) => !Object.prototype.hasOwnProperty.call(values, name));
  if (missing.length > 0) throw new MissingPromptVariablesError(missing);
  return template.replace(VARIABLE, (_, name: string) => String(values[name]));
}

type CacheEntry = { prompt: PromptVersion; etag: string | null; fetchedAt: number; retryAt: number };

export class PromptClient {
  private readonly serverUrl: string;
  private readonly ttlMs: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<CacheEntry>>();

  constructor(private readonly options: PromptClientOptions) {
    if (!options.apiKey) throw new Error("A trAIce API key with the prompts:read scope is required");
    this.serverUrl = normalizeServerUrl(options.serverUrl ?? DEFAULT_TRAICE_SERVER_URL);
    this.ttlMs = options.ttlMs ?? PROMPT_CACHE_TTL_MS;
  }

  async getPrompt(name: string, options: GetPromptOptions = {}): Promise<PromptResult> {
    const key = cacheKey(name, options);
    const entry = this.cache.get(key);
    const now = Date.now();
    if (entry && now - entry.fetchedAt < this.ttlMs) return result(entry.prompt, options, "cache");
    if (entry) {
      if (now >= entry.retryAt) void this.refresh(key, name, options).catch(() => undefined);
      return result(entry.prompt, options, "stale");
    }
    try {
      return result((await this.refresh(key, name, options)).prompt, options, "traice");
    } catch (error) {
      if (options.fallback === undefined || isNotFound(error)) throw error;
      return result(fallbackVersion(name, options), options, "fallback");
    }
  }

  /** Drops cached copies, so the next read goes to trAIce. */
  clear(): void {
    this.cache.clear();
  }

  private refresh(key: string, name: string, options: GetPromptOptions): Promise<CacheEntry> {
    const running = this.inflight.get(key);
    if (running) return running;
    const refresh = this.fetchPrompt(key, name, options).finally(() => {
      if (this.inflight.get(key) === refresh) this.inflight.delete(key);
    });
    this.inflight.set(key, refresh);
    return refresh;
  }

  private async fetchPrompt(key: string, name: string, options: GetPromptOptions): Promise<CacheEntry> {
    const cached = this.cache.get(key);
    const query =
      options.version !== undefined
        ? `version=${encodeURIComponent(String(options.version))}`
        : `label=${encodeURIComponent(options.label ?? DEFAULT_PROMPT_LABEL)}`;
    try {
      const response = await fetch(`${this.serverUrl}/api/v1/prompts/${encodeURIComponent(name)}?${query}`, {
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          ...(cached?.etag ? { "If-None-Match": cached.etag } : {}),
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 304 && cached) {
        const entry = { ...cached, fetchedAt: Date.now(), retryAt: 0 };
        this.cache.set(key, entry);
        return entry;
      }
      const payload = (await response.json().catch(() => null)) as
        (PromptVersion & { error?: string; message?: string }) | null;
      if (!response.ok || !payload || typeof payload.template !== "string") {
        const code = payload?.error ?? null;
        if (response.status === 404) this.cache.delete(key);
        throw new PromptRequestError(
          `trAIce prompt ${name} failed: ${payload?.message ?? code ?? `HTTP ${response.status}`}`,
          response.status,
          code,
        );
      }
      const entry: CacheEntry = {
        prompt: {
          name: payload.name,
          version: payload.version,
          label: payload.label ?? null,
          template: payload.template,
          variables: payload.variables ?? promptVariables(payload.template),
          model: payload.model ?? null,
          parameters: payload.parameters ?? null,
        },
        etag: response.headers.get("etag"),
        fetchedAt: Date.now(),
        retryAt: 0,
      };
      this.cache.set(key, entry);
      return entry;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      const kept = this.cache.get(key);
      if (kept) kept.retryAt = Date.now() + RETRY_AFTER_FAILURE_MS;
      this.options.onError?.(failure);
      throw failure;
    }
  }
}

function cacheKey(name: string, options: GetPromptOptions): string {
  return options.version !== undefined
    ? `${name}\u0000v${options.version}`
    : `${name}\u0000l${options.label ?? DEFAULT_PROMPT_LABEL}`;
}

function isNotFound(error: unknown): boolean {
  return error instanceof PromptRequestError && error.status === 404;
}

function fallbackVersion(name: string, options: GetPromptOptions): PromptVersion {
  const template = options.fallback!;
  return {
    name,
    version: 0,
    label: null,
    template,
    variables: promptVariables(template),
    model: null,
    parameters: null,
  };
}

function result(prompt: PromptVersion, options: GetPromptOptions, source: PromptResult["source"]): PromptResult {
  return {
    ...prompt,
    text: renderPrompt(prompt.template, options.variables),
    source,
    meter: { promptName: prompt.name, promptVersion: source === "fallback" ? "fallback" : String(prompt.version) },
  };
}
