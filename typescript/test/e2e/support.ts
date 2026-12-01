import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Shared setup for tests that run real OpenCode 2 with this plugin (`npm run build` first)
 * against a real Sovara exec server: sovara's `tests.integration_backend`, run from a sovara
 * checkout (SOVARA_SOURCE_DIR, or ../../sovara next to this repository) with `uv sync` done and
 * the dev Postgres up. It accepts any token and always returns the lesson "Prefer small diffs."
 * Set OPENCODE_BIN to choose the OpenCode binary.
 */
export const source = resolve(process.env.SOVARA_SOURCE_DIR ?? "../../sovara");
export const opencode = process.env.OPENCODE_BIN ?? "opencode";
const opencodeVersion = spawnSync(opencode, ["--version"], { encoding: "utf8" }).stdout ?? "";
export const available =
  existsSync(join(source, "tests", "integration_backend.py")) && /v?2\.\d+/.test(opencodeVersion);
export const plugin = resolve(import.meta.dirname, "../..");

/** Start the exec server and return its URL; `stop` ends it. */
export async function startBackend(): Promise<{ url: string; stop: () => Promise<void> }> {
  const python = join(source, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const backend: ChildProcess = spawn(python, ["-m", "tests.integration_backend"], {
    cwd: source,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const url = String((await once(backend.stdout!, "data"))[0]).trim();
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error("The integration backend did not start.");
  return {
    url,
    async stop() {
      if (backend.exitCode !== null) return;
      backend.kill();
      await once(backend, "exit");
    },
  };
}

/**
 * A workspace in a fresh home with the given files and `opencode.json`, and the environment
 * OpenCode runs with: its own home, so no user configuration or sign-in takes part.
 */
export function workspace(
  name: string,
  files: Record<string, string>,
  config: Record<string, unknown>,
  env: Record<string, string | undefined>,
) {
  const home = mkdtempSync(join(tmpdir(), "sovara-opencode-e2e-"));
  const dir = join(home, name);
  for (const [path, content] of Object.entries({ ...files, "opencode.json": JSON.stringify({ ...config, plugins: [plugin] }) })) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return {
    dir,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local/share"),
      XDG_STATE_HOME: join(home, ".local/state"),
      XDG_CACHE_HOME: join(home, ".cache"),
      ...env,
    },
  };
}

/** Run `opencode run` asynchronously, so this process can keep serving a local model. */
export async function runOpenCode(dir: string, env: Record<string, string | undefined>, prompt: string) {
  const run = spawn(opencode, ["run", "--standalone", "--auto", prompt], { cwd: dir, env });
  let stderr = "";
  run.stderr.on("data", (chunk) => (stderr += chunk));
  const [status] = await once(run, "exit");
  return { status: status as number | null, stderr };
}

/** The stored recording of the workspace's latest OpenCode session, and of its subagent if any. */
export async function latestRecording(url: string, dir: string, env: Record<string, string | undefined>) {
  const sessions = spawnSync(opencode, ["session", "list", "--standalone", "-n", "1", "--format", "json"], {
    cwd: dir,
    encoding: "utf8",
    env,
  });
  const [root] = JSON.parse(sessions.stdout) as { id: string }[];
  const recording = await (await fetch(`${url}/e2e/recordings/opencode:${root!.id}`)).json();
  const child = recording.steps.find((step: any) => step.step_type === "subtrace")?.child_trace_id;
  const subagent = child ? await (await fetch(`${url}/e2e/recordings/${child}`)).json() : undefined;
  return { recording, subagent };
}

/** Whether a lesson was applied to the step. */
export function lessonApplied(recording: any, step: any): boolean {
  return recording.lesson_retrievals.some((row: any) => row.step_uuid === step.step_uuid && row.applied_lessons.length);
}
