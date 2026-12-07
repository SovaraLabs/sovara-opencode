/**
 * Record one OpenCode session in Sovara.
 *
 * Each OpenCode execution (the work after a prompt, until the session goes idle) is one
 * recording on the session's trace, and each prompt starts a turn in it when it reaches the
 * model. Model steps start in the `context` hook, with lessons, and tool steps in the tool hooks;
 * these run in order with the session. A model step's reply and token counts arrive later on the
 * event stream, matched by the assistant message OpenCode creates for the request. A turn ends
 * with its last text reply as its output once no reply of its own is still to come.
 */
import {
  closeRecording,
  endTurn,
  exportRecording,
  getTraceId,
  openRecording,
  resumeRecording,
  SovaraClient,
  startStep,
  startTurn,
  type Call,
  type ContentBlock,
  type ErrorInfo,
  type Execution,
  type JsonObject,
  type Message,
  type Step,
} from "@sovara/sdk";
import { jsonValue, reportInBackground, withShortRetries } from "@sovara/sdk/integration";
import { conversation, text, usage, type ModelRequest } from "./convert.js";

type Tokens = Parameters<typeof usage>[0];
/** Where to record; omitted values come from the environment or `sovara login`. */
export type Connection = { url?: string; agentToken?: string; fetch?: typeof globalThis.fetch };
/** How a model step ended, from OpenCode's step events. */
export type ModelOutcome = { finish: string; tokens: Tokens } | { error: ErrorInfo; tokens?: Tokens };

/** A turn of a recording and the answer it ends with. */
class Turn {
  /** The latest text reply and the model step that produced it. */
  output?: { text: string; step: Step };
  /** This turn's model steps whose reply has not arrived. */
  replies = 0;
  /** Set when no more steps join the turn: the next turn started or the recording closes. */
  done = false;
  ended = false;

  /** A secret, never shown or logged. */
  constructor(readonly handle: string) {}
}

/** A model step, with the reply content gathered from the event stream. */
interface ModelStep {
  step: Step;
  turn: Turn;
  execution?: Execution;
  /** When its request was prepared, in epoch milliseconds. */
  preparedAt: number;
  content: ContentBlock[];
  /** Names of the tools the reply calls, by call ID; their call events carry none. */
  toolNames: Map<string, string>;
}

/**
 * One execution's recording and the steps still open in it. Step reports and turn ends are sent
 * in the background, in order; closing the recording waits for them.
 */
class Recording {
  /** The latest prompt and reply, written to the trace when the recording closes. */
  latest: { input?: string; output?: string } = {};
  /** Model steps whose request was prepared but not yet sent, oldest first. */
  readonly prepared: ModelStep[] = [];
  /** Sent model steps by OpenCode's assistant message ID. */
  readonly models = new Map<string, ModelStep>();
  readonly tools = new Map<string, Step>();
  /** Every turn started in this recording, the current one last. */
  readonly turns: Turn[] = [];

  /** A secret, never shown or logged; each turn starts from it. */
  constructor(readonly recordingHandle: string) {}

  /** The handle new steps and subagents join: the current turn's. */
  get turnHandle(): string {
    return this.turns.at(-1)?.handle ?? this.recordingHandle;
  }

  get awaitingReplies(): boolean {
    return this.prepared.length > 0 || this.models.size > 0;
  }
}

export class SessionRecorder {
  /** The recording new turns and steps join. */
  private current?: Recording;
  /**
   * One entry per execution that went idle, until OpenCode reports its end; undefined when that
   * execution was not recorded.
   */
  private ending: (Recording | undefined)[] = [];
  /** Prompts submitted and not yet sent to the model, by OpenCode message ID. */
  private readonly prompts = new Map<string, string>();
  /** Set when Sovara failed during this execution, so OpenCode does not wait on it again. */
  private paused = false;

  constructor(
    readonly sessionID: string,
    readonly projectName: string,
    /** The handle of the parent session's turn, for a subagent; resolved on first use. */
    private readonly parent: () => Promise<string | undefined>,
    private readonly connection: Connection = {},
  ) {}

  private get recordings(): Recording[] {
    return [...this.ending, this.current].filter((recording) => recording !== undefined);
  }

  /** The latest turn's handle, under which a subagent's trace is recorded. */
  get handle(): string | undefined {
    return this.recordings.at(-1)?.turnHandle;
  }

  get awaitingReplies(): boolean {
    return this.recordings.some((recording) => recording.awaitingReplies);
  }

  /** Whether nothing is open or waiting, so the recorder can be dropped. */
  get settled(): boolean {
    return !this.current && !this.ending.length && !this.prompts.size;
  }

  private resume<T>(handle: string, fn: () => Promise<T>): Promise<T> {
    return withShortRetries(() => resumeRecording(handle, fn, { fetch: this.connection.fetch }));
  }

