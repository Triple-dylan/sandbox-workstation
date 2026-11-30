# Add up a sheet

A person makes a sheet, types two numbers and a `=SUM`, sees the total, and finds it still there after a reload.

## Sub-features

- `sheet-new` makes a sheet from **New page**.
- `sheet-formula` works out `=SUM(A1:A2)`.
- `sheet-persist` keeps values across a reload.

## How to get to it (user POV)

- In the list: **New page** → choose **Sheet** → type a title → **Create**. Click a cell, type, press Enter.

## Driving it with drive.mjs (journey `sheet`)

Preconditions:

- Signed in, in the run's workspace.

- **New sheet.** As in [documents.md](documents.md), with radio `^Sheet` and title `Verify sums`.
- **Type.** For `A1`=`2`, `A2`=`3`, `A3`=`=SUM(A1:A2)`: `getByLabel('<cell>', { exact: true }).click()`, type, press Enter.
- **Proof.** `input[aria-label="A3"]` shows `5`. Reload; the sheet reopens and `A3` still shows `5`.

## Gotchas

- Each cell is an `<input>` labelled with its name (`A1`). While a cell is being edited it shows the formula, not the total.
- The list slides out over column A if the pointer stays on the thin rail.
