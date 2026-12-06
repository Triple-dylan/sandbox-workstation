# Canvas and page goals: review, 2026-12-05

_A review and a plan, no fixes. Dylan: "how do we feel about the canvas, feel like there are some things we can improve. like how the interactions and modules react. along with the goals features on pages"._

## How this was checked

- Code read on `main` at `0890f1f` (#191): `src/pages/CanvasPage.tsx`, `shared/canvasOps.ts`, the canvas parts of `server/store.ts` (create, update, delete, restore, `applyCanvasChange`), `server/agents/checks.ts`, `server/agents/engine.ts`, `server/live.ts`; for goals `src/features/plan/{Plan,PageGoals,Initiatives}.tsx`, `src/pages/Pane.tsx`, `src/pages/ProjectPage.tsx` and the goal routes in `server/app.ts`.
- Run: a fresh build of `origin/main` started by the verify skill (`verify.sh launch`), SQLite, name sign-in, OpenAI key present. Labelled example data was seeded ("Example canvas (review seed)", "Example launch brief (review seed)", "Example initiative: public beta", stickies and goals starting "Example"). Driven with Playwright in Chromium at 1440×900, the way a person would: tools, clicks, drags, ⌘-wheel, keys, a second browser on the same canvas, the agent with the real model (gpt-6-luna).
- Numbers are from that local run unless marked otherwise. Local requests take 50 ms or less, so local timings flatter the live site. From this machine the live `/healthz` answers in about 250 ms (five tries: 450, 249, 251, 256, 259 ms); live timings below are worked out from that and marked _estimate_. The live site wasn't signed in to.
- Screenshots are in [`review/canvas-goals-2026-12-05/`](review/canvas-goals-2026-12-05/).

## Findings, by impact

### 1. Goal controls are squashed and unreadable (goals, tasks, initiatives)

**What happens now.** In every goal row, the status, initiative, owner and agent controls are 22 px wide, and their labels spill out and overlap: "ExampleDoinitiativeOwnerAgent" ([23b-goals-zoom.jpg](review/canvas-goals-2026-12-05/23b-goals-zoom.jpg), [23-goals-set.jpg](review/canvas-goals-2026-12-05/23-goals-set.jpg)). The task board on the project page and an initiative's owner have the same problem ([29-project-task.jpg](review/canvas-goals-2026-12-05/29-project-task.jpg)). The cause is the rule `.plan-meta button { width: 22px; display: grid }` in `src/styles/app.css`, meant for the small arrow and bin buttons. It also catches `Choice`, which is a `<button class="choice">`, and `.plan-meta .choice` only sets a `max-width`. The browser tests pick these controls by their accessible names, so they pass while nobody can read the controls.

**Why it matters.** You can't see what a goal stands at, whose it is or which initiative it serves without opening each menu. It's the first thing anyone sees when they open goals.

**Change.** No labels: Dylan, 2026-12-05: "features dont need labels - avoiding clutter, and not assuming the users lack of intelligence equally so." A control shows only its value once one is set (a status mark, the owner's face, the initiative's name, the date) and nothing at all while unset. The row's menu sets the rest, and hovering shows what each one is. No placeholder words ("Owner", "Agent", "Initiative") and no empty `mm/dd/yyyy`. Limit the 22 px rule to the icon buttons and let value chips size to what they show. Add a check to `tests/e2e/goals.test.ts` that a set value shows in full and an unset field shows nothing.

### 2. Nothing on a canvas can be undone except a removal

**What happens now.** I moved a shape 119 px and pressed ⌘Z: it stayed 119 px away. Resizing, rewording, recolouring and an agent's applied change have no undo either. A removal shows a toast with Undo, and that undo loses arrows (finding 3).

**Why it matters.** Good canvas tools let people try things because they can step back. Without undo, one slip on a shared board means rebuilding by hand, and an accepted agent change can only be taken apart piece by piece.

**Change.** Keep an undo/redo stack per canvas per person in the client, covering your own actions: create, move (including group moves), resize, text, style, remove. ⌘Z and ⇧⌘Z replay the inverse through the same routes. An applied agent change goes on the stack as one step, and its feed card gets an "Undo" while it is the latest change.

### 3. Removing a piece loses its arrows for good, and every member reloads everything

**What happens now.** I removed the pink sticky, which had an arrow, then pressed Undo on the toast. The sticky came back and the arrow didn't (checked in `/api/snapshot`: arrow gone, sticky present; [06-deleted-with-arrow.jpg](review/canvas-goals-2026-12-05/06-deleted-with-arrow.jpg)). `deleteResource` also removes arrows and cards joined to the piece, but `restoreResource` restores only the piece itself. Both send `touched: { spaces }`, which `server/live.ts` turns into a `resync` for every member of the space. So removing one sticky makes every open browser in the workspace fetch the whole snapshot again.

**Why it matters.** Undo that puts back only part of what it took looks broken. A full resync on every removal is the kind of whole-workspace refetch that #200/#201 removed elsewhere.

**Change.** Record what went with a removal (one batch id on the removed rows) and restore the batch together. Report removal and restore as changes to those resources, with `gone` for removals, instead of `spaces`.

### 4. Zoom moves the board away from your pointer, pinch is far too fast, and a big board doesn't fit

**What happens now.**
- One ⌘-wheel step with the pointer on the diamond (800, 315) zoomed 80% → 90%, and the diamond's centre moved to (892, 376), about 110 px from where the pointer stayed. The zoom changes the scale without moving the scroll position to keep the point under the pointer.
- Every wheel event counts as a 10% step, whatever its size. Ten small trackpad-pinch events (deltaY −4 each) went 80% → 160%, the limit.
- The zoom range is 30–160%, Fit stops at 35%, and the board is a fixed 4800×3200 with nothing allowed above or to the left of 0. With 300 stickies, Fit can't show them all ([09-300-fit.jpg](review/canvas-goals-2026-12-05/09-300-fit.jpg)).

**Why it matters.** Zooming is how people move around a board. When the thing you aimed at slides away and a light pinch jumps to the maximum, the canvas feels jumpy, which is what Dylan described.

**Change.** Zoom around the pointer: keep the board point under it fixed by adjusting `scrollLeft/Top`. Scale by the size of the movement (`zoom *= Math.exp(-deltaY * k)`), not fixed steps. Widen the range to about 10–400%. Add ⇧1 for fit and ⇧0 for 100%. Later, let the board grow in every direction (an origin offset in the client), so Fit and placement are not stuck against 0, 0.

### 5. No way to pan by hand; Space and the arrow keys do something else

**What happens now.** Holding Space and dragging scrolled the board down by a screen (783 px), because Space scrolls the scroller, and the drag selected or moved things. A middle-button drag does nothing. The arrow keys scroll the view (a selected note "moved" −80 px on screen because the view scrolled 80 px) instead of nudging the selection. Two-finger scroll and scroll bars still work, but #193 hid the scroll bars.

**Why it matters.** Space-drag to pan and arrow-key nudging are habits from every canvas tool (Figma, Miro, FigJam, tldraw). Breaking them makes the board feel unpredictable.

**Change.** Space or middle-button drag pans (a grab cursor, no selection), and Space doesn't scroll. With something selected, the arrow keys move it 8 px (the grid), or 1 px with Shift, saved as one batched move. With nothing selected they pan.

### 6. The board rescales itself whenever the space around it changes

**What happens now.** Until you zoom by hand, a `ResizeObserver` refits the board on any size change. In one session the same board went from 80% on opening, to 68% while the agent's reply grew in the rail, to 52% when the Goals strip opened above the canvas ([01-open.jpg](review/canvas-goals-2026-12-05/01-open.jpg), [14-agent-applied.jpg](review/canvas-goals-2026-12-05/14-agent-applied.jpg), [24-canvas-goals.jpg](review/canvas-goals-2026-12-05/24-canvas-goals.jpg)).

**Why it matters.** Everything on the board jumps in size and position while you aren't touching it.

**Change.** Fit once when the canvas opens. After that, keep the zoom and the board point at the centre of the view while the room changes size.

### 7. Agent canvas edits: no preview, no undo, and a narrow set of moves

**What happens now.** I asked my agent for a "Risks (example)" section with three stickies, joined to the decision shape. A suggestion arrived in 5.1 s.
- The reply says "Shall I go ahead?" and also shows Apply, Show me and Decline: two ways of asking ([12 → 13](review/canvas-goals-2026-12-05/13-agent-showme.jpg)).
- **Show me changes nothing on the board.** The screenshot after pressing it shows the same board ([13-agent-showme.jpg](review/canvas-goals-2026-12-05/13-agent-showme.jpg)). Only `create-doc` suggestions get a ghost on the canvas (`pending` in `CanvasPage.tsx`).
- Apply made the pieces appear in two bursts (7 pieces, then 11 pieces 81 ms later). `applyCanvasChange` makes each piece with its own write outside one transaction, so each is a separate live change.
- The new arrow runs straight through the document card and a sticky to reach the new section ([14-agent-applied.jpg](review/canvas-goals-2026-12-05/14-agent-applied.jpg)). Arrows join box centres in straight lines, with no attachment points or routing.
- There's no Undo afterwards (finding 2).
- An agent can only add, reword or recolour pieces and draw arrows (`CanvasChange` is `add`/`change`/`connect`). "Tidy this board", "group these" or "remove the duplicates" can't be done.
- `layoutAdds` makes a frame taller to fit new pieces but doesn't move what sits under it, so a full frame can grow over its neighbours (read in code; not seen in this run).

**Why it matters.** Agents working on the canvas is a big part of what makes this canvas different. People should see where a change will land before they accept it, and be able to take it back.

**Change.** Draw a pending `edit-canvas` as faint ghosts at the places `layoutAdds` will use, and make Show me scroll to them and select them. Apply in one transaction as one live change. Give arrows side anchors (the nearest side's midpoint) and route them around boxes in the way. Later, add `move`, `remove` and `arrange` operations, still placed by code and not by the model; this needs `npm run eval` before and after.

### 8. A group move is one request per piece, and others see it only on release

**What happens now.** Dragging six selected pieces sent six `PATCH /api/resources/:id` requests. A second browser on the same canvas saw nothing during a 150 px drag (0 px movement). The pieces jumped there 48–58 ms after release, arriving one at a time.

**Why it matters.** A canvas is "arranged together" (DECISIONS). Things that teleport on release, and arrive piece by piece, feel laggy and unclear to the other person. If one of the six requests fails, the group ends up split.

**Change.** Add one batched route (`PATCH /api/canvas/:id/placements`) that saves every placement in one transaction and sends one change. While a drag is in progress, send the moving pieces' positions over the existing cursor channel (not stored, about 20 a second) so others see the drag live.

### 9. New pieces and goals wait for the server before they appear

**What happens now.** A new sticky shows once its `POST` has answered and the change has come back over the live stream: 48 ms locally. Goals took 52–65 ms. Nothing is shown before then. Live, that's about two round trips (_estimate_ ~0.5 s from the 250 ms `/healthz`).

**Why it matters.** Placing a sticky and seeing it half a second later feels like lag, and the same goes for each goal you add.

**Change.** Show new canvas pieces, placement changes and new or changed goals at once with a temporary id, and swap in the server's record when it arrives (or roll back with the error). Moves already do this through `moving`; extend the same idea to creates and patches.

### 10. Stacking is creation order, and new pieces land on top of others

**What happens now.** Nothing controls what sits on top. An older sticky dragged onto a newer one stays underneath ([04-group-moved.jpg](review/canvas-goals-2026-12-05/04-group-moved.jpg)). The toolbar's page, picture and plan buttons drop the new piece at the middle of the view, on whatever is there: the plan card landed on the document card ([25-canvas-plan-card.jpg](review/canvas-goals-2026-12-05/25-canvas-plan-card.jpg)).

**Change.** Add a `z` value. What you drag or create comes to the front, and the right-click menu gets "Bring to front" and "Send to back". Place toolbar-made pieces at the nearest free spot near the centre, using the same free-space search as `layoutAdds`.

### 11. Missing basics compared with good canvas tools

Checked in this run: ⌘C/⌘V and ⌘D add nothing (0 pieces). Duplicate exists only in the right-click menu, for one piece. Not tried in this run, from reading the code:

- Moves snap to an 8 px grid only, with no alignment guides or snapping to other pieces' edges and centres.
- Resizing works only from the bottom-right corner, with a 9×9 px handle. There's no aspect lock for pictures (pictures stretch).
- Arrows have no labels, styles, elbows, or way to move an end to another piece. A selected arrow's toolbar is drawn at board position (16, 16), which is off screen once you've scrolled.
- Several selected pieces can't be recoloured or restyled together. There's no locking.
- Frames are the only grouping. A piece belongs to a frame if its centre is inside it at the moment the drag starts. Nothing highlights a frame when you drop into it.

**Change.** Copy, paste and ⌘D for the selection (with arrows between copied pieces), resize handles on every side and corner (Shift to keep proportions, on by default for pictures), alignment guides while dragging, a frame that lights up as you drop into it, and arrow ends that can be dragged.

### 12. The floating chrome covers the board

**What happens now.** The tool bar floats over the board's left edge. After Fit, a frame's title sat under it ([06-deleted-with-arrow.jpg](review/canvas-goals-2026-12-05/06-deleted-with-arrow.jpg)). The "N selected. Ask your agent…" message sits over the top of the board, over a note in [09-300-fit.jpg](review/canvas-goals-2026-12-05/09-300-fit.jpg).

**Change.** Count the tool bar's width and the message's height as padding when fitting and placing. Show the selection hint in the rail (which already says "Looking at N selected") instead of on the board.

### 13. Goals: two lists on a canvas, two ways to say done, and two lines per goal

**What happens now.**
- On a canvas, the Goals strip held the canvas's goal while the Plan card on the board said "No steps yet" ([25-canvas-plan-card.jpg](review/canvas-goals-2026-12-05/25-canvas-plan-card.jpg)). The card shows the space's plan (goals with no page), and its tool button is called "Add the plan". People will read both as the canvas's goals.
- Each goal has both a done checkbox and a To do / Doing / Done status. The counter on the Goals button ("1/3") ignores Doing.
- Each goal takes two lines with seven controls always showing, including an empty `mm/dd/yyyy`. Three goals made a 224 px strip above the document. On a canvas, opening the strip also rescaled the board (finding 6).
- Hiding goals isn't remembered: after hiding them on the brief, going to the canvas and coming back, they showed again.

**Change.** One line per goal, with no labels (finding 1): a status mark (click to move it along), the title, and the owner's face, initiative and date only when set. Everything else is in the row's menu. Show Doing on the Goals button without adding words, for example as a small ring that is part full. On a canvas, make the card show that canvas's goals (or call it "Space plan" and leave it out of the canvas tools). Remember per person and page whether the strip is hidden, in local storage.

### 14. Goals belong to one page and can't point to others

**What happens now.** A goal has one `resourceId`. There's no way to say "this goal is served by the canvas and the brief", or to see on the brief a goal set on the project page. The project page gathers goals from other pages by initiative, and that is the only way they connect. Goals the agent suggests come with no initiative, owner or date, even when the page has one obvious initiative, and nothing marks an accepted goal as an agent's suggestion.

**Why it matters.** "Link pages" is part of how goals were meant to work. Today the only link is the initiative.

**Change (needs a decision, see below).** Give a goal a list of pages that serve it, shown as page icons (no label) that open the page beside, with the goal showing read-only on those pages. Agents fill in the initiative when the page's other goals share one, and accepted goals keep "suggested by …".

## Open decision for Dylan

- **Can a goal be linked to more pages than the one it's on?** Proposed: yes, linked pages show it read-only and the agents of those pages read it. Without that, findings 13 and 14 stay within one page and linking happens only through initiatives.

## Plan: small PRs, in order

1. **Goal controls without labels**: values only when set, nothing when unset, the rest in the row's menu, and the CSS scope fix (finding 1). Small.
2. **Zoom that stays put**: zoom around the pointer, pinch scaled by movement, 10–400%, fit only on open, ⇧1 and ⇧0 (findings 4 and 6).
3. **Pan and nudge**: Space or middle-drag pans, arrow keys nudge the selection (finding 5).
4. **One write per gesture**: batched placement route, removal and restore as one batch with its arrows, piece-level live changes instead of space resync (findings 3 and 8, first half).
5. **Undo and redo on the canvas**, including undoing an applied agent change (finding 2). Builds on 4.
6. **Live drags**: moving positions over the cursor channel (finding 8, second half).
7. **Optimistic pieces and goals** (finding 9).
8. **Agent canvas preview**: ghosts, Show me that shows, apply in one transaction, arrows with side anchors (finding 7). Run the eval if the prompt changes.
9. **Goal rows on one line**: one status mark, Doing shown on the Goals button, hidden state remembered, the plan card on canvases (finding 13).
10. **Stacking and free placement**: `z`, front/back, toolbar pieces placed in free space, chrome as padding (findings 10 and 12).
11. **Canvas basics**: copy/paste/⌘D, handles on every side, aspect lock, alignment guides, frame drop highlight, draggable arrow ends (finding 11). Probably two PRs.
12. **Goals linked to pages and agent goals with initiative** (finding 14), after Dylan decides.
13. **Agent canvas moves**: `move`, `remove` and `arrange` operations, with the eval run before and after (finding 7, last part).

## What was and wasn't tried

Tried in the running app: placing a sticky with the tool and typing on it; dragging one piece; selecting with a box and moving six pieces together; ⌘-wheel zoom and a simulated trackpad pinch; Fit; Space-drag, middle-drag, wheel and arrow keys; ⌘Z, ⌘C/⌘V, ⌘D; removing a joined sticky and pressing Undo; 300 stickies, with a frame-cost measure while dragging (1.5 ms of script per pointer move, fine locally); a second browser watching drags; asking the agent for a canvas change, Show me and Apply; the Goals button on a document and on a canvas, adding goals, setting status and initiative, hiding and coming back; the Plan card; the project page with an initiative and a task; the agent suggesting a page goal, then Add.

Not tried: the live site (no sign-in); two different people at once (both browsers were the same person); Postgres (the run used SQLite); touch devices and real trackpad hardware (the pinch was simulated with ⌘-wheel events); pictures, shared windows, comments on pieces, and live document/sheet cards beyond looking at one; resizing with the mouse; arrows made with the arrow tool by hand (the seeded arrow was made through the API); the agent's "Fill it in" and "Rewrite these"; dragging task cards between columns; dark mode; narrow windows.
