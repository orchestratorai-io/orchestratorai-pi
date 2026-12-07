# Click-through harness

Drives the built `dist/Pi.app` through macOS accessibility, so a verification run
is a record of real clicks rather than a claim about them. Written for
[docs/verification/2026-09-28-clickthrough.md](../../docs/verification/2026-09-28-clickthrough.md)
and kept so the next pass is repeatable.

## Why it is shaped like this

Two macOS facts drive the design:

1. **Accessibility is granted per responsible process.** A shell launched from
   `launchd` (an automated handoff, a `claude -p` job) is not in the
   Accessibility list, so `osascript` and the AX APIs refuse. `worker.sh` is
   started *inside Terminal.app* (`osascript -e 'tell application "Terminal" to
   do script "…/worker.sh"'`), and everything it runs inherits Terminal's grant.
   `r` is the client: it drops a command in `$PIDRV_DIR/in.sh` and waits for the
   worker's output. Grant Terminal (or whichever terminal you use) Accessibility
   in System Settings → Privacy & Security first.

2. **A window on another Space is invisible to `System Events`.** `Pi` opens
   full-screen, so `count of windows of process "Pi"` is `0` whenever Pi is not
   frontmost. Every `axdrv` command activates Pi before it reads the tree.

## Pieces

| File | What it does |
|---|---|
| `worker.sh` | The Terminal-hosted loop. Runs whatever `r` queues, writes stdout/rc back. |
| `r` | Client for the worker: `r <command…>`, prints its output, returns its exit code. |
| `axdrv.swift` | The driver. Walks the AX tree, clicks, types, scrolls, reads values. |
| `d` | `r … axdrv` shorthand: `d press launch.start`, `d text`, `d ids`. |
| `t` | `t <identifier> <text>` — click a field, select all, type over it. |
| `k` / `keys.scpt` | Raw keys (`esc`, `return`, `clear`) via System Events. |
| `decideloop.sh` | The shared watch-and-decide loop: answers whatever a run is waiting on — a mid-flow gate, the final review — with real clicks. |
| `runwf.sh` | One workflow end to end: select → new run → demo sample → Start, then `decideloop.sh`. |
| `screens.sh` / `screens2.sh` | The screen sweeps: assert each control is really in the live window's accessibility tree, after navigating to it with real clicks. |
| `layout.sh` | Resize the window to a laptop size and measure every name in the nav and runs columns. |
| `mkrows.sh` | Build the verification doc's workflow table from the store, so the record is generated from data rather than written from memory. |
| `reviewrun.sh` | Finishes a run that already exists: resumes it if nothing is driving it, then `decideloop.sh`. |
| `pidrv-dir.sh` | Sourced by every script that uses the harness folder: sets `umask 077` and refuses `$PIDRV_DIR` unless it is an absolute path with no `.` or `..` component to a real folder (not a symlink, also when written with a trailing `/`) owned by you with mode `700` exactly (no sticky, setgid or setuid bit). The worker also refuses an `in.sh` that is a symlink, not a regular file or not yours, removing it unrun and answering `r` with exit code 97. |
| `safe-path.sh` | A link to `scripts/safe-path.sh`, sourced first by every script here: it keeps only absolute `PATH` folders (no empty entry, `.`, `bin`, `..` component, CR or LF), so a `sqlite3`, `rm` or `osascript` planted in the current folder never runs. `cp` copies the file it points to. |

## Setup

Run these from the root of the checkout whose `dist/Pi.app` you will drive:

```sh
export PI_REPO="$PWD"
umask 077
t="${TMPDIR:-/tmp}"; export PIDRV_DIR="${t%/}/pidrv-$(id -u)"
[ -d "$PIDRV_DIR" ] || mkdir -m 700 "$PIDRV_DIR"
cp scripts/clickthrough/* "$PIDRV_DIR"/
(cd "$PIDRV_DIR" && swiftc -O axdrv.swift -o axdrv)
osascript -e "tell application \"Terminal\" to do script \"PIDRV_DIR='$PIDRV_DIR' '$PIDRV_DIR/worker.sh'\""
./scripts/build-app.sh && open dist/Pi.app
```

The worker runs whatever lands in `$PIDRV_DIR/in.sh` with Terminal's
Accessibility grant, so the folder is per user and owner-only. Every script here
sources `pidrv-dir.sh`, which sets `umask 077` and stops unless `$PIDRV_DIR` is
an absolute folder with no `.` or `..` component, not a symlink (trailing
slashes are dropped first), owned by you, with mode `700` exactly. A
shared, fixed folder such as `/tmp/pidrv` could be created first by another
account, as a symlink or group/world-writable, and whatever it then dropped in
`in.sh` would run with your Accessibility grant. If a script says `refusing`,
remove the folder it names (`rm -rf "$PIDRV_DIR"`) and run the setup again.
Without `PIDRV_DIR` set, every script uses the same default,
`${TMPDIR:-/tmp}/pidrv-<uid>`; exporting it, and passing it to the worker as
above, keeps the worker and the client on the same folder.

