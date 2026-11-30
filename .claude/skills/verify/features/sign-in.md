# Sign in and start a workspace

A new person signs in by name on a local server and starts a workspace, which opens with its list of chats, pages and agents.

## Sub-features

- `sign-in-name` signs in with a name (local servers; production uses Google).
- `sign-in-start` starts a workspace on the way in.

## How to get to it (user POV)

- Open the app signed out. Type a name, choose **Continue**, type a workspace name, choose **Start**.

## Driving it with drive.mjs (journey `sign-in`)

Preconditions:

- Doctor passes; the database is empty.

- **Name.** `getByPlaceholder('Name').fill('Verify')`, then `getByRole('button', { name: 'Continue' })`.
- **Workspace.** `getByLabel('Workspace name').fill('Verify <stamp>')`, then `getByRole('button', { name: 'Start', exact: true })`.
- **Proof.** `getByRole('navigation', { name: 'Space', exact: true })` appears, and `.space-name` shows the workspace name.

## Gotchas

- The app asks `/api/me` before sign-in and gets a 401. That console error is expected, not a failure.
- On the live site this screen offers only Google, so this journey runs locally only.
