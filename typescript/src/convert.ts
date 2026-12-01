/**
 * Convert what OpenCode sends to and receives from a model into Sovara's conversation format.
 */
import type { SessionContext } from "@opencode/plugin/promise/session";
import type {
  ContentBlock,
  ConversationInput,
  JsonObject,
  JsonValue,
  Message,
  ToolSpec,
  Usage,
} from "@sovara/sdk";
import { jsonValue } from "@sovara/sdk/integration";

/** What a `context` hook receives: the request about to be sent to the model. */
export type ModelRequest = SessionContext;
type RequestMessage = ModelRequest["messages"][number];
type Part = Exclude<RequestMessage["content"], string>[number];

function toolResult(result: { type: string; value: unknown }): JsonValue {
  if (result.type !== "content" || !Array.isArray(result.value)) return jsonValue(result.value);
  // Text-only content reads better as one string, as the model sees it.
  const parts = result.value as { type: string; text?: string }[];
  return parts.every((part) => part.type === "text")
    ? parts.map((part) => part.text).join("\n")
    : jsonValue(parts);
}

function media(part: Extract<Part, { type: "media" }>): ContentBlock {
  const source = part.media.source;
  if (source.type === "base64") return { type: "media", mime_type: source.mediaType, data: source.data };
  if (source.type === "url")
    return { type: "media", mime_type: source.mediaType ?? "application/octet-stream", url: source.url };
  // Raw bytes and provider-side file handles are not uploaded; keep what identifies them.
  return {
    type: "provider_block",
    format: "opencode.media",
    data: jsonValue({ source: source.type, media_type: source.mediaType ?? null, filename: part.filename ?? null }),
  };
}

function block(part: Part): ContentBlock | undefined {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "reasoning":
      return part.text
        ? { type: "reasoning", text: part.text }
        : { type: "provider_block", format: "opencode.reasoning", data: { encrypted: true } };
    case "media":
      return media(part);
    case "tool-call":
      return { type: "tool_call", call_id: part.id, name: part.name, arguments: jsonValue(part.input) };
    case "tool-result":
      return {
        type: "tool_result",
        call_id: part.id,
        is_error: part.result.type === "error",
        output: toolResult(part.result),
      };
    case "compaction":
      return part.text ? { type: "text", text: part.text } : undefined;
    // Effort changes carry no content.
    default:
      return undefined;
  }
}

function message(source: RequestMessage): Message {
  const content =
    typeof source.content === "string"
      ? [{ type: "text" as const, text: source.content }]
      : source.content.flatMap((part) => block(part) ?? []);
  // A provider compaction stands in for the history before it.
  const summary = typeof source.content !== "string" && source.content.some((part) => part.type === "compaction");
  return { role: source.role, content, ...(summary ? { summary: true } : {}) };
}

/** The request a `context` hook is about to send, as a Sovara conversation. */
export function conversation(request: Pick<ModelRequest, "system" | "messages" | "tools">): ConversationInput {
  const system: Message[] = request.system.length
    ? [{ role: "system", content: request.system.map((part) => ({ type: "text", text: part.text })) }]
    : [];
  const tools: ToolSpec[] = Object.entries(request.tools).map(([name, tool]) => ({
    name,
    description: tool.description,
    parameters: jsonValue(tool.input) as JsonObject,
  }));
  return {
    format: "conversation",
    messages: [...system, ...request.messages.map(message)],
    ...(tools.length ? { tools } : {}),
  };
}

/** OpenCode's token counts; `input` excludes cached tokens, matching Sovara's columns. */
export function usage(tokens: {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}): Usage {
  return {
    input_tokens: tokens.input,
    output_tokens: tokens.output + tokens.reasoning,
    cache_read_tokens: tokens.cache.read,
    cache_write_tokens: tokens.cache.write,
  };
}

/** Text of a message's text blocks. */
export function text(blocks: readonly ContentBlock[]): string {
  return blocks.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}
