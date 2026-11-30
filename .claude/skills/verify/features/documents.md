# Write a document

A person makes a document, types in it, sees it saved, and finds the text still there after a reload.

## Sub-features

- `doc-new` makes a document from **New page**.
- `doc-save` saves as you type.
- `doc-persist` keeps the text across a reload.

## How to get to it (user POV)

- In the list: **New page** → choose **Document** → type a title → **Create**.

## Driving it with drive.mjs (journey `document`)

Preconditions:

- Signed in, in the run's workspace.

- **New page.** Bring the list out (hover `.space-rail`), then `getByRole('button', { name: 'New page', exact: true })`. In the form `getByRole('form', { name: 'New page' })`, choose radio `^Document`, fill `Title` with `Verify brief`, and choose **Create**. The form detaches and `.pane-title input` appears.
- **Type.** Click `.tiptap` and type `Verify note <stamp>`. `getByText('Saved')` appears.
- **Proof.** Reload. The app reopens the page by itself; if it doesn't, open `Verify brief` from the list. `.tiptap` contains the typed text.

## Gotchas

- Move the pointer off the thin rail after **Create**, or the list stays over the page and blocks clicks.
