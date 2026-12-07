import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "vitest";
import { projectName } from "../src/index.js";
import { fixtureServer } from "./fixture.js";
import { contextEvent, fakeHost, tokens } from "./host.js";

let backend: Awaited<ReturnType<typeof fixtureServer>>;
const saved = { ...process.env };

beforeEach(async () => {
  backend = await fixtureServer();
  delete process.env.SOVARA_PROJECT;
});

afterEach(async () => {
  process.env = { ...saved };
  await backend.close();
});

test("records a prompt as a turn on the session's trace, with lessons added to the request", async () => {
  const host = await fakeHost(backend.url);
  const request = await host.turn("ses_1", "Fix the failing test");

  const [trace] = backend.to("/exec/traces");
  assert.equal(trace!.body.project_name, "demo-repo");
  assert.equal(trace!.body.trace_id, "opencode:ses_1");
  assert.equal(backend.to("/turns")[0]!.body.turn_input, "Fix the failing test");
  // The lessons go to the model as a final user message.
  assert.deepEqual(request.messages.at(-1), {
    role: "user",
    content: [{ type: "text", text: "Use a deterministic clock." }],
  });
  const [started] = backend.to("/steps");
  assert.equal(started!.body.lessons, true);
  assert.equal(started!.body.call.model, "claude-sonnet-5-5");
  assert.deepEqual(
    started!.body.call.input.messages.map((message: any) => message.role),
    ["system", "user"],
  );

  await host.hook("session.experimental.idle", { sessionID: "ses_1", background: [] });
  await host.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
  const finish = backend.calls.find((call) => call.body.outcome?.status === "success")!;
  assert.deepEqual(finish.body.outcome.output, {
    message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
    stop_reason: "stop",
    usage: { input_tokens: 12, output_tokens: 10, cache_read_tokens: 2, cache_write_tokens: 1 },
  });
  // The step reports what was sent: the conversation, then the lessons.
  assert.equal(finish.body.execution.injected_retrieval_id, "retrieval-1");
  assert.equal(finish.body.execution.input.messages.at(-1).content[0].text, "Use a deterministic clock.");
  // The turn ends with the reply as its output, after the step that produced it.
  const [end] = backend.to("/end");
  assert.equal(end!.path, "/exec/traces/trace-1/turns/turn-1/end");
  assert.deepEqual(end!.body, { turn_output: "Done.", step_uuid: started!.body.step_uuid });
  assert.ok(backend.calls.indexOf(finish) < backend.calls.indexOf(end!));
  assert.ok(backend.calls.indexOf(end!) < backend.calls.indexOf(backend.to("/complete")[0]!));
  // The trace shows the latest prompt and reply.
  const log = backend.to("/exec/log-fields")[0]!;
  assert.equal(log.body.payload.trace_input, "Fix the failing test");
  assert.equal(log.body.payload.trace_output, "Done.");
  assert.equal(backend.to("/complete").length, 1);
  // Credentials travel in headers only, never in recorded data.
  assert.doesNotMatch(JSON.stringify(backend.calls.map((call) => call.body)), /agent-secret|recording-secret/);
});

