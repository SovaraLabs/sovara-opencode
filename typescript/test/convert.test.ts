import assert from "node:assert/strict";
import { test } from "vitest";
import { conversation, usage } from "../src/convert.js";

test("converts OpenCode's request to a Sovara conversation", () => {
  const input = conversation({
    system: [{ type: "text", text: "Be brief." }, { type: "text", text: "Use tools." }],
    messages: [
      { role: "user", content: [
        { type: "text", text: "What is in the image?" },
        { type: "media", media: { source: { type: "base64", data: "aGk=", mediaType: "image/png" } } },
        { type: "media", media: { source: { type: "url", url: "https://example.test/a.pdf", mediaType: "application/pdf" } } },
      ] },
      { role: "assistant", content: [
        { type: "reasoning", text: "Look first." },
        { type: "reasoning", text: "", encrypted: "opaque" },
        { type: "tool-call", id: "call_1", name: "read", input: { path: "a.png" } },
      ] },
      { role: "tool", content: [
        { type: "tool-result", id: "call_1", name: "read", result: { type: "content", value: [{ type: "text", text: "line 1" }, { type: "text", text: "line 2" }] } },
      ] },
      { role: "tool", content: [
        { type: "tool-result", id: "call_2", name: "shell", result: { type: "error", value: "exit 1" } },
      ] },
      { role: "user", content: [{ type: "compaction", provider: "anthropic", text: "Earlier, the user asked about images." }] },
    ],
    tools: { read: { description: "Read a file", input: { type: "object" } } },
  } as never);

  assert.deepEqual(input.messages, [
    { role: "system", content: [{ type: "text", text: "Be brief." }, { type: "text", text: "Use tools." }] },
    { role: "user", content: [
      { type: "text", text: "What is in the image?" },
      { type: "media", mime_type: "image/png", data: "aGk=" },
      { type: "media", mime_type: "application/pdf", url: "https://example.test/a.pdf" },
    ] },
    { role: "assistant", content: [
      { type: "reasoning", text: "Look first." },
      { type: "provider_block", format: "opencode.reasoning", data: { encrypted: true } },
      { type: "tool_call", call_id: "call_1", name: "read", arguments: { path: "a.png" } },
    ] },
    { role: "tool", content: [{ type: "tool_result", call_id: "call_1", is_error: false, output: "line 1\nline 2" }] },
    { role: "tool", content: [{ type: "tool_result", call_id: "call_2", is_error: true, output: "exit 1" }] },
    { role: "user", content: [{ type: "text", text: "Earlier, the user asked about images." }], summary: true },
  ]);
  assert.deepEqual(input.tools, [{ name: "read", description: "Read a file", parameters: { type: "object" } }]);
});

test("counts reasoning tokens as output", () => {
  assert.deepEqual(usage({ input: 10, output: 5, reasoning: 4, cache: { read: 3, write: 2 } }), {
    input_tokens: 10,
    output_tokens: 9,
    cache_read_tokens: 3,
    cache_write_tokens: 2,
  });
});
