# Sandbox verification map

The maintained list of what `verify` drives. Read this before running or adding a journey, then use the feature file as the recipe. A journey lives in `../scripts/drive.mjs` under the same name.

## Baseline preconditions

- A fresh build of the ref, started by `verify.sh launch` on a free port with an empty `WORKSTATION_DB`, and sign-in by name (`SIGN_IN` unset).
- `verify.sh doctor` passes for this run's pid and port.
- For the `agent` journey: `OPENAI_API_KEY` in the repository's `.env`.
- Never drive an instance this run did not start, and never the live site's signed-in surface.

## Driving conventions

- Playwright Chromium at 1440×900. Prefer roles, accessible names and labels (`getByRole`, `getByLabel`). Use CSS classes only where the app has no accessible handle (`.tiptap`, `.space-rail`, `.sidebar .list-row`, `.rail .rail-answer`). Every selector here is also used by `workstation/tests/e2e`.
- The list beside the thin rail hides while a page is open. Rest the pointer on `.space-rail` to bring it out, and move away before working on the page.
- Every journey after `sign-in` starts signed in as `Verify`, in a new workspace `Verify <stamp>`.

## Proof and reporting

- Each journey checks the result of its action a second way: a reload, or the model's own words.
- A failure reports the journey, its `detail` line and its screenshot. A journey that can't start reports the unmet precondition. It never reports a pass through a different path.

## Features

- [sign-in.md](sign-in.md) — sign in by name and start a workspace
- [documents.md](documents.md) — write a document that saves
- [sheets.md](sheets.md) — add up a sheet
- [your-agent.md](your-agent.md) — ask your own agent
- [live-site.md](live-site.md) — the live Railway site, read-only