test("records tool calls and the model's tool requests", async () => {
  const host = await fakeHost(backend.url);
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:Read notes", prompt: { text: "Read notes" } });
  await host.hook("session.context", contextEvent("ses_1", "Read notes"));
  await host.emit(
    { type: "session.step.started", data: { sessionID: "ses_1", assistantMessageID: "msg_a", started: Date.now() } },
    { type: "session.tool.input.started", data: { sessionID: "ses_1", assistantMessageID: "msg_a", id: "call_1", name: "read" } },
    { type: "session.tool.called", data: { sessionID: "ses_1", assistantMessageID: "msg_a", id: "call_1", input: { path: "notes.txt" } } },
  );
  await host.hook("tool.execute.before", { sessionID: "ses_1", id: "call_1", tool: "read", input: { path: "notes.txt" } });
  await host.hook("tool.execute.after", {
    sessionID: "ses_1",
    id: "call_1",
    tool: "read",
    status: "completed",
    result: { output: { content: "hello" } },
  });
  await host.hook("tool.execute.before", { sessionID: "ses_1", id: "call_2", tool: "shell", input: { command: "false" } });
  await host.hook("tool.execute.after", {
    sessionID: "ses_1",
    id: "call_2",
    tool: "shell",
    status: "error",
    error: { message: "exit 1" },
  });
  await host.emit({
    type: "session.step.ended",
    data: { sessionID: "ses_1", assistantMessageID: "msg_a", finish: "tool-calls", tokens },
  });

  const tools = backend.to("/steps").map((call) => call.body.call).filter((call) => call.kind === "tool");
  assert.deepEqual(tools.map((call) => [call.name, call.call_id]), [["read", "call_1"], ["shell", "call_2"]]);
  // Reports are sent in the background and may arrive in any order: match them by step.
  const outcome = (callID: string) => {
    const step = backend.to("/steps").find((call) => (call.body.call.call_id ?? "model") === callID)!;
    return backend.to(`/steps/${step.body.step_uuid}/finalize`)[0]!.body.outcome;
  };
  assert.deepEqual(outcome("call_1"), { status: "success", output: { content: "hello" } });
  assert.equal(outcome("call_2").status, "error");
  assert.equal(outcome("call_2").error.message, "exit 1");
  assert.deepEqual(outcome("model").output.message.content, [
    { type: "tool_call", call_id: "call_1", name: "read", arguments: { path: "notes.txt" } },
  ]);
});

test("a retried request ends its failed attempt and records the retry as a new step", async () => {
  const host = await fakeHost(backend.url);
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:Hi", prompt: { text: "Hi" } });
  await host.hook("session.context", contextEvent("ses_1", "Hi"));
  const error = { type: "provider.internal", message: "overloaded" };
  await host.emit(
    { type: "session.step.started", data: { sessionID: "ses_1", assistantMessageID: "msg_a", started: Date.now() } },
    { type: "session.retry.scheduled", data: { sessionID: "ses_1", assistantMessageID: "msg_a", attempt: 2, error } },
  );
  await host.hook("session.context", contextEvent("ses_1", "Hi"));
  await host.emit(
    // OpenCode reuses the assistant message for the retry.
    { type: "session.step.started", data: { sessionID: "ses_1", assistantMessageID: "msg_a", started: Date.now() } },
    { type: "session.step.ended", data: { sessionID: "ses_1", assistantMessageID: "msg_a", finish: "stop", tokens } },
  );

  const outcomes = backend.calls.map((call) => call.body.outcome).filter(Boolean);
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ["error", "success"]);
  assert.deepEqual(outcomes[0].error, { type: "provider.internal", message: "overloaded" });
});

test("an execution that starts before the previous one's events arrive gets a recording of its own", async () => {
  const host = await fakeHost(backend.url);
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:First", prompt: { text: "First" } });
  await host.hook("session.context", contextEvent("ses_1", "First"));
  // OpenCode goes idle and starts the next execution in band, before the event stream
  // delivers the first execution's reply and end.
  await host.hook("session.experimental.idle", { sessionID: "ses_1", background: [] });
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:Second", prompt: { text: "Second" } });
  await host.hook("session.context", contextEvent("ses_1", "Second"));
  await host.emit(
    { type: "session.step.started", data: { sessionID: "ses_1", assistantMessageID: "msg_1", started: Date.now() } },
    { type: "session.text.ended", data: { sessionID: "ses_1", assistantMessageID: "msg_1", text: "One" } },
    { type: "session.step.ended", data: { sessionID: "ses_1", assistantMessageID: "msg_1", finish: "stop", tokens } },
    { type: "session.execution.succeeded", data: { sessionID: "ses_1" } },
  );

  // The first recording closed with its reply; the second is still open and recording.
  assert.equal(backend.to("/exec/traces").length, 2);
  assert.equal(backend.to("/complete").length, 1);
  assert.deepEqual(backend.to("/end").map((call) => [call.path, call.body.turn_output]), [
    ["/exec/traces/trace-1/turns/turn-1/end", "One"],
  ]);
  assert.deepEqual(backend.to("/exec/log-fields")[0]!.body.payload, { trace_id: "trace-1", trace_input: "First", trace_output: "One" });
  assert.equal(backend.calls.filter((call) => call.body.outcome?.status === "cancelled").length, 0);
  await host.emit(
    { type: "session.step.started", data: { sessionID: "ses_1", assistantMessageID: "msg_2", started: Date.now() } },
    { type: "session.step.ended", data: { sessionID: "ses_1", assistantMessageID: "msg_2", finish: "stop", tokens } },
  );
  assert.deepEqual(backend.calls.map((call) => call.body.outcome?.status).filter(Boolean), ["success", "success"]);
});