  private model(assistantMessageID: string): { recording: Recording; model: ModelStep } | undefined {
    for (const recording of this.recordings) {
      const model = recording.models.get(assistantMessageID);
      if (model) return { recording, model };
    }
    return undefined;
  }

  /** Remember a submitted prompt; its turn starts when it reaches the model. */
  submit(messageID: string, prompt: string): void {
    this.prompts.set(messageID, prompt);
    this.paused = false;
  }

  private async open(): Promise<Recording> {
    const parent = await this.parent();
    const handle = await withShortRetries(() =>
      parent
        ? openRecording({ parent, name: "OpenCode subagent", fetch: this.connection.fetch })
        : openRecording({
            projectName: this.projectName,
            name: "OpenCode session",
            traceId: `opencode:${this.sessionID}`,
            ...this.connection,
          }),
    );
    return new Recording(handle);
  }

  /**
   * End a turn with its answer once no more steps join it and its replies have arrived. Sent in
   * the background after the turn's step reports.
   */
  private async endTurn(turn: Turn): Promise<void> {
    if (!turn.done || turn.replies > 0 || turn.ended) return;
    turn.ended = true;
    const { text, step } = turn.output ?? {};
    await this.resume(turn.handle, () => endTurn(text, { step }));
  }

  /** The current recording, with a turn for each submitted prompt this request delivers. */
  private async turn(request: ModelRequest): Promise<Recording> {
    const delivered: string[] = [];
    for (const { id } of request.messages) {
      const prompt = id === undefined ? undefined : this.prompts.get(id);
      if (prompt === undefined) continue;
      this.prompts.delete(id!);
      delivered.push(prompt);
    }
    const opened = !this.current;
    const recording = (this.current ??= await this.open());
    // Work without a prompt, such as a subagent's result arriving, is a turn without input.
    const inputs = delivered.length ? delivered : opened ? [undefined] : [];
    for (const input of inputs) {
      if (input !== undefined) recording.latest.input = input;
      const previous = recording.turns.at(-1);
      if (previous) {
        previous.done = true;
        await this.endTurn(previous);
      }
      const handle = await this.resume(recording.recordingHandle, async () => {
        await startTurn(input);
        return exportRecording()!;
      });
      recording.turns.push(new Turn(handle));
    }
    return recording;
  }

  /**
   * Start the model step for a request about to be sent, with the lessons Sovara selects for
   * it, and add those lessons to the request as a final user message. After a failure, the rest
   * of the execution runs unrecorded; the next prompt tries again.
   */
  async prepare(request: ModelRequest): Promise<void> {
    if (this.paused) return;
    try {
      const recording = await this.turn(request);
      const input = conversation(request);
      const call: Call = {
        kind: "llm",
        provider: request.model.providerID,
        model: request.model.id,
        input,
        metadata: { opencode_session_id: this.sessionID, agent: request.agent },
      };
      const preparedAt = Date.now();
      const turn = recording.turns.at(-1)!;
      const step = await this.resume(turn.handle, () => startStep(call, { lessons: true }));
      const model: ModelStep = { step, turn, preparedAt, content: [], toolNames: new Map() };
      turn.replies += 1;
      recording.prepared.push(model);
      const lessons = step.lessonContext;
      if (!lessons?.text) return;
      const message = { role: "user", content: [{ type: "text", text: lessons.text }] } satisfies Message;
      request.messages.push(message);
      model.execution = { input: { ...input, messages: [...input.messages, message] }, injected_retrieval_id: lessons.retrieval_id };
    } catch (error) {
      this.paused = true;
      throw error;
    }
  }

  /**
   * OpenCode sent a request at `sentAt` (epoch milliseconds); its reply is this assistant
   * message. The request is the latest one prepared by then: earlier ones were never sent, as
   * when a request too large for the model is compacted first.
   */
  async dispatched(assistantMessageID: string, sentAt: number): Promise<void> {
    for (const recording of this.recordings) {
      const index = recording.prepared.findLastIndex((model) => model.preparedAt <= sentAt);
      if (index < 0) continue;
      const unsent = recording.prepared.splice(0, index);
      recording.models.set(assistantMessageID, recording.prepared.shift()!);
      for (const model of unsent) {
        reportInBackground(model.step, "cancel", ["NotSent"]);
        model.turn.replies -= 1;
      }
      await Promise.all(unsent.map((model) => this.endTurn(model.turn)));
      return;
    }
  }

  /** Content of a reply as it completes: text, reasoning or a tool call. */
  replied(assistantMessageID: string, part: ContentBlock): void {
    this.model(assistantMessageID)?.model.content.push(part);
  }

  /** A tool call in a reply started; its name arrives only here. */
  toolNamed(assistantMessageID: string, callID: string, name: string): void {
    this.model(assistantMessageID)?.model.toolNames.set(callID, name);
  }

