/**
 * Sovara plugin for OpenCode 2 and OpenWork: records each session as a trace and adds the
 * lessons Sovara selects to every model request.
 *
 * A failure in Sovara never fails OpenCode's work: errors are logged by type only and the
 * session continues unrecorded until the next prompt.
 */
import { basename } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { SessionRecorder, type Connection } from "./recorder.js";

type Context = Parameters<Plugin.Plugin["setup"]>[0];

/** How long unloading waits for replies still on the event stream, then for event work. */
const DISPOSE_WAIT_MS = 2_000;

/** Execution events that end a recording, with the reason pending steps are cancelled. */
const ENDINGS = {
  "session.execution.succeeded": "Completed",
  "session.execution.failed": "Failed",
  "session.execution.interrupted": "Interrupted",
} as const;

/** The events the plugin reads; OpenCode sends no others. */
const EVENTS = [
  "session.step.started",
  "session.text.ended",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.step.ended",
  "session.step.failed",
  "session.retry.scheduled",
  "session.deleted",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const;

/** The project from plugin options, `SOVARA_PROJECT`, or the directory OpenCode runs in. */
export function projectName(options: Record<string, unknown>, directory: string): string {
  const configured = typeof options.projectName === "string" ? options.projectName.trim() : "";
  return configured || process.env.SOVARA_PROJECT?.trim() || basename(directory) || "opencode";
}

function logFailure(event: string, error: unknown): void {
  const type = error instanceof Error ? error.name : typeof error;
  console.error(`[sovara] OpenCode plugin failed event=${event} error_type=${type}`);
}

/** Run work for a hook or event; a failure is logged and never reaches OpenCode. */
async function guarded(event: string, work: () => Promise<void> | void): Promise<void> {
  try {
    await work();
  } catch (error) {
    logFailure(event, error);
  }
}

export function createPlugin(connection: Connection = {}): Plugin.Plugin {
  return {
    id: "sovara",
    async setup(ctx: Context) {
      const project = projectName(ctx.options, ctx.location.directory);
      const sessions = new Map<string, SessionRecorder>();
      const session = (sessionID: string): SessionRecorder => {
        let recorder = sessions.get(sessionID);
        if (!recorder) {
          const parent = async () => {
            const info = await ctx.session.get({ sessionID: sessionID as never });
            return info.parentID ? sessions.get(info.parentID)?.handle : undefined;
          };
          recorder = new SessionRecorder(sessionID, project, parent, connection);
          sessions.set(sessionID, recorder);
        }
        return recorder;
      };

      await ctx.session.hook("prompt", (event) => {
        session(event.sessionID).submit(event.messageID, event.prompt.text);
      });
      await ctx.session.hook("context", (event) =>
        guarded("context", () => session(event.sessionID).prepare(event)),
      );
      await ctx.session.hook("experimental.idle", (event) => {
        sessions.get(event.sessionID)?.idle();
      });
      await ctx.tool.hook("execute.before", (event) =>
        guarded("tool", () => session(event.sessionID).toolStarted(event.id, event.tool, event.input)),
      );
      await ctx.tool.hook("execute.after", (event) =>
        guarded("tool", () =>
          session(event.sessionID).toolEnded(
            event.id,
            event.status === "completed"
              ? { output: event.result.output ?? event.result.content ?? null }
              : { error: { type: "ToolError", message: event.error.message } },
          ),
        ),
      );

      const listening = new AbortController();
      const handle = (event: { type: (typeof EVENTS)[number]; data: any }): Promise<void> | void => {
        const recorder = sessions.get(event.data.sessionID);
        if (!recorder) return;
        const message: string = event.data.assistantMessageID;
        switch (event.type) {
          case "session.step.started":
            recorder.dispatched(message, event.data.started);
            break;
          case "session.text.ended":
            recorder.replied(message, { type: "text", text: event.data.text });
            break;
          case "session.reasoning.ended":
            recorder.replied(message, { type: "reasoning", text: event.data.text });
            break;
          case "session.tool.input.started":
            recorder.toolNamed(message, event.data.id, event.data.name);
            break;
          case "session.tool.called":
            recorder.toolCalled(message, event.data.id, event.data.input);
            break;
          case "session.step.ended":
            recorder.settle(message, { finish: event.data.finish, tokens: event.data.tokens });
            break;
          // A retried request reuses its assistant message: the failed attempt ends here.
          case "session.retry.scheduled":
          case "session.step.failed":
            recorder.settle(message, {
              error: { type: event.data.error.type, message: event.data.error.message },
              tokens: event.data.tokens,
            });
            break;
          case "session.deleted":
            sessions.delete(event.data.sessionID);
            return recorder.closeAll("SessionDeleted");
          case "session.execution.succeeded":
          case "session.execution.failed":
          case "session.execution.interrupted": {
            const ending = recorder.executionEnded(ENDINGS[event.type], event.type === "session.execution.succeeded");
            if (recorder.settled) sessions.delete(event.data.sessionID);
            return ending;
          }
        }
      };
      // Event work in flight, such as closing a recording, which unloading lets finish.
      const inFlight = new Set<Promise<void>>();
      void (async () => {
        for await (const event of ctx.event.subscribe({ types: EVENTS, signal: listening.signal })) {
          // Not awaited: Sovara requests never hold up the stream that pairs replies with steps.
          const work = guarded(event.type, () => handle(event)).finally(() => inFlight.delete(work));
          inFlight.add(work);
        }
      })().catch((error) => {
        if (!listening.signal.aborted) logFailure("subscribe", error);
      });

      return async () => {
        // Replies already sent may still be on their way through the event stream.
        const deadline = Date.now() + DISPOSE_WAIT_MS;
        while ([...sessions.values()].some((recorder) => recorder.awaitingReplies) && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 50));
        listening.abort();
        // OpenCode may exit once this returns, so recordings that ended executions are still
        // closing must finish first, within a bound.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settled = Promise.allSettled([...inFlight]);
        const timeout = new Promise((resolve) => (timer = setTimeout(resolve, DISPOSE_WAIT_MS)));
        await Promise.all([
          Promise.race([settled, timeout]).finally(() => clearTimeout(timer)),
          ...[...sessions.values()].map((recorder) => guarded("dispose", () => recorder.closeAll("SessionClosed"))),
        ]);
      };
    },
  };
}

export default createPlugin();