test("a prompt sent while OpenCode works starts its turn when it reaches the model", async () => {
  const host = await fakeHost(backend.url);
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:First", prompt: { text: "First" } });
  await host.hook("session.context", contextEvent("ses_1", "First"));
  // Queued while the first request runs; the tool continuation does not carry it yet.
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:Second", prompt: { text: "Second" } });
  await host.hook("session.context", contextEvent("ses_1", "First"));
  assert.deepEqual(backend.to("/turns").map((call) => call.body.turn_input), ["First"]);

  const delivered = contextEvent("ses_1", "First");
  delivered.messages.push({ id: "user:Second", role: "user", content: [{ type: "text", text: "Second" }] });
  await host.hook("session.context", delivered);
  assert.deepEqual(backend.to("/turns").map((call) => call.body.turn_input), ["First", "Second"]);
});

test("each prompt's turn ends with its own reply, also when the reply arrives after the next turn starts", async () => {
  const host = await fakeHost(backend.url);
  const event = (type: string, message: string, data: Record<string, unknown> = {}) => ({
    type,
    data: { sessionID: "ses_1", assistantMessageID: message, ...data },
  });
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:First", prompt: { text: "First" } });
  await host.hook("session.context", contextEvent("ses_1", "First"));
  await host.emit(event("session.step.started", "msg_1", { started: Date.now() }));
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:Second", prompt: { text: "Second" } });
  const delivered = contextEvent("ses_1", "First");
  delivered.messages.push({ id: "user:Second", role: "user", content: [{ type: "text", text: "Second" }] });
  await host.hook("session.context", delivered);
  // The first turn still waits for its reply.
  assert.equal(backend.to("/end").length, 0);
  await host.emit(
    event("session.text.ended", "msg_1", { text: "One" }),
    event("session.step.ended", "msg_1", { finish: "stop", tokens }),
    event("session.step.started", "msg_2", { started: Date.now() }),
    event("session.text.ended", "msg_2", { text: "Two" }),
    event("session.step.ended", "msg_2", { finish: "stop", tokens }),
  );
  await host.hook("session.experimental.idle", { sessionID: "ses_1", background: [] });
  await host.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });

  const [first, second] = backend.to("/steps").map((call) => call.body.step_uuid);
  assert.deepEqual(backend.to("/turns").map((call) => call.body.turn_input), ["First", "Second"]);
  assert.deepEqual(
    backend.to("/end").map((call) => [call.path.split("/").at(-2), call.body.turn_output, call.body.step_uuid]),
    [["turn-1", "One", first], ["turn-2", "Two", second]],
  );
  // Each turn ends after its step finished.
  const index = (path: string) => backend.calls.findIndex((call) => call.path.endsWith(path));
  assert.ok(index(`/steps/${first}/finalize`) < index("/turn-1/end"));
  assert.ok(index(`/steps/${second}/finalize`) < index("/turn-2/end"));
  assert.deepEqual(backend.to("/exec/log-fields")[0]!.body.payload, { trace_id: "trace-1", trace_input: "Second", trace_output: "Two" });
  assert.equal(backend.to("/complete").length, 1);
});