  /** A tool call in a reply is complete. */
  toolCalled(assistantMessageID: string, callID: string, input: unknown): void {
    const found = this.model(assistantMessageID);
    found?.model.content.push({
      type: "tool_call",
      call_id: callID,
      name: found.model.toolNames.get(callID) ?? "tool",
      arguments: jsonValue(input),
    });
  }

  /**
   * The reply to a model request ended, or the request failed (also before a retry). The latest
   * text reply is its turn's answer.
   */
  async settle(assistantMessageID: string, outcome: ModelOutcome): Promise<void> {
    const found = this.model(assistantMessageID);
    if (!found) return;
    const { recording, model } = found;
    recording.models.delete(assistantMessageID);
    model.turn.replies -= 1;
    const output = {
      message: { role: "assistant" as const, content: model.content },
      ...("finish" in outcome ? { stop_reason: outcome.finish } : {}),
      ...(outcome.tokens ? { usage: usage(outcome.tokens) } : {}),
    };
    if ("error" in outcome) {
      reportInBackground(model.step, "fail", [outcome.error, { output, execution: model.execution }]);
    } else {
      const reply = text(model.content);
      if (reply) {
        recording.latest.output = reply;
        if (!model.turn.ended) model.turn.output = { text: reply, step: model.step };
      }
      reportInBackground(model.step, "finish", [output, { execution: model.execution }]);
    }
    // Sent after the report, so the turn ends once its last step has.
    await this.endTurn(model.turn);
  }

  async toolStarted(id: string, name: string, input: unknown): Promise<void> {
    const recording = this.current;
    if (!recording || this.paused) return;
    const args = jsonValue(input);
    const call: Call = {
      kind: "tool",
      name,
      call_id: id,
      arguments: args && typeof args === "object" && !Array.isArray(args) ? (args as JsonObject) : { input: args },
    };
    try {
      recording.tools.set(id, await this.resume(recording.turnHandle, () => startStep(call)));
    } catch (error) {
      this.paused = true;
      throw error;
    }
  }

  async toolEnded(id: string, outcome: { output: unknown } | { error: ErrorInfo }): Promise<void> {
    const recording = this.current;
    const step = recording?.tools.get(id);
    if (!recording || !step) return;
    recording.tools.delete(id);
    if ("error" in outcome) reportInBackground(step, "fail", [outcome.error]);
    else reportInBackground(step, "finish", [jsonValue(outcome.output)]);
  }

  /**
   * The session is about to go idle. Its replies may still be on the event stream, so the
   * recording stays open until OpenCode reports that the execution ended; the next execution
   * starts a recording of its own.
   */
  idle(): void {
    this.ending.push(this.current);
    this.current = undefined;
    this.paused = false;
  }

  /**
   * OpenCode reported that an execution ended: close the recordings it went idle with. An idle
   * hook may admit more input into the same execution, so one execution can go idle several
   * times; later idles whose replies all arrived belong to it too, while a later execution's
   * replies still follow this event. A failed or interrupted execution ends without going idle
   * again, so its current recording closes as well.
   */
  async executionEnded(reason: string, wentIdle: boolean): Promise<void> {
    const closing: (Recording | undefined)[] = [this.ending.shift()];
    const waiting: (Recording | undefined)[] = [];
    for (const recording of this.ending) (recording?.awaitingReplies ? waiting : closing).push(recording);
    this.ending = waiting;
    if (!wentIdle) {
      closing.push(this.current);
      this.current = undefined;
    }
    this.paused = false;
    await Promise.all(closing.flatMap((recording) => (recording ? [this.close(recording, reason)] : [])));
  }

  /** Close every recording, as when OpenCode unloads the plugin. */
  async closeAll(reason: string): Promise<void> {
    const recordings = this.recordings;
    this.ending = [];
    this.current = undefined;
    await Promise.all(recordings.map((recording) => this.close(recording, reason)));
  }

  /**
   * Cancel pending steps, end the recording's turns, write the trace's latest input and output,
   * and close the recording.
   */
  private async close(recording: Recording, reason: string): Promise<void> {
    const pending = [
      ...recording.prepared.map((model) => model.step),
      ...[...recording.models.values()].map((model) => model.step),
      ...recording.tools.values(),
    ];
    for (const step of pending) reportInBackground(step, "cancel", [reason]);
    try {
      await Promise.all(
        recording.turns.map((turn) => {
          turn.done = true;
          turn.replies = 0;
          return this.endTurn(turn);
        }),
      );
      // Only what this recording produced; the trace keeps earlier values otherwise.
      const { input: traceInput, output: traceOutput } = recording.latest;
      if (traceInput !== undefined || traceOutput !== undefined)
        await this.resume(recording.recordingHandle, () =>
          new SovaraClient({ projectName: this.projectName, ...this.connection }).log({
            traceId: getTraceId()!,
            traceInput,
            traceOutput,
          }),
        );
    } finally {
      // Waits for the step reports and turn ends still being sent.
      await withShortRetries(() => closeRecording(recording.recordingHandle, { fetch: this.connection.fetch }));
    }
  }
}
