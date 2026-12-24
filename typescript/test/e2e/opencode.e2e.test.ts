import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "vitest";

/**
 * Real OpenCode 2 with this plugin (`npm run build` first), against a real Sovara exec server:
 * sovara's `tests.integration_backend`, run from a sovara checkout (SOVARA_SOURCE_DIR, or
 * ../../sovara next to this repository) with the dev Postgres up; `GET /e2e/recordings` must list
 * the trace's turns (sovara branch `feat/judges` or later). The model is a local
 * OpenAI-compatible server that asks for a subagent, then a file read, then answers the latest
 * prompt; no paid model is called. Set OPENCODE_BIN to choose the OpenCode binary. Run with `npm run test:e2e`.
 */
const source = resolve(process.env.SOVARA_SOURCE_DIR ?? "../../sovara");
const opencode = process.env.OPENCODE_BIN ?? "opencode";
const opencodeVersion = spawnSync(opencode, ["--version"], { encoding: "utf8" }).stdout ?? "";
const available =
  existsSync(join(source, "tests", "integration_backend.py")) && /v?2\.\d+/.test(opencodeVersion);
const plugin = resolve(import.meta.dirname, "../..");

/**
 * Asks for a subagent when it can, else reads notes.txt, then, once a tool result is in, answers
 * the latest prompt: the last user message apart from the lessons.
 */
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
      const prompt = body.messages
        .filter((message: any) => message.role === "user" && !JSON.stringify(message.content).includes("<lessons>"))
        .at(-1);
      const asked = typeof prompt.content === "string" ? prompt.content : prompt.content.map((part: any) => part.text ?? "").join("");
      send({ index: 0, delta: { role: "assistant", content: `Answer to: ${asked.trim()}` }, finish_reason: null });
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
    const python = join(source, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    const backend = spawn(python, ["-m", "tests.integration_backend"], { cwd: source, stdio: ["ignore", "pipe", "inherit"] });
    const model = await scriptedModel();
    try {
      const url = String((await once(backend.stdout, "data"))[0]).trim();
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
      const home = mkdtempSync(join(tmpdir(), "sovara-opencode-e2e-"));
      const workspace = join(home, "notes-repo");
      mkdirSync(workspace);
      writeFileSync(join(workspace, "notes.txt"), "42\n");
      writeFileSync(
        join(workspace, "opencode.json"),
        JSON.stringify({
          provider: { fake: { npm: "@ai-sdk/openai-compatible", name: "Fake", options: { baseURL: model.url, apiKey: "x" }, models: { m1: { name: "M1" } } } },
          model: "fake/m1",
          plugins: [plugin],
        }),
      );
      // OpenCode runs with its own home, so no user configuration or sign-in takes part.
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local/share"),
        XDG_STATE_HOME: join(home, ".local/state"),
        XDG_CACHE_HOME: join(home, ".cache"),
        SOVARA_SERVER_URL: url,
        SOVARA_AGENT_TOKEN: "e2e-test",
      };
      // Asynchronous, so this process keeps serving the model while OpenCode runs.
      const ask = async (...args: string[]) => {
        const run = spawn(opencode, ["run", "--standalone", "--auto", ...args], { cwd: workspace, env });
        let stderr = "";
        run.stderr.on("data", (chunk) => (stderr += chunk));
        const [status] = await once(run, "exit");
        assert.equal(status, 0, stderr);
        assert.doesNotMatch(stderr, /\[sovara\]/);
      };
      await ask("What do the notes say?");
      // The lessons reached the model as the request's final message.
      assert.match(JSON.stringify(model.requests.at(-1).messages.at(-1)), /Prefer small diffs/);

      const sessions = spawnSync(opencode, ["session", "list", "--standalone", "-n", "1", "--format", "json"], {
        cwd: workspace,
        encoding: "utf8",
        env,
      });
      const [root] = JSON.parse(sessions.stdout) as { id: string }[];
      // A second prompt in the same session: a run of its own, so a recording of its own.
      await ask("--session", root.id, "Thanks, anything else?");
      const recording = await (await fetch(`${url}/e2e/recordings/opencode:${root.id}`)).json();
      const steps = recording.steps.map((step: any) => [step.step_type, step.status]);
      assert.deepEqual(steps.slice(0, 2), [["llm_call", "success"], ["tool_call", "success"]]);
      assert.ok(steps.some(([type]: string[]) => type === "subtrace"));
      assert.ok(steps.every(([, status]: string[]) => status === "success"), JSON.stringify(recording.steps.map((step: any) => [step.step_type, step.status, step.error_json])));
      const llm = recording.steps[0];
      assert.equal(llm.input_tokens, 11);
      const applied = recording.lesson_retrievals.filter((row: any) => row.applied_lessons.length);
      assert.ok(applied.some((row: any) => row.step_uuid === llm.step_uuid));
      // Every recording, the subagent's included, is closed before OpenCode exits.
      const child = recording.steps.find((step: any) => step.step_type === "subtrace").child_trace_id;
      const subagent = await (await fetch(`${url}/e2e/recordings/${child}`)).json();
      const statuses = [...recording.recordings, ...subagent.recordings].map((row: any) => row.status);
      assert.ok(statuses.length >= 3);
      assert.ok(statuses.every((status: string) => status === "completed"), JSON.stringify(statuses));

      // One turn per prompt, in order, each ended with the answer and the model step that produced it.
      const answered = (turn: any) => {
        const step = [...recording.steps, ...subagent.steps].find((row: any) => row.step_uuid === turn.turn_output_step_uuid);
        assert.ok(step, JSON.stringify(turn));
        assert.equal(step.step_type, "llm_call");
        assert.equal(step.turn_id, turn.turn_id);
        assert.ok(turn.ended_at);
        return [turn.turn_input, turn.turn_output];
      };
      const turns = recording.turns.map(answered);
      assert.deepEqual(turns.filter(([input]: string[]) => input !== null), [
        ["What do the notes say?", "Answer to: What do the notes say?"],
        ["Thanks, anything else?", "Answer to: Thanks, anything else?"],
      ]);
      // Newer OpenCode versions run subagents in the background: the result arrives after the
      // answer, without a prompt, so it is a turn without input. Older ones wait for the subagent.
      const background = JSON.stringify(model.requests).includes("<background-result");
      const unprompted = turns.filter(([input]: string[]) => input === null);
      assert.equal(unprompted.length, background ? 1 : 0);
      if (background) assert.match(unprompted[0][1], /^Answer to: <background-result /);
      // OpenCode puts an introduction before the subagent's prompt.
      assert.equal(subagent.turns.length, 1);
      assert.match(answered(subagent.turns[0])[1], /^Answer to: [^]*Read notes\.txt\.$/);
    } finally {
      model.server.close();
      if (backend.exitCode === null) {
        backend.kill();
        await once(backend, "exit");
      }
    }
  },
);