test("a subagent's turn ends with the subagent's answer", async () => {
  const host = await fakeHost(backend.url, { parents: { ses_child: "ses_1" } });
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:Delegate", prompt: { text: "Delegate" } });
  await host.hook("session.context", contextEvent("ses_1", "Delegate"));
  await host.turn("ses_child", "Read notes", "msg_child", "The notes say 42.");
  await host.hook("session.experimental.idle", { sessionID: "ses_child", background: [] });
  await host.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_child" } });

  const [end] = backend.to("/end");
  assert.equal(end!.path, "/exec/traces/trace-2/turns/turn-2/end");
  assert.equal(end!.body.turn_output, "The notes say 42.");
});

test("a prepared request that was never sent is cancelled, and the next reply pairs with its own request", async () => {
  const host = await fakeHost(backend.url);
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:Hi", prompt: { text: "Hi" } });
  // Too large for the model: OpenCode compacts and prepares the request again before sending.
  await host.hook("session.context", contextEvent("ses_1", "Hi"));
  const sent = contextEvent("ses_1", "Hi");
  sent.messages[0]!.content[0]!.text = "Hi (compacted)";
  await host.hook("session.context", sent);
  await host.emit(
    { type: "session.step.started", data: { sessionID: "ses_1", assistantMessageID: "msg_a", started: Date.now() } },
    { type: "session.step.ended", data: { sessionID: "ses_1", assistantMessageID: "msg_a", finish: "stop", tokens } },
  );

  const answered = backend.to("/steps")[1]!;
  assert.equal(answered.body.call.input.messages[1].content[0].text, "Hi (compacted)");
  const outcomes = backend.calls.flatMap((call) => (call.body.outcome ? [call.body.outcome.status] : []));
  assert.deepEqual(outcomes.sort(), ["cancelled", "success"]);
});

test("an execution that goes idle twice closes both of its recordings when it ends", async () => {
  const host = await fakeHost(backend.url);
  await host.turn("ses_1", "Reach the goal");
  // A plugin admits more input from the idle hook; the execution continues.
  await host.hook("session.experimental.idle", { sessionID: "ses_1", background: [] });
  await host.hook("session.context", contextEvent("ses_1", "Reach the goal"));
  await host.emit(
    { type: "session.step.started", data: { sessionID: "ses_1", assistantMessageID: "msg_2", started: Date.now() } },
    { type: "session.step.ended", data: { sessionID: "ses_1", assistantMessageID: "msg_2", finish: "stop", tokens } },
  );
  await host.hook("session.experimental.idle", { sessionID: "ses_1", background: [] });
  await host.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });

  assert.equal(backend.to("/exec/traces").length, 2);
  assert.equal(backend.to("/complete").length, 2);
});

test("interrupting an execution after an idle continuation closes all of its recordings", async () => {
  const host = await fakeHost(backend.url);
  await host.turn("ses_1", "Reach the goal");
  await host.hook("session.experimental.idle", { sessionID: "ses_1", background: [] });
  await host.hook("session.context", contextEvent("ses_1", "Reach the goal"));
  await host.emit({ type: "session.execution.interrupted", data: { sessionID: "ses_1" } });

  assert.equal(backend.to("/complete").length, 2);
  assert.deepEqual(
    backend.calls.flatMap((call) => (call.body.outcome ? [call.body.outcome.status] : [])),
    ["success", "cancelled"],
  );
});

test("a subagent session is recorded as a child trace of the parent's turn", async () => {
  const host = await fakeHost(backend.url, { parents: { ses_child: "ses_1" } });
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:Delegate", prompt: { text: "Delegate" } });
  await host.hook("session.context", contextEvent("ses_1", "Delegate"));
  await host.hook("session.prompt", { sessionID: "ses_child", messageID: "user:Read notes", prompt: { text: "Read notes" } });
  await host.hook("session.context", contextEvent("ses_child", "Read notes"));

  assert.equal(backend.to("/exec/traces").length, 1);
  assert.equal(backend.to("/subtraces").length, 1);
});

