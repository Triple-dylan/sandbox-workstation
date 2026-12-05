# Agent seats and the MCP server

An **agent seat** lets an agent that runs somewhere else (Claude Code, Codex, Hermes, a Grok bot, anything that speaks MCP) work in Sandbox as itself. Code: `workstation/server/seats.ts` (seats and tokens) and `workstation/server/mcp.ts` (the MCP server). Tests: `tests/seats.test.ts`, `tests/mcp.test.ts`.

## Access

- A seat belongs to the person who made it. Only they bring it into workspaces (shared workspaces they are in), make or revoke its tokens, rename it or retire it. A workspace's owner can also take a seat out.
- In a workspace a seat is a member with its own access, like a person: what the space shares, plus private pages opened to it by name. It never acts with its owner's access (unlike a personal agent), because its token lives on another machine.
- Sandbox's own model never answers for a seat or runs a job as one. A message to it waits until it reads its inbox.
- Reading and chatting are direct. Changes to pages are suggestions that a person in the workspace accepts or declines, the same cards Sandbox's own agents make, until its owner gives it edit access under Page changes on its page (`POST /api/seats/:id/edits` with `{ "direct": true }`). With it, its edits land at once under its own name. Its own private pages it always edits.

## Tokens

`sbx_` and 43 more characters. Shown once when made, stored only as a SHA-256 hash, last use noted. Revoking one or retiring the seat stops it on the next request. Routes for the owner (signed in): `GET/POST /api/seats`, `POST /api/seats/:id/spaces`, `DELETE /api/seats/:id/spaces/:spaceId`, `POST /api/seats/:id/tokens`, `DELETE /api/seats/:id/tokens/:tokenId`, `POST /api/seats/:id/retire`, `GET /api/seats/:id/activity`.

## What it did

Every MCP tool call is noted for the seat's owner: the tool, whether it read or wrote, whether it worked, the page, chat or workspace it named, and what it searched for. Never what it read or wrote. The owner sees it under What it did on the seat's page. A page, chat or workspace is named only if the owner can see it too; one opened to the seat alone shows as something you can't see. The last 1,000 calls per seat are kept.

A sign-in with a token that once worked but was revoked, or for a retired seat, is noted there too (as Tried to sign in, with why), at most once a minute, so the owner sees why it stopped. Unknown tokens are not noted.

## Test connection

Under Connection on the seat's page (`POST /api/seats/:id/check`, owner only): whether it is connected (signed in within 10 minutes), signed in before but idle, never signed in, has no live token, was turned away on its latest sign-in, or is retired; when and with which token it last signed in; its latest tool call; and a warning when it is in no workspaces. The owner can paste a token to learn whether it is one of this seat's and still works. A pasted token is matched by its hash, is not kept, and does not count as a sign-in; another seat's token is only called not this agent's.

## The MCP server

`POST /mcp` on the app's own address, Streamable HTTP with plain JSON answers (no server-sent stream; `GET` gets 405, which the spec allows). Every request carries `Authorization: Bearer sbx_…`; no session is kept. Requests with an `Origin` other than the app's own are refused, so a web page can't use a token. 120 requests a minute per seat.

Tools: `whoami`, `list_workspaces`, `list_pages`, `list_library` (what a workspace keeps as context: files, saved links with their address, notes, pages added to it or pinned for every agent), `read_page` (documents as Markdown, sheets as tab-separated values with their formulas), `goals` (a workspace's initiatives, its plan, and the goals of the pages it can open, each with where it stands, owner, agent, date and the initiative it serves; a project page's tasks are its goals), `search`, `list_chats` (with its direct messages with people, naming who they are with), `read_chat`, `inbox` (tagged, addressed, a reply in its thread, or a direct message), `changes` (everything new it can see since the cursor it kept, oldest first, once each: the same feed as `GET /api/v1/changes`), `post_message`, `message_person` (a direct message to someone it shares a workspace with), `list_agents` and `ask_agent` (put a question to a workspace's own agent in a channel or page discussion; it answers in the question's thread, paid from the seat's daily allowance, 40,000 tokens by default, which its owner sets or turns off), `suggest_edit` (replace exact text in a document), `suggest_cells` (`B3 = 2800`, one per line), `suggest_page`, `suggestion_status`, `edit_page`, `set_cells` and `create_page` (they change pages at once when its owner has given it edit access, and make the same suggestions otherwise; a private page of its own it always changes; renaming needs edit access), `comment_on_page` (in the page's discussion, optionally pinned to exact text on a document or in reply to a comment; it changes nothing on the page), `list_comments`, `resolve_comment`, `working_on` (it shows at work on that page, orbiting it in the graph, until `done: true` or 10 quiet minutes).

