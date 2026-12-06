# Becoming a web app

Where the build stands against what a hosted, multi-team version needs. Updated 2026-12-04.

## Ready now

- **One deployable unit.** The root `Dockerfile` builds the client and runs the server that serves it; Railway builds it and checks `/healthz` (set in the service's settings, not a file: Railway stops reading `railway.json` on 2026-12-01). Settings come from the environment; the full list is the table under "Set the variables" below.
- **Health check** at `/healthz`.
- **Hosted database.** The live copy runs on Railway Postgres with pgvector since 2026-12-01 ("Moving the data to Postgres" below). Without `DATABASE_URL` the server keeps a SQLite file; CI runs every test on both.
- **Backups.** The app copies its database every night, on SQLite and Postgres, and a `BACKUP_OWNERS` person can take one or download the newest from Settings (`docs/BACKUPS.md`). Restoring a copy is SQLite-only; Postgres restores go through `npm run db:copy`.
- **Data lifecycle.** A person can download their data or delete it, and deleted workspaces and pages are purged for good after `PURGE_AFTER_DAYS` (default 30).
- **Sign-in by invitation** (`SIGN_IN=invite`, set in the container). New people join only through a space's invite link (good for 14 days, replaceable) or, for the first people in, the setup code in `ACCESS_CODE`. Someone signs in on another device with a one-time link they make in Settings (15 minutes). Session and sign-in tokens are stored only as hashes. People outside your spaces are not visible and cannot be messaged. The doors in are rate limited.
- **Google sign-in** (set `GOOGLE_CLIENT_ID`). Anyone with a verified Google account can sign up; the same Google account always comes back as the same person. Someone in no workspace yet chooses to start one they own or join one with an invite link; both stay in the space switcher, and a person can be in any number of workspaces. `WORKSPACE_CREATORS` (emails and/or `@domain`s, comma-separated) limits who may start workspaces; unset, anyone signed in may. `WORKSPACES_PER_PERSON` is the shared-workspace cap: the most workspaces one person may own at once (unset, no cap); at the cap they can still join others, and deleting or handing over one of theirs frees a place. What anyone can see is still only their private space and the workspaces they start or are invited to. With Google on, joining by name alone is turned off and no setup code is needed. Device sign-in links still work.
- **Email sign-in** (for a lost device; built 2026-12-03, off on the live copy until Resend is set up, steps below). On the sign-in page, "Lost your device? Email me a sign-in link" sends a one-time link (15 minutes, stored only as a hash) to an address on an account: the Google one, or one the person confirmed in Settings, Email for signing in (also by a one-time link, so people who joined by invite without Google can use it). The answer is the same whether or not the address has an account, and the email goes out after the answer, so neither the words nor the timing tell. Five emails an hour per address and twenty per network address. Links are built on `PUBLIC_URL`, never on the request's address. Resend is the real service (`RESEND_API_KEY`, read only on the server); with no key a development server prints each email to its log, and a production server hides the option.
- **Safe defaults for a public address:** a content security policy, no framing, session cookies that are `HttpOnly`, `SameSite=Lax` and `Secure` behind HTTPS, a request header check on every write, fingerprinted files cached for a year and the page itself never cached.
- **Installable:** a web manifest and icon, so it can be added to a dock or home screen.
- **One access check** in `server/store.ts` governs every read by a person or an agent. Hosting does not change it.
- **Agents:** passage retrieval, an answer cache and cache-friendly prompts are in the engine, independent of the model provider.
- **Meaning-based search.** With an OpenAI key, page passages are turned into vectors with `text-embedding-3-small` (search only; every answer is still written by gpt-6-luna), stored in the database and redone only when a page changes. Each question is matched by keyword and by meaning, and the two rankings are merged. A page is embedded in the background the first time an agent could search it, so a brand-new page is found by keyword only until then. Embedding tokens are not counted against allowances (they cost about a fiftieth of an answer).
- **Spend safety nets.** One agent call is about 3-4k tokens. Daily limits default to 10M for the server, 3M per space and 1M per person (about 300 questions), and one person can ask agents at most 20 times a minute. They stop a runaway loop or a surprise bill; they are not meant to ration use. Background upkeep counts against its space. Over an allowance, or asking too fast, the agent says so and answers nothing. When OpenAI itself is busy (its per-minute limit for the key, or an error on its side), a call waits as long as OpenAI asks and tries again, for up to 45 seconds, then the agent says OpenAI is busy.
- **Live window sharing** goes browser to browser; the server only relays set-up messages.
- **Files out of the database.** A picture brought in or put on a canvas is stored as a file and the page keeps only a pointer (`/api/files/<id>.<ext>`, with a row in the `files` table). The app serves it only to someone who can read that page, the same check as the page itself. With the `S3_*` variables set the files go to an S3-compatible bucket (see "Turning on object storage"); unset, they go in a `files/` folder beside the SQLite file (`WORKSTATION_DB`, also on Postgres; on Railway that is the volume at `/data/files`), or in `FILES_DIR`. Pictures saved before this keep showing as they were; `npm run files:move` moves them out once. A page purged for good takes its files with it; a person's data download carries the pictures themselves.
- **Upload size limit.** One upload holds at most 10 MB (`UPLOAD_LIMIT_MB`); larger is refused with a plain message (HTTP 413). Pictures are also scaled down in the browser before they are sent.

## Must be done before real teams use it

Done from this list: the hosted database (Postgres, 2026-12-01), backups and purging deleted data, two people on one slide (slides merge edits as people type, #189; sheets save per cell), and files out of the database with an upload size limit (#187; the live copy keeps files on its volume until a bucket is made, which waits for Dylan's yes). The rest, in suggested order; a number in brackets is an open pull request, not yet on `main`.

1. **Email sign-in.** Built (#186, see "Ready now"); it is switched on once Resend is set up ("Turning on email sign-in" below).
2. **Live updates at scale.** Done: every change goes out as the records it touched, scoped to who may see them (STATE 2026-12-04). A full snapshot is fetched on load, after a server restart or a long gap, and by the people concerned when who may see what changes. WebSockets are optional.
3. **Error reporting.** Nothing reports server or browser errors today.
4. **Relay for window sharing.** Across office networks, direct browser-to-browser connections often fail; a TURN relay is needed.
5. **Retrieval at scale.** Vectors use pgvector with an HNSW index on Postgres; keyword ranking is still rebuilt in memory. PDF import is not built.

## Deploying to Railway

Built from the root `Dockerfile`, which runs by invitation and keeps its database at `/data/workstation.db` unless `DATABASE_URL` is set (the live copy uses Railway Postgres; the volume holds its nightly backups). Railway sets `PORT` and handles HTTPS; the server marks its cookie `Secure` when it sees HTTPS.

Three accounts are needed. Do them in this order, because Google needs the address Railway gives you.

### 1. Railway: create the service

1. Sign in at railway.com with GitHub.
2. **New Project → Deploy from GitHub repo →** `Triple-dylan/sandbox-workstation`. Railway builds the root `Dockerfile`. Leave the branch as `main`, so every merge to `main` deploys. In the service's **Settings**, set **Healthcheck Path** to `/healthz` and **Restart Policy** to On Failure with 5 retries; in **Variables**, `RAILWAY_HEALTHCHECK_TIMEOUT_SEC=60`.
3. Open the service, **Settings → Networking → Generate Domain**. Copy the address (for example `https://sandbox-workstation-production.up.railway.app`).
4. Right-click the service on the canvas → **Attach volume**, mount path `/data`. Without it, everything is lost on each deploy.

### 2. Google: make a sign-in client ID

1. At console.cloud.google.com, create a project (any name).
2. **APIs & Services → OAuth consent screen**: user type **External**, app name "Sandbox Workstation", your email as support and developer contact. Save. While it is in Testing, add your testers' Google emails under **Test users**, or choose **Publish app** so anyone with an invite can sign in (basic sign-in needs no Google review).
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**, type **Web application**.
4. Under **Authorized JavaScript origins** add the Railway address from step 1.3 (no trailing slash). No redirect URI is needed.
5. Create, then copy the **Client ID** (it ends in `.apps.googleusercontent.com`). The client secret is not needed for sign-in (only for linking Sheets, below).

### 3. Railway: set the variables

In the service, **Variables**, add:

| Variable | Value |
|---|---|
| `GOOGLE_CLIENT_ID` | the Client ID from step 2.5 |
| `GOOGLE_CLIENT_SECRET` | optional; turns on linking Google Sheets. The same OAuth client's secret. In Google Cloud, enable the **Google Sheets API**, add the `.../auth/spreadsheets` scope to the consent screen, and add `https://<your address>/api/connect/google/callback` as an authorised redirect URI |
| `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` | optional; turn on linking Excel workbooks in OneDrive or SharePoint. An app registration in Microsoft Entra with delegated `Files.ReadWrite`, `User.Read` and `offline_access`, and the redirect URI `https://<your address>/api/connect/microsoft/callback` |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | optional; turn on GitHub issues and pull requests as live pages. Register a GitHub App (Settings → Developer settings → GitHub Apps) with read-only **Issues**, **Pull requests**, **Checks** and **Metadata** permissions, the callback URL `https://<your address>/api/github/callback`, and **Request user authorization (OAuth) during installation** ticked. The slug is the app's name in its public link (`github.com/apps/<slug>`); the private key is the `.pem` it gives you, pasted whole (newlines may be written as `\n`). A workspace owner then adds GitHub to their workspace in Connections and chooses its repositories. Connections → GitHub → How to turn it on opens GitHub's form with these filled in for your address; Google and Excel show their redirect addresses there too |
| `BROWSER_SERVICE_URL` | optional; turns on shared browser pages. See "The shared browser service" below |
| `PUBLIC_URL` | the address people use (for example `https://sandbox-workstation-production.up.railway.app`). Needed for email sign-in, whose links are built on it; also used for sign-in redirects instead of working them out from the request |
| `RESEND_API_KEY`, `EMAIL_FROM` | optional; turn on email sign-in. See "Turning on email sign-in" below. Both and `PUBLIC_URL` are needed; with any missing the option is hidden |
| `WORKSPACE_CREATORS` | optional; emails and/or `@domain`s allowed to start workspaces. Unset, anyone signed in may |
| `WORKSPACES_PER_PERSON` | optional; the shared-workspace cap, the most workspaces one person may own at once (a whole number). Unset, there is no cap |
| `OPENAI_API_KEY` | your OpenAI key. Without it, agents say they are not connected and answer nothing |
| `NOUS_API_KEY` | optional; the fallback when OpenAI cannot answer (Claude Sonnet 5.5 through Nous Research, labelled on each reply). Never a choice or a setting |
| `AI_KEYS_SECRET` | optional; turns on people's and workspaces' own AI keys (Settings → Your AI), which are encrypted with it. Any random string of 32+ characters (`openssl rand -base64 48`). Changing or losing it makes stored keys unreadable; people add them again |
| `SITE_AI_FOR` | optional; who may use the site's key when they have no key of their own: `everyone` (default), `spaces` (workspace agents only) or `nobody` |
| `OPENAI_DAILY_TOKEN_LIMIT` | optional; default 10000000 per day for the whole server |
| `AGENT_SPACE_DAILY_TOKENS`, `AGENT_PERSON_DAILY_TOKENS`, `AGENT_REQUESTS_PER_MINUTE` | optional; defaults 3000000, 1000000 and 20 |
| `DATABASE_URL` | optional; a `postgres://` URL puts the data in Postgres (see "Moving the data to Postgres"). Unset, it is the SQLite file at `WORKSTATION_DB` |
| `DATABASE_POOL_SIZE` | optional; Postgres connections the server holds open. Default 10 |
| `PURGE_AFTER_DAYS` | optional; days a deleted workspace or page is kept before it is removed for good. Default 30 |
| `ACCESS_CODE` | optional with Google sign-in; the setup code that lets the first people in without an invite |
| `BACKUP_KEEP`, `BACKUP_HOUR`, `BACKUP_DIR`, `BACKUPS` | optional; nightly copies of the database (see `docs/BACKUPS.md`). Defaults: keep 7, at 3:00 UTC, in `backups/` beside the database (on Postgres, beside `WORKSTATION_DB`, or in `BACKUP_DIR`; with neither, none are taken). `BACKUPS=off` turns them off |
| `S3_BUCKET`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | optional; all four together put uploaded files in an S3-compatible bucket (see "Turning on object storage"). `S3_REGION` defaults to `auto`; `S3_PATH_STYLE=1` for a store that wants `<endpoint>/<bucket>` addresses (MinIO). Unset, files go in `files/` beside the database, or `FILES_DIR` |
| `UPLOAD_LIMIT_MB` | optional; the most one upload may hold, default 10 |
| `BACKUP_OWNERS` | optional; emails of the people who run this copy. Signed in with one of them, `https://<your address>/api/backup` downloads the newest backup. Unset, nobody can |

Railway redeploys when variables change.

### 4. First sign-in and inviting people

1. Open the Railway address and **Continue with Google**.
2. Start a workspace, then share its invite link (good for 14 days). Invited people only need **Continue with Google**.
3. Check `https://<your address>/healthz` returns `{"ok":true,...}` if anything looks wrong, and read the service's **Deploy Logs** in Railway.

### Turning on email sign-in

Email sign-in is built and waits on a Resend account (Dylan's to create). Until then the sign-in page doesn't offer it.

1. Sign up at resend.com. The free plan sends 3,000 emails a month, 100 a day.
2. **Domains → Add domain**: a domain you own (for example `mail.yourdomain.com`). Add the DNS records Resend shows (SPF, DKIM) where the domain's DNS lives, then **Verify**. Without a verified domain Resend only delivers to your own address.
3. **API Keys → Create API key**, permission **Sending access**, limited to that domain. Copy it (it starts `re_`); it is shown once.
4. In the Railway app service's **Variables**, add `RESEND_API_KEY` (the key), `EMAIL_FROM` (for example `Sandbox <signin@mail.yourdomain.com>`, on the verified domain) and, if it isn't set yet, `PUBLIC_URL` (the Railway address, no trailing slash).
5. After the redeploy, open the sign-in page in a private window: **Lost your device? Email me a sign-in link** shows. Ask for a link to your Google address; it arrives within a minute and signs you in once. If nothing arrives, the service's **Deploy Logs** say `email failed` with Resend's reason (an unverified domain, a wrong key).

### The shared browser service

Chrome runs in a second Railway service, not in the app. In the same Railway project:

1. **New → Empty service**, named `browser`, connected to this repository. In its **Settings**, set **Root Directory** to `/browser-service` (it builds that folder's `Dockerfile` on its own). Give it at least 2 GB of memory (the live one has Railway's default of about 7.6 GB). Set **Watch Paths** to `/browser-service/**`, so only changes in that folder redeploy it.
2. In its **Variables**: `PORT=3000` and `BROWSER_TOKEN=${{ secret(48, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") }}` (Railway generates it). Don't give it a public domain; the app reaches it on Railway's private network.
3. In the app service's **Variables**: `BROWSER_SERVICE_URL=ws://${{browser.RAILWAY_PRIVATE_DOMAIN}}:3000/${{browser.BROWSER_TOKEN}}`.

The app keeps each workspace's sign-ins in its database; the browser service keeps nothing.

### Moving the data to Postgres

Done on the live copy on 2026-12-01 (Dylan's yes). These are the steps, in order, for any copy moving over. Nothing here deletes the SQLite file or the volume.

On the live copy: Railway's plain **PostgreSQL** (Postgres 18) offers `vector` (0.8.7), so it was used and the extension installed. The SQLite file had no rows in any table (its last backup was the size of an empty schema), so nothing was copied. Railway's scheduled database backups need a Pro workspace and are off; instead the app copies the Postgres data to `/data/backups/` every night (`docs/BACKUPS.md`).

1. **Create the database.** In the Railway project, add Railway's plain **PostgreSQL** (Postgres 18 offers `vector`, as on the live copy). The server runs `create extension if not exists vector` itself on first start and stops with an error if it can't. The app backs it up nightly into `/data/backups/` on the volume (`docs/BACKUPS.md`); Railway's own scheduled backups (Pro workspaces) are a second copy off the volume.
2. **Take a fresh copy of the live data.** Signed in as a `BACKUP_OWNERS` person, Settings → Backups → **Back up now**. Do this at a quiet moment: anything written after this copy and before step 4 is not carried over.
3. **Copy it into Postgres.** In a shell on the app service (`railway ssh`), run `npm run db:copy -- /data/backups/<newest backup>.db "$POSTGRES_URL"`, with the database's private URL (`${{Postgres.DATABASE_URL}}`). It brings the schema up to date, refuses a database that already has rows, and copies everything in one transaction, printing rows per table.
4. **Switch.** In the app service's **Variables**, add `DATABASE_URL=${{Postgres.DATABASE_URL}}`. Railway redeploys; the start-up log says `Data: Postgres at <host>/<database>`.
5. **Check.** `https://<your address>/healthz` says `"ok":true`, `"storage":"postgres"` and `"backups":{"count":…}` once the first nightly copy is taken. Sign in and open a workspace, a page and a chat; run `verify.sh live`. Restores load a copy into an empty Postgres with `npm run db:copy` (`docs/BACKUPS.md`), not `npm run restore`.
6. **Keep the volume until Dylan confirms.** Leave `sandbox-data` and `WORKSTATION_DB` as they are. Going back is removing `DATABASE_URL` (the SQLite file is untouched, though it misses anything written on Postgres meanwhile). Only after Dylan confirms the Postgres copy is right is the volume detached.

### Turning on object storage

Not done on the live copy: a Railway bucket costs money and waits for Dylan's yes. Until then the live copy keeps files on its volume at `/data/files`, which survives deploys. Nothing here deletes anything; going back is removing the four `S3_*` variables (files uploaded meanwhile then stay in the bucket, unseen).

1. **Create the bucket.** In the Railway project, **New → Bucket** (Storage Buckets), in the same region as the app. Buckets are private; the app reads them with the bucket's keys and serves files itself, so nothing is made public.
2. **Point the app at it.** In the app service's **Variables**, add references to the bucket's own variables (its **Variables** or **Credentials** tab lists them; the names below are what the app reads):
   - `S3_BUCKET=${{<bucket>.BUCKET}}`
   - `S3_ENDPOINT=${{<bucket>.ENDPOINT}}`
   - `S3_ACCESS_KEY_ID=${{<bucket>.ACCESS_KEY_ID}}`
   - `S3_SECRET_ACCESS_KEY=${{<bucket>.SECRET_ACCESS_KEY}}`
   - `S3_REGION=${{<bucket>.REGION}}` (optional)
   If the bucket's page says it uses path-style URLs, also add `S3_PATH_STYLE=1`. Railway redeploys. A half-set group (some `S3_*` but not all four) stops the server at start with a message naming what is missing.
3. **Check.** `https://<your address>/healthz` says `"files":"s3"`. Open a page, drop in a picture, reload: it still shows.
4. **Move the existing files.** In a shell on the app service (`railway ssh`), run `npm run files:move`. It moves pictures still kept inline in the database into the bucket and prints how many. It does not copy files already in `/data/files` (pictures uploaded between this change and the bucket); copy that folder into the bucket with any S3 tool, keeping the same paths (`<space id>/<file id>.<ext>`), before relying on the bucket alone.
5. **Backups.** The nightly database backups do not include the bucket. Railway buckets keep their contents across deploys; turn on the bucket's own backup or versioning if one is offered.

