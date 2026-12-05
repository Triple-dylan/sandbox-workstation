# The live site

The hosted Sandbox on Railway answers, keeps its database across deploys, takes backups and serves the app. Checked read-only.

## Sub-features

Named as `live.mjs` prints them:

- `healthz` `/healthz` is 200 with `ok: true`.
- `database kept across deploys` `storage: postgres` (the live copy), or `persistent: true` on a SQLite file.
- `backups fresh` backups exist and are not stale (one runs nightly at 3:00 UTC into the `/data` volume).
- `home page` `/` serves the app.
- Deploys (Railway tools, not the script): the latest deploy of `sandbox-workstation` and `browser` succeeded, or `browser`'s was skipped.

## How to get to it (user POV)

- Open `https://sandbox-workstation-production.up.railway.app`. Signing in takes a Google account, so this map stops at the door.

## Driving it with live.mjs (`verify.sh live`) and the Railway tools

Preconditions:

- Network access. Nothing is written to the site.

- **Health, storage, backups, home.** `verify.sh live`. Each check prints PASS/FAIL with what the site answered, and `live.json` keeps it.
- **Deploys.** Railway `describe-service` on project `98eb9a21-7f35-4b0a-8e3d-e2e816d638b8`, services `f93c7ffb-8b70-4535-8075-dc71a716be41` (`sandbox-workstation`) and `49a13211-14d1-4e42-b8fa-38c764adb76e` (`browser`): `latestDeployment.status` is `SUCCESS` (`browser` shows `SKIPPED` after a merge that didn't touch `browser-service/`, since it watches only that folder).

## Gotchas

- On Postgres `persistent` is always true, so it says nothing about the volume. The volume holds only the backups now: if it came off, `backups fresh` fails (no backups line, or stale).
- Backups count as stale after 26 hours without one (`STALE_HOURS` in `server/backup.ts`).
- The browser service has no public address. Its own `/healthz` sits behind Railway's private network, so its deploy status is the only check from here.
- Never sign in to the live site from a routine. Agents must not enter passwords.