`runwf.sh`, `reviewrun.sh`, `screens.sh`, `screens2.sh` and `mkrows.sh` read the
app's store at `$PI_REPO/data/orchestrator.sqlite`. Without `PI_REPO` they look
two directories above the script, which is the checkout only while they run from
`scripts/clickthrough/`. Copied to `$PIDRV_DIR` that is not the checkout, so every store
query fails. Keep `PI_REPO` exported in the shell you run them from.

## Using it

```sh
$PIDRV_DIR/d ids                      # every accessibility identifier on screen
$PIDRV_DIR/d text                     # every static text, for asserting copy
$PIDRV_DIR/d press launch.start       # AXPress, falling back to a real click
$PIDRV_DIR/d click sidebar.workflow.contract-review
$PIDRV_DIR/d choose context.field.reviewer_side "Disclosing party"
$PIDRV_DIR/t  context.model "qwen3.6:latest"
$PIDRV_DIR/runwf.sh contract-review "Reviewed; proceed." 45
$PIDRV_DIR/d winsize 1280 800          # resize the window, then re-measure
$PIDRV_DIR/d truncated runs.row.<id>   # is this label actually cut off?
```

`runwf.sh` reads `data/orchestrator.sqlite` only to decide *when* to look at the
screen. Every decision it records — each gate, each final review — is a click on
the card, and it asserts the card is on screen before clicking.

## Traps worth knowing

- **`AXValue` set ≠ typed.** `AXUIElementSetAttributeValue(kAXValue…)` changes
  what a SwiftUI `TextField` displays without firing its binding, so the app's
  state never updates. Only real keystrokes (`t`) work. `axdrv set` is kept for
  reading-back experiments; do not verify with it.
- **Off-screen controls swallow clicks.** The detail pane is a `ScrollView` that
  does not implement `AXScrollToVisible`, so `Approve review` sat below the
  display edge and clicks landed on nothing — with no error. `clickEl`
  scroll-wheels the element into the visible area first. Always assert the
  post-state (the checkpoint row, the counter), never just the click's "OK".
- **Some borderless buttons ignore synthetic clicks.** `Save Markdown` only
  responds to `AXPress`. `press` tries `AXPress` first, then a click.
- **An identifier on a container replaces its descendants'.** A
  `.accessibilityIdentifier` on a row overwrites the identifiers of buttons
  inside it, so a declared identifier can be dead. `d ids` is the check.
- **`ensure` scrolls at the *window's* right edge, not the screen's.** They are the
  same thing only while Pi is full-screen. Resize it to 1280×800 and a
  screen-edge scroll goes to whatever is behind Pi, so the pane never moves and
  the click lands on nothing — silently.
- **Type with `t`, never `d type`.** `d type` posts synthetic key events that a
  SwiftUI `TextField` ignores; `t` goes through System Events. `d type` into the
  run search box reported `OK typed` and left the field empty.
- **Prove the note landed before pressing Approve.** A decision recorded with an
  empty note carries no token, and an untokened decision is indistinguishable
  from a bystander's click — so it costs the line its evidence even though the
  click worked. `type_note` reads the field back and retries.
- **Never hardcode a run id in a check.** The run a check was written against
  gets resumed, approved or deleted by a later pass, and the check then reports
  a false failure. Look one up by state instead — and exclude workflows that
  have no sidebar row (`inline` runs, created by resumes, have none).
- **The detail pane only renders a run that belongs to the active workflow.**
  Reaching a run through Inbox leaves its cards unbuilt, so asserting them there
  fails for a reason that has nothing to do with the cards.
- **AX has no "is truncated" flag.** `truncated` compares the element's drawn
  frame against the width its string needs at its own font size, counting the
  lines the frame has room for. It is the only way to check a layout claim
  without eyeballing a screenshot.
- **Sidebar sections only expose their collapse control on hover:**
  `d hover AXHeading Litigation` then `d click NSOutlineViewShowHideButtonKey`.
- **One live run disables Start for every other workflow.** So a run the harness
  fails to finish does not fail one line of the record — it fails every line
  after it. That is why the gate and final-review logic is in one shared
  `decideloop.sh` instead of duplicated: the first pass lost four hours to a
  `reviewrun.sh` that only knew how to answer a final review, meeting a run that
  had stopped at a mid-flow gate. When `runwf.sh` reports that Start never
  became enabled, it now names the run still holding the app.
