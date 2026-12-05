# Workstation app

A Node server (a SQLite file by default, Postgres with `DATABASE_URL`) and a React client. Several people use it at once and every change syncs live. It runs locally, on a trusted network, with Docker Compose (`../docs/SELF-HOST.md`) or hosted (`../docs/WEBAPP.md`; the live copy is on Railway with Postgres).

## Run

Node 22.18 or later.

```sh
npm ci
npm start            # builds the client, then serves everything on http://127.0.0.1:4174
```

- **Others on your network:** `HOST=0.0.0.0 npm start`, then share the printed LAN address. Sign-in is a name picker with no passwords, so only do this on a network you trust.
- **Development:** `npm run dev` runs the API on 4175 (reloads on change) and Vite on 4174 with a proxy.
- **Data:** `data/workstation.db` (gitignored). Delete it to start fresh. `WORKSTATION_DB=/path/to.db` uses another file; `DATABASE_URL=postgres://…` keeps everything in Postgres instead (pgvector required). `npm run db:copy` moves a SQLite file into an empty Postgres, and `npm run restore` puts back a SQLite backup (`../docs/BACKUPS.md`).

## Agents

Agents run on a pluggable runtime (`server/agents/runtime.ts`).

- **Not connected** (no key): agents say so and answer nothing. The scripted runtime in `server/agents/scripted.ts` is used only by the tests.
- **OpenAI**: used when `OPENAI_API_KEY` is set. Copy `../.env.example` to `../.env` (repo root, gitignored) and fill in the key. The key is read only by the server and never sent to the browser or logged. Every agent uses `gpt-6-luna`; there is no model setting. Default safety net: 10M tokens per UTC day for the server (`OPENAI_DAILY_TOKEN_LIMIT`); past the limit, agents say so and answer nothing.
- **Fallback**: with `NOUS_API_KEY` also set, Claude Sonnet 5.5 answers through Nous Research only when OpenAI can't (busy after retries, out of credit, unreachable), and those replies say so. It is never a choice or a setting.

The server prints which runtime is active at startup, and agent messages are tagged with it.

## Layout

| Path | What |
| --- | --- |
| `server/` | HTTP + live events (`app.ts`), the access-checked data store (`store.ts`), the database layer every query goes through with SQLite and Postgres backends (`sql/`; schemas in `db.ts` and `sql/postgres-schema.ts`), agents (`agents/`), live editing of documents and decks (`collab.ts`), Google Sheets and Excel links (`connectors/`), GitHub issues and pull requests (`github/`), the bridge to the shared browser service (`browser/`), outside agents (`api.ts`, `mcp.ts`, `oauth.ts`, `seats.ts`, `seat-asks.ts`, `webhooks.ts`, `changes.ts`), the library (`library.ts`), and data lifecycle (`backup.ts`, `restore.ts`, `purge.ts`, `erase.ts`, `export.ts`, `handover.ts`) |
| `shared/` | Records shared by server and client (`types.ts`), the sheet model and formulas (`sheet.ts`, `formula.ts`), slides (`deck.ts`), agent edits on sheets and canvases (`sheetOps.ts`, `canvasOps.ts`), agent templates, wiki links and the library |
| `src/app/` | Shell, sign-in, the left list, the agent rail, view state |
| `src/data/` | `client.ts`: the only place the browser talks to the server; live snapshot |
| `src/pages/` | One editor per page kind (document, sheet, deck, canvas, project, browser, asset, chat, graph, library, people) and `Pane.tsx`, which hosts them |
| `src/features/` | `graph`, `feed`, `share`, `collab`, `import`, `presence`, `plan`, `agents` (characters and seats), `connectors`, `canvas`, `links` |
| `sync/` | Markdown sync of a workspace's pages to a folder (`npm run sync`, `../docs/SYNC.md`) |
| `connector/` | `sandbox-connect`, which links an agent running on your computer (`../docs/LOCAL-AGENTS.md`) |
| `evals/` | Agent quality checks against the real model (`npm run eval`) |
| `inpage/` | The one-file preview build (`npm run build:inpage`) |
| `scripts/` | `npm run dev` and `npm run db:copy` |
| `tests/` | Server, privacy, five-situation and client-logic tests; `e2e/` drives two browsers |

## Checks

```sh
npm run typecheck
npm run lint           # rules of hooks
npm run format:check
npm test             # server + client logic (`TEST_STORE=postgres` with `TEST_DATABASE_URL` runs it on Postgres, as CI also does)
npm run build && npm run test:e2e   # two people in two browsers (uses local Chrome; bundled Chromium in CI)
```
