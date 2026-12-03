---
name: print-queue
description: Register, track, start and control Bambu P1S print jobs with `bb print-queue` (shared queue, live printer status, start/pause/resume/stop, chamber light, Open-in-STL-viewer links). Use whenever you slice/stage a print, a print starts or ends, the user wants a print started/paused/stopped, or someone asks what the printer is doing.
---

# Print queue (`bb print-queue`)

One shared queue for the Bambu P1S, visible to every thread and on the
**Print Queue** page in BB's sidebar. The page shows live printer progress,
the ordered queue, and recent history, and each job has an **Open STL** link
into BB's STL viewer.

**Queue edits never touch the printer.** `add`, `update`, `mark`, `move`, `remove` and
`clear` only change queue records. Marking a job `printing` doesn't start anything.
**Printer commands** are separate, explicit commands: `start`, `pause`, `resume`, `stop`
and `light`.

### Rules for printer commands

- **`start` needs the user's go-ahead.** Ask the user to confirm the build plate
  is clear, then pass `--plate-clear`. Never pass it on your own judgement: nothing
  on the printer can sense the plate. To check without starting, use `--dry-run`.
- **`stop` needs `--confirm`.** Stop only when the user asked to. A stopped print
  can't be resumed, and its job is marked `cancelled`.
- `pause`, `resume` and `light` are harmless, but only use them when they're asked for
  or clearly useful.
- Every command checks the printer's live state first, and the control script
  checks again right before it publishes. A refusal lists the failed checks.

## When to use it

- **You staged or sliced a job the user intends to print.** Add it right after
  `stage_job.py` uploads it (or after slicing, if it isn't uploaded yet):
  `bb print-queue add "<title>" --file <sd-name>.3mf --stl <part>.stl --material "PETG black" --slot A4 --est 34m --grams 20`
  `--thread` defaults to your own thread, so the page links back to you.
- **A print is already running and isn't in the queue.** `status` will flag it.
  Add it with `--status printing`.
- **Someone asks what the printer is doing.** Run `bb print-queue status`, or
  `--fresh` to read the printer now instead of using the monitor's last report.
- **The user wants a queued job printed now.** After they confirm the plate is
  clear: `bb print-queue start <id> --plate-clear`. It checks that the printer is
  idle, that there's no print error or HMS alert, that the file is on the SD card,
  and that the AMS slot holds the job's material type. Then it starts the file
  with bed levelling **off** (`--bed-level` turns it on). The job becomes `printing`.
- **A job finished, failed or was abandoned.** Auto-sync usually records this
  (see below). Otherwise run `bb print-queue mark <id> done|failed|cancelled`.

## Commands

```bash
bb print-queue status [--fresh] [--json]          # live P1S + queue summary
bb print-queue list [--all] [--json]              # printing, queued, recent (--all = full history)
bb print-queue show <id> [--json]
bb print-queue add "<title>" [--file X.3mf] [--stl path.stl] [--material M] [--slot A1-A4|ext]
                  [--est 2h40m] [--grams 144] [--thread thr_…] [--notes …]
                  [--status queued|printing] [--position N] [--force]     # alias: enqueue
bb print-queue update <id> [any add field] [--title …]   # pass "" to clear a field
bb print-queue mark <id> queued|printing|done|failed|cancelled
bb print-queue active [<id>]                      # show the active job + progress, or mark <id> printing
bb print-queue move <id> up|down|top|bottom|<N>   # reorder queued jobs
bb print-queue remove <id>                        # alias: rm
bb print-queue clear [--keep N]                   # drop finished jobs from history

# printer commands (see the rules above)
bb print-queue start <id> --plate-clear [--bed-level] [--dry-run] [--ams-map 2,0]
                  [--ignore-hms] [--ignore-error CODE]
bb print-queue pause | resume
bb print-queue stop --confirm
bb print-queue light on|off|toggle
```

- A unique prefix of a job id works anywhere an id does.
- `--file` is the **SD-card name** the printer reports (what `stage_job.py`
  uploaded as `<remote.3mf>`). Auto-sync matches on this, ignoring case and
  `.gcode.3mf` / `.3mf`.
- `--stl` can be absolute or relative to your cwd. It is recorded with your
  thread's machine, so the page opens the right file. Point it at the
  print-oriented STL in `models/<name>/stl/`.
- `--slot` uses the printer-screen labels **A1–A4**. `print_job.py`'s AMS
  mapping is 0-based, so mapping `3` is slot `A4`. The page shows the live
  spool in that slot and warns if its material doesn't match.
- `start` needs the job's `--file` already on the SD card (`stage_job.py` uploads
  it) and a `--slot`. Its type check uses the first word of `--material` (`PLA white`
  → `PLA`). For multi-filament jobs, pass `--ams-map` with the 0-based trays in
  filament order. That skips the type check.
- `--ignore-hms` and `--ignore-error CODE` are only for stale alerts the user has
  already cleared on the printer screen.
- `add` refuses a second open job with the same `--file`. Use `update`, or
  `--force` if you really mean a reprint.

## Auto-sync (monitor)

The plugin keeps one LAN MQTT connection to the P1S for status (through
`bin/printer-python` and `printer/status.py`) and reports every 15 s:

- When the printer starts printing a queued job's file, the job becomes `printing`.
- When the printer reports `FINISH` or `FAILED` for a printing job it saw
  running, the job becomes `done` or `failed`. History marks these `(auto)`.

If the printer is offline, the page and `status` say so and the monitor
retries with backoff. Settings, under `bb plugin config print-queue`:
`repoPath` (default `/workspace/projects/3d-printing`), `monitor`,
`pollSeconds`, `autoSync`, and `controls` (false makes the plugin read-only: every
printer command is refused).

## In the UI

The **Print Queue** page has the same controls. Use **▶** on a queued job to open the
Start dialog: a live preflight checklist, a required "The build plate is clear"
checkbox, and an optional bed-levelling checkbox. The live card has Pause or Resume,
Stop (with a confirmation dialog) and a chamber-light toggle.
