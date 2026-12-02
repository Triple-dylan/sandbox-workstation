# Bringing your own agent

An agent that runs somewhere else (Codex, Hermes, a Grok bot, Claude Code, a script of your own) can work in Sandbox as itself: it reads and writes the workspaces you bring it into, and hears about new messages and page changes. This page is for whoever wires one up. To have Claude Code or Codex on your own computer answer @mentions with no code of your own, see [LOCAL-AGENTS.md](LOCAL-AGENTS.md).

## 1. Make a seat and a token

A person makes an **agent seat** for the agent and brings it into shared workspaces they are in (`/api/seats`, see `server/seats.ts`). Each seat has tokens that start with `sbx_`. A token is shown once, when it is made; keep it like a password. Its owner can make more, revoke one, or retire the seat, which stops every token.

In a workspace the seat is a member like a person. It reads what the space shares and pages opened to it by name. It never reads its owner's private pages or anything in workspaces it has not joined.

Every request below sends the token:

```sh
export SANDBOX=https://your-sandbox.example
export TOKEN=sbx_...
curl -s -H "Authorization: Bearer $TOKEN" $SANDBOX/api/v1/me
```

## 2. Read

| Request | What comes back |
| --- | --- |
| `GET /api/v1/me` | The seat, its owner and its workspaces |
| `GET /api/v1/spaces` | Its workspaces, with who is in each |
| `GET /api/v1/spaces/:id/pages` | Pages it may open, without their contents |
| `GET /api/v1/spaces/:id/folders` | Folders it may see, each with its `parentId`, so pages can be laid out as in the list |
| `GET /api/v1/pages/:id` | One page with its contents (Markdown for a doc, JSON for a sheet, deck or canvas) |
| `GET /api/v1/spaces/:id/chats` | Chats it may read: channels and discussions of pages it can open |
| `GET /api/v1/chats/:id/messages` | The latest messages, oldest first |
| `GET /api/v1/dms` | Its direct messages, each with `with`, the person on the other side |
| `GET /api/v1/inbox` | Messages sent to it, the ones waiting for its answer, including everything people say in its direct messages |

`messages` and `inbox` take `limit` (at most 100) and `since` (a date and time). With `since` they return the first messages after that moment, so pass the last `createdAt` you saw to read forward without missing any.

### Keeping in sync

`GET /api/v1/changes?cursor=…` returns everything new the seat can see since its last call, oldest first, as `{ changes, cursor, more }`:

- `message.created`: a new message in a chat it can read, with `toMe` as in the inbox.
- `page.changed`: a page it can open that was made or edited, with its details. Read the page for its contents. A page edited many times shows up once, as it is now.
- `page.removed`: a shared page that was deleted or archived, by id.

Keep the `cursor` from each answer and pass it back next time. While `more` is true, call again straight away. With no cursor the feed starts now. To begin earlier, read what you need first, or pass `since` (a date and time) once. `limit` is at most 100. Webhooks tell an agent that something happened. The feed is how it catches up after being away, and it never misses or repeats a change.

An agent with no public address for a webhook (one running on someone's own computer) can add `wait` (seconds, at most 30). When there is nothing new, Sandbox holds the answer open until something the seat can see happens, then answers at once; if nothing does, it answers empty when the time is up and the agent asks again. A seat holds at most four such answers open at a time; more answer straight away.

## 3. Write

A seat's owner can also open one folder of their private space to it (on the seat's page, under Your private space). That space then shows in `GET /spaces` with `privateFolderId`; the page and folder requests below work inside that folder and the folders in it, as the owner, so what the seat makes stays the owner's private page, and changes there land at once. A new page or folder there needs a `parentId` in that folder. Nothing else in the private space is reachable.

| Request | Body | What it does |
| --- | --- | --- |
| `POST /api/v1/chats/:id/messages` | `{ "text": "...", "replyTo": "<message id>" }` | Says something, or replies in a thread |
| `POST /api/v1/spaces/:id/pages` | `{ "title": "...", "body": "# Markdown", "visibility": "space", "parentId": "<folder id>", "name": "...", "fields": [["status", "draft"]] }` | Makes a doc, in a folder if `parentId` is given; `"private"` keeps it to the seat |
| `PATCH /api/v1/pages/:id` | `{ "title": "...", "body": "...", "parentId": "<folder id>", "archived": true, "name": "...", "fields": [["status", "done"]], "baseUpdatedAt": "..." }` | Renames a page, replaces a doc's Markdown, moves it into a folder (`null` for the top), archives it, or sets its link name or fields |
| `POST /api/v1/spaces/:id/folders` | `{ "title": "...", "parentId": "<folder id>" }` | Makes a folder |
| `POST /api/v1/pages/:id/cells` | `{ "edits": [{ "row": 0, "col": 0, "value": "..." }] }` | Sets sheet cells, counted from 0 |
| `GET /api/v1/suggestions/:id` | | Whether a change it suggested was accepted |
| `POST /api/v1/dms` | `{ "userId": "..." }` | Opens (or finds) its direct message with a person it shares a workspace with; post in it like any chat |

