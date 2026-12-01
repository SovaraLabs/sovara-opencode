import { createPlugin } from "../src/index.js";

type Handler = (event: any) => unknown;

/**
 * The parts of the OpenCode 2 plugin host the Sovara plugin uses: session and tool hooks,
 * which OpenCode awaits in order, and an event stream it delivers later.
 */
export async function fakeHost(
  url: string,
  options: { projectName?: string; parents?: Record<string, string> } = {},
) {
  const hooks = new Map<string, Handler>();
  const queue: any[] = [];
  let wake: (() => void) | undefined;
  let delivered = 0;
  const ctx = {
    options: options.projectName ? { projectName: options.projectName } : {},
    location: { directory: "/work/demo-repo" },
    session: {
      hook: async (name: string, handler: Handler) => void hooks.set(`session.${name}`, handler),
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: options.parents?.[sessionID] }),
    },
    tool: { hook: async (name: string, handler: Handler) => void hooks.set(`tool.${name}`, handler) },
    event: {
      async *subscribe(options: { types: string[]; signal: AbortSignal }) {
        while (true) {
          while (queue.length) {
            if (options.signal.aborted) return;
            const event = queue.shift();
            if (options.types.includes(event.type)) yield event;
            delivered += 1;
          }
          await new Promise<void>((resolve) => (wake = resolve));
        }
      },
    },
  };
  const cleanup = await createPlugin({ url, agentToken: "agent-secret" }).setup(ctx as never);
  let emitted = 0;
  const host = {
    /** Run a hook as OpenCode does, returning the (possibly edited) event. */
    async hook<T extends object>(name: string, event: T): Promise<T> {
      await hooks.get(name)!(event);
      return event;
    },
    /** Queue events and wait until the plugin has handled them. */
    async emit(...events: { type: string; data: Record<string, unknown> }[]): Promise<void> {
      queue.push(...events);
      emitted += events.length;
      wake?.();
      while (delivered < emitted) await new Promise((resolve) => setTimeout(resolve, 5));
      // The last event's handler runs after it is yielded.
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    dispose: async () => (cleanup as () => Promise<void>)(),
    /** One prompt answered by one model request, with lessons when the server has them. */
    async turn(sessionID: string, prompt: string, message = "msg_1", reply = "Done.") {
      await host.hook("session.prompt", { sessionID, messageID: `user:${prompt}`, prompt: { text: prompt } });
      const request = await host.hook("session.context", contextEvent(sessionID, prompt));
      await host.emit(
        { type: "session.step.started", data: { sessionID, assistantMessageID: message, started: Date.now() } },
        { type: "session.text.ended", data: { sessionID, assistantMessageID: message, text: reply } },
        { type: "session.step.ended", data: { sessionID, assistantMessageID: message, finish: "stop", tokens } },
      );
      return request;
    },
  };
  return host;
}

export const tokens = { input: 12, output: 7, reasoning: 3, cache: { read: 2, write: 1 } };

export function contextEvent(sessionID: string, prompt: string) {
  return {
    sessionID,
    agent: "build",
    model: { id: "claude-sonnet-5-5", providerID: "anthropic" },
    system: [{ type: "text", text: "You are OpenCode." }],
    messages: [{ id: `user:${prompt}`, role: "user", content: [{ type: "text", text: prompt }] }],
    options: {},
    tools: { read: { description: "Read a file", input: { type: "object", properties: { path: { type: "string" } } } } },
  };
}
