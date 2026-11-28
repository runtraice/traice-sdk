/**
 * Where the text is in each provider request body, for safety checks
 * (ADR 0033). `textSegments` lists every text part with the role it speaks
 * as; `replaceSegments` returns a copy of the body with some parts replaced.
 * Only the objects on the path to a replaced part are copied; the input body
 * is never changed.
 */

export const SAFETY_BODY_SHAPES = [
  "openai_chat",
  "openai_responses",
  "anthropic_messages",
  "openai_embeddings",
] as const;
export type SafetyBodyShape = (typeof SAFETY_BODY_SHAPES)[number];

export const SAFETY_ROLES = ["system", "developer", "user", "assistant", "tool"] as const;
export type SafetyRole = (typeof SAFETY_ROLES)[number];

export type TextPath = Array<string | number>;
export type TextSegment = { role: SafetyRole; text: string; path: TextPath };

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function roleOf(value: unknown, fallback: SafetyRole): SafetyRole {
  if (value === "function") return "tool";
  return (SAFETY_ROLES as readonly string[]).includes(value as string) ? (value as SafetyRole) : fallback;
}

/** Text parts of a content value: a string, or an array of parts whose text sits under `text`. */
function contentSegments(content: unknown, role: SafetyRole, path: TextPath, out: TextSegment[]): void {
  if (typeof content === "string") {
    out.push({ role, text: content, path });
    return;
  }
  if (!Array.isArray(content)) return;
  content.forEach((part, index) => {
    if (!isObject(part)) return;
    const type = part.type;
    if ((type === "text" || type === "input_text" || type === "output_text") && typeof part.text === "string") {
      out.push({ role, text: part.text, path: [...path, index, "text"] });
    } else if (type === "tool_result") {
      // Anthropic tool results arrive inside a user message; they speak as the tool.
      contentSegments(part.content, "tool", [...path, index, "content"], out);
    }
  });
}

export function textSegments(body: unknown, shape: SafetyBodyShape): TextSegment[] {
  const out: TextSegment[] = [];
  if (!isObject(body)) return out;
  switch (shape) {
    case "openai_chat": {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      messages.forEach((message, index) => {
        if (!isObject(message)) return;
        contentSegments(message.content, roleOf(message.role, "user"), ["messages", index, "content"], out);
      });
      return out;
    }
    case "openai_responses": {
      if (typeof body.instructions === "string")
        out.push({ role: "system", text: body.instructions, path: ["instructions"] });
      if (typeof body.input === "string") {
        out.push({ role: "user", text: body.input, path: ["input"] });
      } else if (Array.isArray(body.input)) {
        body.input.forEach((item, index) => {
          if (!isObject(item)) return;
          if (item.type === "function_call_output" && typeof item.output === "string") {
            out.push({ role: "tool", text: item.output, path: ["input", index, "output"] });
            return;
          }
          if (item.type === undefined || item.type === "message") {
            contentSegments(item.content, roleOf(item.role, "user"), ["input", index, "content"], out);
          }
        });
      }
      return out;
    }
    case "anthropic_messages": {
      contentSegments(body.system, "system", ["system"], out);
      const messages = Array.isArray(body.messages) ? body.messages : [];
      messages.forEach((message, index) => {
        if (!isObject(message)) return;
        contentSegments(message.content, roleOf(message.role, "user"), ["messages", index, "content"], out);
      });
      return out;
    }
    case "openai_embeddings": {
      if (typeof body.input === "string") out.push({ role: "user", text: body.input, path: ["input"] });
      else if (Array.isArray(body.input)) {
        body.input.forEach((value, index) => {
          if (typeof value === "string") out.push({ role: "user", text: value, path: ["input", index] });
        });
      }
      return out;
    }
    default:
      return out;
  }
}

function setAtPath(node: unknown, path: TextPath, value: string): unknown {
  if (path.length === 0) return value;
  const [head, ...rest] = path;
  if (Array.isArray(node) && typeof head === "number") {
    const copy = node.slice();
    copy[head] = setAtPath(node[head], rest, value);
    return copy;
  }
  if (isObject(node) && typeof head === "string") {
    return { ...node, [head]: setAtPath(node[head], rest, value) };
  }
  return node;
}

/** A copy of `body` with the text at each path replaced. Paths come from `textSegments` on the same body. */
export function replaceSegments<T>(body: T, replacements: ReadonlyArray<{ path: TextPath; text: string }>): T {
  let next: unknown = body;
  for (const { path, text } of replacements) next = setAtPath(next, path, text);
  return next as T;
}