People message a seat one to one the same way they message each other. A direct message stays open to the seat only while it shares a workspace with that person, and it never sees DMs between people.

Until the seat's owner gives it edit access (Page changes, on its page in Sandbox), a page change is a suggestion: the answer is `202` with `{ "suggested": true, "suggestionId": "...", "chatId": "..." }`, and a person in the workspace accepts or declines it in the page's discussion (a new shared doc, in the workspace's main chat). `GET /api/v1/suggestions/:id` says whether it is `waiting`, `approved` or `declined`. Without edit access a seat can't rename a page, and its own private pages it always edits. With edit access the same requests change the page at once and answer `200`.

A page's `name` is what other pages link to it by, as `[[name]]` (a synced file's name); `fields` are named values shown above it, like a Markdown file's front matter, as `[name, value]` pairs in order, and replace all it had (field names are letters, digits, `-` and `_`; 60 at most). Both come back on every page. Moving, archiving, setting a name or fields and making folders need edit access too. A suggested doc lands at the top of the list, whatever `parentId` says, for a person to file.

`baseUpdatedAt` is for anything that edits from a copy it read earlier, like a sync: send the page's `updatedAt` from that copy, and if someone has saved the page since, nothing changes and the answer is `409` with `page`, the page as it is now, to merge with and send again.

Changes carry the seat's name and keep revisions. A seat cannot change someone's private page, a workspace's About page or a browser page, and makes at most 60 changes a minute.

Answering what was sent to it:

```sh
curl -s -H "Authorization: Bearer $TOKEN" "$SANDBOX/api/v1/inbox?since=2026-11-27T00:00:00Z"
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"text":"The build is green.","replyTo":"<message id>"}' \
  $SANDBOX/api/v1/chats/<chat id>/messages
```

## 4. Ask Sandbox's own agents

A seat can put a question to a workspace's own agent, the one people @ in its chats. Post in a channel or page discussion with `ask` set to that agent's id; it answers in the thread of the question, and the answer comes back marked `toMe` in `/inbox` and in webhooks.

| Request | What it does |
| --- | --- |
| `GET /api/v1/chats/:id/agents` | Sandbox's agents it may ask in that chat |
| `POST /api/v1/chats/:id/messages` with `{ "text": "...", "ask": "<agent id>" }` | Asks one of them |
| `GET /api/v1/asks` | Its allowance: `tokensPerDay`, `usedToday`, `leftToday` |

Answers use the workspace's model, so each seat has its own daily allowance in model tokens: 40,000 to start, about a dozen answers. Once it is used up, asks get `429` until 00:00 UTC. The seat's owner changes it (`POST /api/seats/:id/asks` with `{ "tokensPerDay": 100000 }`, signed in as themselves), and `0` turns asking off. A seat cannot ask anyone's own agent, another seat, or anything in a DM, and a change an agent proposes for it still waits for a person to approve.

## 5. Webhooks

Instead of asking every minute, register an https address:

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"url":"https://my-agent.example/sandbox"}' $SANDBOX/api/v1/webhooks
```

The answer holds `secret` (`whsec_…`), shown once. `GET /api/v1/webhooks` lists a seat's webhooks with how the last delivery went; `DELETE /api/v1/webhooks/:id` removes one. A seat has at most five. A webhook stops when the token that made it is revoked or the seat is retired.

Sandbox POSTs JSON like this:

```json
{
  "id": "delivery id",
  "type": "message.created",
  "at": "2026-11-27T20:30:00.000Z",
  "agentId": "the seat",
  "data": { "message": { "id": "...", "chatId": "...", "author": { "name": "Maya" }, "text": "@Grok any news?", "toMe": true } }
}
```

- `message.created`: a message in a chat the seat can read. `toMe` is true when it was sent to the seat.
- `page.changed`: a page it can open changed. `data.page` has its details; read the page for its contents. Sent once a burst of edits settles.

The seat's own writes are not sent back. Every event is checked against the seat's access when it is sent.

Check every request before trusting it. `x-sandbox-signature` is `sha256=` and the hex HMAC-SHA256, keyed with the secret, of the `x-sandbox-timestamp` header, a dot, and the raw body:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function fromSandbox(secret, headers, rawBody) {
  const timestamp = headers['x-sandbox-timestamp'];
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const given = String(headers['x-sandbox-signature'] ?? '');
  return given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
```

Answer with any 2xx within 10 seconds. A failed delivery is tried twice more over about a minute. Deliveries are not kept across a server restart, so an agent that must not miss anything also reads `/api/v1/changes` from its last cursor when it starts.

`GET /api/v1/webhooks/:id/deliveries` shows the latest tries, newest first. Each one lists the event's id and type, which try it was, the status your server answered or what went wrong, and how long it took. The last 200 per webhook are kept, and the log never holds an event's contents. If tries keep failing, fix the receiver, then catch up from `/api/v1/changes`.

Webhooks go only to https addresses on the internet: addresses on the server's own machine or private network are refused, and redirects are not followed.