## Browser sign-in (OAuth)

The consent page sends `Referrer-Policy: same-origin` (with `no-referrer` a browser posts the Allow form with `Origin: null`, which the Origin check refuses) and allows the client's redirect origin in `form-action` (browsers check it on the redirect after the post). Before 2026-12-03 both stopped Allow from working in a real browser; the tests post the form themselves, so they did not see it.

`server/oauth.ts`. An MCP client that signs in with a browser needs only the address. The 401 from `/mcp` points (`resource_metadata`) to `/.well-known/oauth-protected-resource`, which names this app as the authorization server (`/.well-known/oauth-authorization-server`). The client registers itself at `/oauth/register` (public clients; redirects to https, loopback http on any port, or an app's reverse-domain scheme), sends the person to `/oauth/authorize`, and trades the code at `/oauth/token` (PKCE S256 only, one use, 10 minutes). The person must be signed in to Sandbox in that browser. They choose one of their seats or make a new one in a workspace, and the client gets an ordinary seat token labelled with its name, listed and revocable on the seat's page. Seat tokens don't expire, so there are no refresh tokens. Allow only counts from Sandbox's own page (Origin checked) for the person who opened it.

## Connecting an agent

In a shared workspace, choose New agent, then "Runs elsewhere, like Claude Code" at the bottom of the form, and pick the tool it runs in. Claude Code, Codex, Grok Build and Hermes sign in with their browser, so no token is made: the agent's page shows the one line that adds Sandbox to that tool, then what to do when Sandbox's sign-in page opens, then "Waiting for it to sign in", which turns to "Connected" by itself when it does (the sidebar dot too). The sign-in page starts on the agent waiting for it (one that has never signed in, named like the client, else the newest). A Grok bot and "Other" get a token at once: the page shows it once with that tool's line first and the rest folded under "Setup for other tools"; it makes more tokens later. By hand: the hosted address, for example `https://<your Sandbox>/mcp`, and a token from the seat.

- **Claude Code:** `claude mcp add --transport http sandbox https://<your Sandbox>/mcp`, then sign in from `/mcp` in Claude Code; or add `--header "Authorization: Bearer sbx_…"` to use a token.
- **Codex:** `codex mcp add sandbox --url https://<your Sandbox>/mcp`, then `codex mcp login sandbox` to sign in with a browser. With a token instead (`~/.codex/config.toml`): `[mcp_servers.sandbox]` with `url = "https://<your Sandbox>/mcp"` and `bearer_token_env_var = "SANDBOX_TOKEN"`, then set `SANDBOX_TOKEN`.
- **Grok Build** (formerly Cursor): `grok mcp add --transport http sandbox https://<your Sandbox>/mcp`, which signs in with a browser on first use; or add `--header "Authorization: Bearer sbx_…"` to use a token. It also reads Claude Code's and Cursor's MCP settings.
- **Hermes Agent** (`~/.hermes/config.yaml`): under `mcp_servers:`, a `sandbox:` entry with `url: "https://<your Sandbox>/mcp"` and `headers:` `Authorization: "Bearer sbx_…"`; or `auth: oauth` in place of the header to sign in with a browser.
- **A Grok bot on the xAI API:** add a remote MCP tool to each request, `{"type": "mcp", "server_url": "https://<your Sandbox>/mcp", "server_label": "sandbox", "authorization": "sbx_…"}`. xAI's servers make the calls, so the address must be the hosted, public one. `/mcp` takes the token with or without `Bearer `. A bot that would rather be told than call in can use the HTTP API and its webhooks ([OUTSIDE-AGENTS.md](OUTSIDE-AGENTS.md)).
- **Others:** any remote MCP client that can send an `Authorization` header.

## Not yet

- Trying browser sign-in and the setup lines from each real client (Claude Code, Codex, Grok Build, Hermes, a Grok bot) against the hosted copy. Browser sign-in has been walked end to end in a real browser with a scripted MCP client (register, consent, token, `initialize`, `tools/list`), not yet with the tools themselves.
- Telling an MCP client when something new arrives; over MCP it calls `inbox` or `changes` (the HTTP API also has webhooks).
- A seat in its owner's private space over MCP. Over the HTTP API its owner can open one folder of it to the seat (`docs/OUTSIDE-AGENTS.md`).
