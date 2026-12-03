# bb-plugin-print-queue

A BB plugin for the Bambu P1S in this repo. It provides a live printer monitor, a shared print queue with the `bb print-queue` CLI, guarded printer controls (start with plate-clear confirmation, pause, resume, stop, chamber light), and "Open STL" links into the STL Viewer plugin.

- **Page:** sidebar → **Print Queue** (`/plugins/print-queue/queue`).
- **CLI:** `bb print-queue --help`. Agent-facing docs are in [`skills/print-queue/SKILL.md`](skills/print-queue/SKILL.md).
- **Settings:** `bb plugin config print-queue`. They are `repoPath` (default `/workspace/projects/3d-printing`), `monitor`, `pollSeconds` (15), `autoSync` and `controls` (true; false makes the plugin read-only).

## Layout

| Path | What |
|---|---|
| `server.ts` | Storage (`bb.storage.kv` key `jobs`), RPC, the `bb print-queue` CLI (`defineCli`), and the `p1s-monitor` background service |
| `src/queue.ts` | Job schema, reorder, status stamping, and the auto-sync `reconcile()` |
| `src/format.ts` | Zod-free parse/format helpers shared with the frontend |
| `src/printer.ts` | Snapshot schema and the child-process monitor (watchdog, backoff, abort → kill) |
| `src/control.ts` | Server-side guards for start and printer actions (`startPreflight`, `actionPreflight`), plus the runner for `p1s_control.py` |
| `src/ui-controls.tsx` | Start dialog (live checklist plus plate-clear checkbox), Pause/Resume/Stop with a Stop confirm dialog, light toggle |
| `scripts/p1s_control.py` | `start` / `pause` / `resume` / `stop` / `light`. It re-checks live state before it publishes, and `--dry-run` runs the checks only |
| `scripts/p1s_status.py` | Runs under `bin/printer-python` and imports `printer/status.py`'s `connect()`. It streams JSON lines, or one line with `--once` |
| `app.tsx` | The navPanel page, header status pill and progress badge |
| `test/` | Vitest suites. `fake-status.mjs` and `fake-control.mjs` stand in for the Python scripts. `test_p1s_control.py` tests the control script against a fake printer |

## Safety

- **Monitoring** only reads the MQTT report. `bambulabs_api`'s connect handshake sends its standard info request (`pushall`, `get_version`), the same one `printer/status.py` sends.
- **Queue buttons** and the `add`/`update`/`mark`/`move`/`remove`/`clear` commands only change queue records.
- **Printer commands** go through two layers of checks. First, `src/control.ts` checks them against the monitor's latest report, which must be under 90 s old. Then `p1s_control.py` checks a fresh report right before it publishes. Only one command runs at a time, and each one is logged to `~/.bb/plugins/print-queue/logs/plugin.log`.
  - **Start** requires `plateClear: true` (RPC) or `--plate-clear` (CLI), an idle printer (IDLE/FINISH/FAILED), no print error or HMS alert, the file on the SD card, and the right material in the mapped AMS tray. It sends the same `project_file` payload as `print_job.py --no-bed-level`, with bed levelling off unless asked.
  - **Stop** requires `confirm: true` (RPC) or `--confirm` (CLI) and an active print.
  - **Pause** only runs while RUNNING or PREPARE, and **resume** only while PAUSE.
  - **Light** sends the standard `ledctrl` command for `chamber_light`. `bambulabs_api`'s own `turn_light_on` sends a non-standard payload.
- **Read-only mode:** `bb plugin config print-queue set controls false` refuses every printer command.

## Develop

```bash
npm install --include=dev      # SDK pinned to 0.6.146 (bb 0.6.147's SDK isn't on npm yet)
npm test                       # vitest (mocked control runner; never talks to the printer)
python3 -m unittest discover -s test -p 'test_*.py'   # p1s_control.py against a fake printer
npx tsc --noEmit -p .
bb plugin build . && bb plugin reload print-queue
```

To install from this repository checkout, run `bb plugin install /workspace/projects/bb-extensions/plugins/print-queue`.

To screenshot the page headlessly on this box, run Playwright's Chromium with `LD_LIBRARY_PATH=/workspace/projects/3d-printing/tools/bambustudio/sysroot/usr/lib/x86_64-linux-gnu`. Its GTK/X libs are missing from the system otherwise.
