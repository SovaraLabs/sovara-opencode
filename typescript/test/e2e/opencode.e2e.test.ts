import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "vitest";
import { available, latestRecording, lessonApplied, runOpenCode, startBackend, workspace } from "./support.js";

/**
 * Real OpenCode 2 with this plugin against a real Sovara exec server (see support.ts). The model
 * is a local OpenAI-compatible server that asks for a subagent, then a file read, then answers;
 * no paid model is called. Run with `npm run test:e2e`.
 */
/** Asks for a subagent when it can, else reads notes.txt, then answers once a tool result is in. */
async function scriptedModel() {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (choice: unknown, usage?: unknown) =>
      res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: body.model, choices: choice ? [choice] : [], ...(usage ? { usage } : {}) })}\n\n`);
    const tools: string[] = (body.tools ?? []).map((tool: any) => tool.function.name);
    if (tools.length && !body.messages.some((message: any) => message.role === "tool")) {
      const [name, args] = tools.includes("subagent")
        ? ["subagent", { agent: "explore", description: "Read the notes", prompt: "Read notes.txt." }]
        : ["read", { path: "notes.txt" }];
      send({ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null });
      send({ index: 0, delta: {}, finish_reason: "tool_calls" });
    } else {
      send({ index: 0, delta: { role: "assistant", content: "The notes say 42." }, finish_reason: null });
      send({ index: 0, delta: {}, finish_reason: "stop" });
    }
    send(null, { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 });
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, requests, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
}

test.skipIf(!available)(
  "OpenCode records a session with lessons, tools and a subagent in a real Sovara server",
  { timeout: 120_000 },
  async () => {
    const backend = await startBackend();
    const model = await scriptedModel();
    try {
      const { dir, env } = workspace(
        "notes-repo",
        { "notes.txt": "42\n" },
        {
          provider: { fake: { npm: "@ai-sdk/openai-compatible", name: "Fake", options: { baseURL: model.url, apiKey: "x" }, models: { m1: { name: "M1" } } } },
          model: "fake/m1",
        },
        { SOVARA_SERVER_URL: backend.url, SOVARA_AGENT_TOKEN: "e2e-test" },
      );
      const { status, stderr } = await runOpenCode(dir, env, "What do the notes say?");
      assert.equal(status, 0, stderr);
      assert.doesNotMatch(stderr, /\[sovara\]/);
      // The lessons reached the model as the request's final message.
      assert.match(JSON.stringify(model.requests.at(-1).messages.at(-1)), /Prefer small diffs/);

      const { recording, subagent } = await latestRecording(backend.url, dir, env);
      const steps = recording.steps.map((step: any) => [step.step_type, step.status]);
      assert.deepEqual(steps.slice(0, 2), [["llm_call", "success"], ["tool_call", "success"]]);
      assert.ok(subagent);
      assert.ok(steps.every(([, status]: string[]) => status === "success"), JSON.stringify(recording.steps.map((step: any) => [step.step_type, step.status, step.error_json])));
      const llm = recording.steps[0];
      assert.equal(llm.input_tokens, 11);
      assert.ok(lessonApplied(recording, llm));
      // Every recording, the subagent's included, is closed before OpenCode exits.
      const statuses = [...recording.recordings, ...subagent.recordings].map((row: any) => row.status);
      assert.ok(statuses.length >= 2);
      assert.ok(statuses.every((status: string) => status === "completed"), JSON.stringify(statuses));
    } finally {
      model.server.close();
      await backend.stop();
    }
  },
);
