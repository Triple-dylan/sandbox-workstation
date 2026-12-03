# Backups and restoring

## What is kept

Every night at 3:00 UTC the server copies its database into `backups/` beside it (on Railway, `/data/backups/`), keeping the last 7. It also takes one soon after starting when the newest is more than a day old. Each copy is a complete SQLite database named by when it was taken, for example `backup-2026-11-27T030000Z.db`. Settings are in `docs/WEBAPP.md` (`BACKUP_KEEP`, `BACKUP_HOUR`, `BACKUP_DIR`, `BACKUPS=off`).

The copies sit on the same disk as the database. They protect against bad writes and mistakes, not against losing the disk. On Railway that disk is the volume at `/data`; without a volume, the database and its backups are both wiped on every deploy.

To check they are running, open `https://<your address>/healthz`: `backups.newest` is when the last copy was taken, `backups.ageHours` how long ago, and `backups.stale` is true when there is none or the newest is over 26 hours old.

Uploaded files (pictures) are not in these copies: the database keeps only pointers to them. They sit in `files/` beside the database (on Railway, `/data/files` on the same volume) or in the object storage bucket when one is set (`docs/WEBAPP.md`, "Turning on object storage"), which needs its own backup. A restored copy shows the pictures that are still there.

## On Postgres

With `DATABASE_URL` set, the same nightly copies are taken from Postgres: every row, read from one snapshot while the app keeps running, written as the same kind of SQLite file into `BACKUP_DIR`, or into `backups/` beside `WORKSTATION_DB` (the Docker image sets it to `/data/workstation.db`, so on Railway they land in `/data/backups/` on the volume). With neither set, Postgres gets no copies and `/healthz` says so. Settings, **Back up now**, **Download** and `/healthz` work the same as on SQLite.

`npm run restore` is for the SQLite file only. To put a copy back into Postgres, load it into an **empty** database (`db:copy` refuses one that has rows) and point the server at it:

1. Make an empty database. On Railway, the least costly way is a second database in the same Postgres service (from a shell on it: `createdb restored`), which costs nothing extra; a new Postgres service is billed.
2. From a shell on the app service: `npm run db:copy -- /data/backups/<name>.db "<that database's URL>"`. It brings the schema up to date and copies everything in one transaction, printing rows per table.
3. Set the app's `DATABASE_URL` to that database's URL. Railway redeploys onto it. The old database is untouched, so going back is setting `DATABASE_URL` back.

## Getting a copy off the server

Sign in with an email listed in `BACKUP_OWNERS` and open **Settings**. Its **Backups** row shows when the newest copy was taken, with **Back up now** and **Download** beside it. Nobody else sees that row. The download is also at `https://<your address>/api/backup`.

To take a copy now (for example before a risky change), press **Back up now** (it sends `POST /api/backup`). It answers with the new copy's name, which you can then restore by name. A copy taken within the last minute is returned instead of taking another. On-demand copies count toward the 7 kept, so several in a row push out the oldest nightly ones.

To take a copy now (for example before a risky change), an owner's signed-in app sends `POST /api/backup` (there is no button for it in the interface yet; this is what one would call). It answers with the new copy's name, which you can then restore by name. A copy taken within the last minute is returned instead of taking another. On-demand copies count toward the 7 kept, so several in a row push out the oldest nightly ones.

## Restoring

A restore is staged while the server runs and put in place the next time it starts, before anything opens the database. This is because on Railway the server is the only thing running in its container, so it cannot be stopped first.

1. Open a shell where the server runs. On Railway: `railway ssh` from the project folder (or the service's shell in the dashboard). Locally: a terminal in `workstation/`.
2. See what there is:

   ```
   npm run restore
   ```

3. Stage one (by its name, or `latest`):

   ```
   npm run restore -- backup-2026-11-27T030000Z.db
   ```

   It checks that the file is a sound Sandbox database before staging it, and refuses one that isn't.

4. Restart the server. On Railway: the service's **Restart** (a restart, not a redeploy). Locally: stop and start it.

The deploy log then says `Restored the database from a backup.` and where the database it replaced was kept (`workstation.db.before-restore-<time>`, beside it). Nothing is deleted, so a restore can be undone by restoring that file the same way (`npm run restore -- /data/workstation.db.before-restore-<time>`). Delete those files by hand once you no longer need them.

If the staged file fails the check at start-up, it is set aside as `workstation.db.restore-failed-<time>`, the log says why, and the database is left as it was.

To restore a file you downloaded, copy it into the `backups/` folder first, then stage it by name.

Anything written after the backup was taken is lost from the restored database (it stays in the kept copy). People stay signed in only if their session existed when the backup was taken.
