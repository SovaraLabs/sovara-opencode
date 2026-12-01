import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "vitest";
import { available, latestRecording, lessonApplied, runOpenCode, startBackend, workspace } from "../e2e/support.js";

/**
 * Real OpenCode 2 with a real, paid model, against a real Sovara exec server (see
 * ../e2e/support.ts). It costs a few cents per run, so it runs only through `npm run test:live`
 * with the provider's key set, for example ANTHROPIC_API_KEY. SOVARA_LIVE_MODEL picks the model
 * (default anthropic/claude-haiku-5-5).
 *
 * The agent fixes a real bug in a small project and uses a subagent. This checks what a scripted
 * model can't: that the provider accepts requests with the lessons appended, and that real
 * replies, token usage, tool calls and subagents are recorded.
 */
const model = process.env.SOVARA_LIVE_MODEL ?? "anthropic/claude-haiku-5-5";
const providerKeys = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"];
const live = process.env.SOVARA_LIVE === "1" && providerKeys.some((name) => process.env[name]);

const project = {
  "loan_calc/__init__.py": "from .payments import monthly_payment\n",
  "loan_calc/payments.py": [
    "def monthly_payment(principal: float, annual_rate: float, years: int) -> float:",
    '    """Fixed monthly payment of an annuity loan. annual_rate is a percentage, e.g. 2.1."""',
    "    months = years * 12",
    "    rate = annual_rate / 12",
    "    if rate == 0:",
    "        return principal / months",
    "    return principal * rate / (1 - (1 + rate) ** -months)",
    "",
  ].join("\n"),
  "test_payments.py": [
    "import unittest",
    "",
    "from loan_calc import monthly_payment",
    "",
    "",
    "class PaymentTest(unittest.TestCase):",
    "    def test_bank_quote(self):",
    "        self.assertAlmostEqual(monthly_payment(250_000, 2.1, 25), 1071.85, places=2)",
    "",
    "    def test_zero_rate(self):",
    "        self.assertAlmostEqual(monthly_payment(120_000, 0, 10), 1000)",
    "",
    "",
    'if __name__ == "__main__":',
    "    unittest.main()",
    "",
  ].join("\n"),
};

test.skipIf(!available || !live)(
  `OpenCode with ${model} records a real session with lessons, tools and a subagent`,
  { timeout: 600_000 },
  async () => {
    const backend = await startBackend();
    try {
      const keys = Object.fromEntries(providerKeys.map((name) => [name, process.env[name]]));
      const { dir, env } = workspace("loan-calc", project, { model }, {
        ...keys,
        SOVARA_SERVER_URL: backend.url,
        SOVARA_AGENT_TOKEN: "live-test",
      });
      const { status, stderr } = await runOpenCode(
        dir,
        env,
        "The tests in test_payments.py fail. Use a subagent to review loan_calc/payments.py, then fix " +
          "the bug and run `python3 -m unittest` to confirm.",
      );
      assert.equal(status, 0, stderr);
      assert.doesNotMatch(stderr, /\[sovara\]/);
      // The agent did the work: the provider answered every request, lessons included.
      const tests = spawnSync("python3", ["-m", "unittest", "-q"], { cwd: dir, encoding: "utf8" });
      assert.equal(tests.status, 0, tests.stderr);

      const { recording, subagent } = await latestRecording(backend.url, dir, env);
      assert.ok(subagent, "the agent did not use a subagent");
      for (const trace of [recording, subagent]) {
        const models = trace.steps.filter((step: any) => step.step_type === "llm_call");
        assert.ok(models.length >= 2);
        for (const step of models) {
          assert.equal(step.status, "success", step.error_json);
          assert.ok(step.output_tokens > 0);
          assert.ok(lessonApplied(trace, step), "a model step was recorded without its lesson");
        }
        const tools = trace.steps.filter((step: any) => step.step_type === "tool_call");
        assert.ok(tools.length >= 1);
        // A real tool may fail; none may be left unfinished.
        assert.ok(tools.every((step: any) => ["success", "error"].includes(step.status)), JSON.stringify(tools.map((step: any) => step.status)));
        assert.ok(trace.recordings.every((row: any) => row.status === "completed"), JSON.stringify(trace.recordings));
      }
    } finally {
      await backend.stop();
    }
  },
);
