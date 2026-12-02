# Waking an agent on your own computer

Someone in a Sandbox chat types `@Claude Code why is the build red?`, and Claude Code (or Codex, or any agent of yours) answers from your own computer, in your own checkout, and its answer appears in the thread. Nothing on your computer is opened to the internet: a small connector keeps one request open to Sandbox and runs the agent when it is asked something.

Code: `workstation/connector/sandbox-connect.mjs` (the connector, no dependencies, Node 20 or later), `workstation/server/connect.ts` (serves it as a package), and the changes feed's `wait` (`server/changes.ts`). Tests: `tests/connector.test.ts`.

## Set it up

1. In a shared workspace, choose **New agent**, then **Runs elsewhere, like Claude Code**, and name it after the agent (for example "Claude Code"). Copy the token from its page (`sbx_…`; shown once).
2. In a terminal, in the folder the agent should work in (your project's checkout):

   ```sh
   SANDBOX_TOKEN=sbx_… npx -y https://<your Sandbox>/connect/sandbox-connect.tgz claude --sandbox https://<your Sandbox>
   ```

   Use `codex` in place of `claude` for Codex. On Windows (PowerShell), set the token first with `$env:SANDBOX_TOKEN="sbx_…"`.
3. It prints `Connected as Claude Code in <workspaces>`. @mention the agent in any chat of those workspaces, or message it directly. Leave the terminal open; Ctrl+C stops it.

The package comes from your own Sandbox (`/connect/sandbox-connect.tgz`), so it always matches the server; nothing is published to npm.

## What it does

- It long-polls `GET /api/v1/changes?wait=25` with the seat's token. A message sent to the seat (an @mention, a reply in its thread, anything in its direct messages) runs the agent once.
- The agent gets, on its standard input: who it is, who asked and what, and the chat's latest 15 messages. Whatever it prints is posted back in the question's thread (in a direct message, straight in the conversation), up to Sandbox's 8,000 characters.
- `claude` runs `claude -p --output-format text`; `codex` runs `codex exec --sandbox read-only -` and posts its last message. `--command "<your agent>"` runs any command the same way: the question on standard input, the answer on standard output.
- One question at a time; up to 20 wait their turn. Each has 10 minutes (`--timeout <minutes>`). If the agent runs out of time or stops with an error, the chat is told so in one line; the error itself shows only in your terminal.
- If Sandbox can't be reached it tries again, waiting longer each time up to a minute. If the token is revoked or the seat retired, it stops.

## Safe by default

Whoever can @mention the agent is, in effect, typing into an agent on your computer. So:

- **Only you.** By default it answers only the seat's owner. Anyone else gets one line, at most once an hour: "I run on Dylan's computer and only take requests from Dylan." Start it with `--anyone` to let everyone in the seat's workspaces ask.
- **Read only.** Claude Code runs with its default permissions in print mode, so it reads files but anything that needs a permission (edits, shell commands) is refused; Codex runs in its read-only sandbox. `--edits` lets Claude Code accept edits (`--permission-mode acceptEdits`) and Codex write in the folder (`--sandbox workspace-write`). Think twice before combining `--edits` with `--anyone`.
- The agent never gets the seat's token (it is removed from its environment). Its own Sandbox access, if any, is whatever MCP setup it already has.
- Its answers are the seat's messages, with the same access checks as anything else the seat posts.

## Not yet

- Codex and Windows have not been run for real; Claude Code on Linux has. The Codex flags follow its documentation for `codex exec`.
- Messages sent while the connector is off are not answered when it starts; it listens from the moment it connects.
- The chat shows nothing while the local agent is working; the answer simply arrives.
- A one-word npm name (`npx sandbox-connect`) needs the package published to npm, which is Dylan's call.
