# Changelog

## Unreleased

- Allow every OpenCode 2 release from 2.2.6. Tested up to 2.6.7.

## 0.1.0

- End each prompt's turn with the agent's answer and the model step that produced it, so Sovara
  can evaluate every turn. The trace's input and output still show the latest prompt and reply.
- Require `@sovara/sdk` 0.13.
- Record OpenCode 2 and OpenWork sessions in Sovara: each prompt is a turn on the session's trace,
  with model requests and replies (including token counts), tool calls, and subagents as child
  traces. A retried model request records its failed attempt with the error.
- Add the lessons Sovara selects to each model request and record them on its step.
- Use the server and sign-in from `sovara login`, or `SOVARA_SERVER_URL` and `SOVARA_API_KEY`.
  The project defaults to the folder OpenCode runs in; set `projectName` in the plugin options or
  `SOVARA_PROJECT` to choose another.
- If Sovara fails, OpenCode keeps working: the rest of that prompt's work runs unrecorded and the
  next prompt tries again.
