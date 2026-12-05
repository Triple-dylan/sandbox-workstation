# PR queue

_Re-checked 2026-12-04 against `main` at #189; done items removed._ One line per piece of work still to do, in the suggested order. When a PR lands, remove its line here in the same PR. Before starting one, check `gh pr list`: a number in brackets is an open PR for that line, so continue it rather than starting again.

## Next, in order

1. **Re-run the agent evals against the live model.** `evals/run.ts` has nine cases; the last recorded live run was 6/6 on 2026-11-24, before the sheet, hand-off and privacy cases were added. Fix whatever fails before building more on agents. *Check, may not need a PR.*
2. **Email sign-in** for someone who has lost their device, through an email service such as Resend (WEBAPP 1). (#186)
3. **Live updates that send changes**, not a full refetch (WEBAPP 2).
4. **Error reporting.** Nothing reports server or browser errors today.
5. **One "Waiting for you" place** for every proposal waiting on you (audit C2). Today each page shows how many are waiting on you; there is no single list.
6. **A teammate's own agent shows whether it is free** before you ask it (audit D3). Teammates already see when any agent is working and on which page, and seats show connected or last seen.
7. **PDF import** (WEBAPP 5).
8. **Saved graph views, saved questions and seen pages on the server**, not only in the browser (`src/app/saved.ts` keeps them in `localStorage`).
9. **A TURN relay for window sharing** across office networks (WEBAPP 4).
10. **Document and file connectors** (Google Docs, Word on OneDrive, Drive, OneDrive), chosen by what real projects use (audit G5). Only when there is demand. Sheets, Excel and GitHub issues and pull requests are already connectors.