test("the next execution continues the trace without overwriting its input when no prompt started it", async () => {
  const host = await fakeHost(backend.url);
  await host.turn("ses_1", "First");
  await host.hook("session.experimental.idle", { sessionID: "ses_1", background: [] });
  await host.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
  // A subagent's result wakes the session without a prompt.
  await host.hook("session.context", contextEvent("ses_1", "First"));
  await host.hook("session.experimental.idle", { sessionID: "ses_1", background: [] });
  await host.emit(
    { type: "session.step.started", data: { sessionID: "ses_1", assistantMessageID: "msg_2", started: Date.now() } },
    { type: "session.step.ended", data: { sessionID: "ses_1", assistantMessageID: "msg_2", finish: "stop", tokens } },
    { type: "session.execution.succeeded", data: { sessionID: "ses_1" } },
  );

  assert.deepEqual(backend.to("/exec/traces").map((call) => call.body.trace_id), ["opencode:ses_1", "opencode:ses_1"]);
  assert.deepEqual(backend.to("/turns").map((call) => call.body.turn_input ?? null), ["First", null]);
  // The reply had no text, so the second turn ends without an output.
  assert.deepEqual(backend.to("/end").map((call) => call.body), [
    { turn_output: "Done.", step_uuid: backend.to("/steps")[0]!.body.step_uuid },
    { turn_output: null, step_uuid: null },
  ]);
  // Nor are the trace's input and output rewritten.
  assert.equal(backend.to("/exec/log-fields").length, 1);
});

test("an unreachable server never fails OpenCode, and the next prompt tries again", async () => {
  const host = await fakeHost(backend.url);
  backend.down(true);
  const request = await host.hook("session.context", contextEvent("ses_1", "Hi"));
  assert.equal(request.messages.length, 1);
  const attempts = backend.calls.length;
  // The rest of the execution runs unrecorded instead of waiting on Sovara again.
  await host.hook("session.context", contextEvent("ses_1", "Hi"));
  await host.hook("tool.execute.before", { sessionID: "ses_1", id: "call_1", tool: "read", input: {} });
  assert.equal(backend.calls.length, attempts);

  backend.down(false);
  await host.turn("ses_1", "Again");
  assert.equal(backend.to("/exec/traces").at(-1)!.body.trace_id, "opencode:ses_1");
});

test("unloading the plugin closes open recordings", async () => {
  const host = await fakeHost(backend.url);
  await host.hook("session.prompt", { sessionID: "ses_1", messageID: "user:Hi", prompt: { text: "Hi" } });
  await host.hook("session.context", contextEvent("ses_1", "Hi"));
  await host.dispose();
  const outcome = backend.calls.map((call) => call.body.outcome).find(Boolean);
  assert.equal(outcome.status, "cancelled");
});

test("unloading waits for a recording that is still closing", async () => {
  const host = await fakeHost(backend.url);
  await host.turn("ses_1", "Hi");
  await host.hook("session.experimental.idle", { sessionID: "ses_1", background: [] });
  // OpenCode may exit right after unloading, while the ended execution's recording closes.
  backend.delay(/\/end$/, 300);
  await host.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
  await host.dispose();
  assert.equal(backend.to("/complete").length, 1);
});

test("the project comes from the plugin options, SOVARA_PROJECT, then the directory", () => {
  assert.equal(projectName({ projectName: " billing " }, "/work/repo"), "billing");
  process.env.SOVARA_PROJECT = "from-env";
  assert.equal(projectName({}, "/work/repo"), "from-env");
  delete process.env.SOVARA_PROJECT;
  assert.equal(projectName({}, "/work/repo"), "repo");
});
