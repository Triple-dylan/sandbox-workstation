# Two-way sync with Markdown folders

`sandbox-sync` keeps a folder of Markdown files and a Sandbox workspace (or one folder in it) in step, both ways. Use it for a knowledge base kept as files (like Mimir's Well), a repo's docs, or an outside agent's own memory folder (Hermes, Codex and others keep theirs as Markdown). Edit a file and the page changes in Sandbox; edit the page and the file changes.

It runs beside the files and talks to Sandbox through the outside-agent API as an agent seat (`docs/OUTSIDE-AGENTS.md`), so it reads and writes exactly what that seat may, and its changes carry the seat's name.

## Set it up

1. In Sandbox, make an agent seat for it in the workspace (New agent → "Runs elsewhere") and copy its token. To let edits land at once rather than as suggestions, turn on Page changes on the seat's page. To sync into your private space instead, make a folder there and choose it under Your private space on the seat's page; then `init` with your private space and `--folder` that folder (or one inside it).
2. Beside the files, with Node 22.18 or later and this repository checked out:

```sh
export SANDBOX_TOKEN=sbx_...
node workstation/sync/cli.ts init ~/mimirs-well --url https://your-sandbox.example --space "Well"
node workstation/sync/cli.ts run ~/mimirs-well
```

`init` takes the workspace by name or id, and `--folder <name or id>` to mirror one folder instead of the whole workspace. `--private` makes docs from new files private to the seat (an agent's memory, say) instead of shared with the workspace. It writes `.sandbox/sync.json`; the token is never saved.

`run` syncs once. `run --watch 60` keeps going, once a minute. It exits with 2 when a conflict is waiting for a person. `npm run sync -- run <dir>` in `workstation/` does the same.

## A git repo, kept in step on its own

For a repo like Mimir's Well, `run --git` pulls the repo, syncs, commits what changed in the folder ("Sync with Sandbox: 2 from Sandbox, 1 to Sandbox") and pushes. The sync state is committed with the files, so any machine or CI run carries on where the last one stopped.

To have GitHub do it with nobody's computer on, copy `workstation/sync/github-action.yml` into the repo as `.github/workflows/sandbox-sync.yml`, commit `.sandbox/sync.json` from `init`, and add the seat's token as the repository secret `SANDBOX_TOKEN`. It runs every 15 minutes, after each push to `main`, and on demand. A run that meets a conflict commits the file with its markers and goes red, so you hear about it.

Paths the sync should leave alone (a README, generated indexes) go in `"ignore"` in `.sandbox/sync.json`, relative to the folder, like `["README.md", "generated/"]`.

For a knowledge base with its own rules (Mimir's Well links by file name and wants a header on every note), two more settings shape the files made from new Sandbox pages:

- `"names": "slug"` names them `gift-ideas.md` rather than `Gift Ideas.md`, never reusing a name that a file anywhere in the folder has (`gift-ideas-2.md`). Existing files keep their names; a title change renames the heading, not the file, so links by name keep working. Directories for new Sandbox folders still take the folder's title.
- `"header"` is the front matter they start with, like `"title: {title}\ntype: note\nupdated: {date}\nprivacy: private"`; `{title}` and `{date}` are filled in.
- `"fields": true` keeps each file's front matter as the page's fields in Sandbox, editable on either side, and each file's name (without `.md`) as the name other pages link to it by with `[[name]]`. Fields go both ways name by name: a field changed on one side wins, and where both sides changed the same field, Sandbox's value is kept and the run says so. Only plain `name: value` lines count; a header with nested values or lists over several lines stays in the file only. Lines whose value didn't change are left exactly as written. Changing fields needs edit access; without it the run says so once.

`init` keeps these, the ignore list and the address when it runs again. A repo can commit a `.sandbox/sync.json` with only those and have its first CI run call `init` to fill in the rest. Without `--space`, `init` takes the folder of your private space opened to the seat.

## What maps to what

- A Sandbox folder is a directory; a doc is a `.md` file named after its title. Sheets, decks and canvases stay in Sandbox.
- A file's first `# Heading` is the page's title, so renaming either side renames the other. A file without one is titled by its name when it first goes up.
- Front matter (the YAML between `---` lines at the top) stays in the file, and is shown in Sandbox only with `"fields": true`.
- Obsidian-style `[[links]]` stay as they are. Sandbox's editor saves them with escaped brackets (`\[\[link\]\]`); the sync puts them back when it writes the file. Other Markdown may come back in the editor's own style (`-` bullets, say) after a page is edited in Sandbox.
- New files become docs, in a folder made for their directory. New pages become files.
- Moving a file to another directory moves the page; moving a page moves the file. Renaming a folder in Sandbox renames the directory.
- Deleting a file archives the page (it stays in Sandbox's archive). A page deleted or archived in Sandbox removes the file, unless the file changed since, when it goes back up as a new doc.
- The first time, a file and a page with the same title in the same folder are linked rather than doubled.

`.sandbox/state.json` holds what both sides looked like at the last sync. Keep it with the files (commit it, in a repo): it is how the next run, on any machine, tells which side changed.

## When both sides changed

A side that changed alone wins. A doc changed on both sides is merged line by line (with `git merge-file`), and the merged text goes to both sides. When the same lines changed on both sides, the file gets conflict markers, `<<<<<<< yours` … `=======` … `>>>>>>> Sandbox`, and is left out of the sync until someone edits it into shape; then it goes up. Without git installed, Sandbox's version is saved beside the file as `<name>.sandbox.md`; delete that copy once the file is right.

Every edit is sent with the page's last-seen time, so one that meets a newer save in Sandbox changes nothing; the sync merges with the newer text and sends again. Nothing is overwritten that the sync hasn't seen.

## Without edit access

Until the seat's owner turns on Page changes, an edit to an existing doc goes as a suggestion in the page's discussion, and a new file as a new-doc suggestion in the workspace's main chat. Each is sent once and waits; when a person accepts, the next run catches up, and an accepted new doc is linked to its file. Making folders, moving, renaming and archiving need edit access, and the sync says so when it can't.
