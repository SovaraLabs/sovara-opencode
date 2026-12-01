# Sovara for OpenCode and OpenWork

Sovara helps teams manage domain knowledge and put it to work in AI agents.
Capture business rules, expert guidance, and lessons from experience in a shared
knowledge base. Deliver relevant knowledge to agents as they work, review how
they use it, and improve it together.

Bring your team's domain knowledge into OpenCode and OpenWork and review agent sessions together
with Sovara.

Requires OpenCode 2.2 to 2.4, or the OpenWork desktop app.

## Getting started

1. [Install the Sovara CLI](https://docs.sovara-labs.com/get-started/installation) and sign in with
   `sovara login --url <your Sovara URL>`.
2. Add the plugin to `opencode.json` (OpenWork: `opencode.jsonc` in the workspace folder):

   ```json
   { "plugins": ["@sovara/opencode"] }
   ```

   Or install it for every OpenCode session on your machine with
   `opencode plugin add @sovara/opencode`.
3. Run `opencode service restart` (OpenWork: **Reload OpenCode config**), then send a message.
   In Sovara, open the project matching your folder name.
4. Under **Lessons**, create a lesson:
   - **Title:** Refund approval
   - **When to use:** When handling customer refund requests
   - **Content:** Refunds above CHF 500 require approval from the support team lead.

   Apply the lesson to production and [enable knowledge injection](https://docs.sovara-labs.com/sovaradb/auto-injection).
5. Ask how to handle a CHF 750 refund request. Open the recorded session in Sovara to see the
   lesson under **Lessons applied** on the model step.

## Using Sovara

Each OpenCode session is recorded as a trace: prompts, model requests and replies with token
counts, tool calls, and subagents as child traces. Relevant lessons are added to each model
request.

The plugin records to the server you signed in to with `sovara login`. To use another server or
an API key, set `SOVARA_SERVER_URL` and `SOVARA_API_KEY`, then run `opencode service restart`.
Your project defaults to the folder where OpenCode runs. To choose another name:

```json
{ "plugins": [{ "package": "@sovara/opencode", "options": { "projectName": "my-project" } }] }
```

If Sovara is unavailable, OpenCode keeps working and the next prompt tries again.

See the [OpenCode](https://docs.sovara-labs.com/integrations/opencode) and
[OpenWork](https://docs.sovara-labs.com/integrations/openwork) guides for details.

## Development

```sh
npm ci
npm run check      # typecheck, unit tests, build
npm run test:e2e   # real OpenCode against a real Sovara exec server, scripted model
npm run test:live  # the same with a real, paid model
```

Both need OpenCode 2 (`opencode` on `PATH` or `OPENCODE_BIN`) and a sovara checkout
(`SOVARA_SOURCE_DIR`, default `../../sovara`) with `uv sync` done and the development Postgres
running. `test:e2e` calls no paid model. `test:live` runs only with a provider key set, such as
`ANTHROPIC_API_KEY`; it uses `anthropic/claude-haiku-5-5` unless `SOVARA_LIVE_MODEL` names
another, and costs a few cents per run. Run it before a release and after changing how requests
or replies are recorded.

## License

MIT.
