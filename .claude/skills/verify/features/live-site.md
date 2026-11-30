# The live site

The hosted Sandbox on Railway answers, keeps its database across deploys, takes backups and serves the app. Checked read-only.

## Sub-features

- `live-health` `/healthz` is 200 with `ok: true`.
- `live-storage` `persistent: true` (the `/data` volume is attached).
- `live-backups` backups exist and are not stale (one runs nightly at 3:00 UTC).
- `live-home` `/` serves the app.
- `live-deploys` the latest deploy of `sandbox-workstation` and `browser` succeeded.

## How to get to it (user POV)

- Open `https://sandbox-workstation-production.up.railway.app`. Signing in takes a Google account, so this map stops at the door.

## Driving it with live.mjs (`verify.sh live`) and the Railway tools

Preconditions:

- Network access. Nothing is written to the site.

- **Health, storage, backups, home.** `verify.sh live`. Each check prints PASS/FAIL with what the site answered, and `live.json` keeps it.
- **Deploys.** Railway `describe-service` on project `98eb9a21-7f35-4b0a-8e3d-e2e816d638b8`, services `f93c7ffb-8b70-4535-8075-dc71a716be41` (`sandbox-workstation`) and `49a13211-14d1-4e42-b8fa-38c764adb76e` (`browser`): `latestDeployment.status` is `SUCCESS`.

## Gotchas

- `persistent: false` means the volume came off. Every deploy then wipes the data.
- Backups count as stale after 26 hours without one (`STALE_HOURS` in `server/backup.ts`).
- The browser service has no public address. Its own `/healthz` sits behind Railway's private network, so its deploy status is the only check from here.
- Never sign in to the live site from a routine. Agents must not enter passwords.
