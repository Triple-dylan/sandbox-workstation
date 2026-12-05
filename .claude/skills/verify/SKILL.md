---
name: verify
description: Drive Sandbox (the workstation web app) in a real browser the way a person does — sign in, write a document, add up a sheet, ask your agent — on a fresh build of any ref, and check the live Railway site's health, storage and backups. Use to prove a change works in the running app, to check main after merges, and for the daily live check.
---

# Verify Sandbox

One script does it all: `.claude/skills/verify/scripts/verify.sh`. Run it from anywhere in the repository.

```bash
.claude/skills/verify/scripts/verify.sh all            # origin/main
.claude/skills/verify/scripts/verify.sh all <ref>      # a branch or commit, e.g. origin/claude/foo
```

`all` runs launch → doctor → every journey → live checks → cleanup, prints one PASS/FAIL line per check, and exits 0 only if every one passed. Evidence lands in `.verify-runs/<RUN_ID>/` (git-ignored) and survives cleanup.

What it covers and what it doesn't: the journeys run against a **fresh local build** of the ref with name sign-in on a throwaway database. The **live** site is checked read-only (it signs in with Google only, which an agent must not do), so live coverage is health, storage, backups and the home page; the Railway deploy status of both services comes from the Railway tools, not this script. Read `features/README.md` before adding journeys.

## Launch

`verify.sh launch [ref]` (default `origin/main`):

1. Fetches, then adds a detached worktree of the ref at `$TMPDIR/sandbox-verify-<RUN_ID>`. The main checkout is never touched.
2. `npm ci`, `npm run build`, and `npx playwright install chromium` (once; it is cached after) in its `workstation/`. Logs: `npm-ci.log`, `build.log`, `browser-install.log`.
3. Starts `node server/index.ts` on a free port with `HOST=127.0.0.1`, `WORKSTATION_DB=<worktree>/verify.db` (empty, so the app makes its schema from scratch) and `SIGN_IN` unset (sign in by name). Only `OPENAI_API_KEY` and `NOUS_API_KEY` are read from the repository's `.env`; their values are never printed. With `DATABASE_URL=postgres://…` set when calling `verify.sh`, the server runs on that Postgres instead of the SQLite file; give it an empty database (a fresh one per run), since the journeys make people and workspaces by name.
4. Ready when `/healthz` answers 200 (up to 60 s). Writes `run.env` (port, pid, ref, commit) and points `.verify-runs/latest` at the run.

## Doctor

`verify.sh doctor` — read-only. Passes only if the pid this run started is alive, owns the port, `/healthz` says `ok: true`, and reports the ref, commit, which database (sqlite or postgres) and whether agents have an OpenAI key. Run it first whenever anything looks off. Never drive an instance this run did not start.

## Drive

`verify.sh drive [journey…]` runs `scripts/drive.mjs` (Playwright, Chromium, 1440×900) against the instance. Journeys: `sign-in`, `document`, `sheet`, `agent` (default: all, in that order; `sign-in` always runs first). Recipes and selectors are in `features/`.

- An uncaught page error fails the journey, as in `tests/e2e`. Console errors are recorded in `results.json` as notes (the app's 401 before sign-in is expected).
- The agent journey uses the real model. Without an OpenAI key, or when OpenAI is busy, it fails with the agent's own words. It is never faked.

## Live

`verify.sh live` runs `scripts/live.mjs` against `LIVE_URL` (default `https://sandbox-workstation-production.up.railway.app`), read-only: `/healthz` is 200 with `ok: true`; the database is kept across deploys (`storage: postgres`, the live copy; or `persistent: true` on a SQLite file); backups exist and are not stale (they are written to the `/data` volume, so this is also the volume check); `/` serves the app. Writes `live.json`.

For the deploys, use the Railway tools on project `sandbox-workstation` (`98eb9a21-7f35-4b0a-8e3d-e2e816d638b8`): `describe-service` for `sandbox-workstation` (`f93c7ffb-8b70-4535-8075-dc71a716be41`) and `browser` (`49a13211-14d1-4e42-b8fa-38c764adb76e`); each `latestDeployment.status` should be `SUCCESS`, or `SKIPPED` for `browser` when the merge didn't touch `browser-service/` (its watch paths). The browser service has no public address, so this is the only check it gets from here.

## Evidence

`.verify-runs/<RUN_ID>/`:

- `results.json` — per journey: `ok`, what was observed, time taken, screenshot path; plus console errors.
- `screens/<journey>.png` — the screen at the end of each journey.
- `live.json` — each live check with what the site answered.
- `server.log`, `npm-ci.log`, `build.log`, `browser-install.log`, `run.env`.

Proof standard: each journey does the user's action and then checks the result a second way. A document and a sheet are read back after a reload, so the text reached the database, not just the screen. Report a failure with its `detail` line and screenshot. Never loosen a journey to make it pass.

## Cleanup

`verify.sh cleanup` stops the pid recorded in `run.env` (never by process name) and removes the run's worktree. Evidence stays. `all` cleans up on exit even when a step fails.

## Helpers

- `scripts/verify.sh` — the commands above; `RUN_ID=<id>` picks an earlier run for `doctor`, `drive` or `cleanup`.
- `scripts/drive.mjs` — `node drive.mjs --base URL --out DIR --work <worktree>/workstation [journey…]`.
- `scripts/live.mjs` — `node live.mjs --url URL --out DIR`.
- `CHROMIUM_PATH=/path/to/chromium` uses another Chromium instead of Playwright's.
