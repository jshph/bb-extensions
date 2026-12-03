Watch the Bambu P1S print live and keep one shared print queue for every
thread in the 3D printing project.

## What you get

- A **Print Queue** page in the sidebar. It has a live print card (state,
  progress, layer, ETA, nozzle and bed temps, AMS spools, errors), the ordered
  queue with reorder, remove and mark controls, and recent history.
- **Open STL** on every job, which opens the part in BB's STL viewer.
- A `bb print-queue` command that agents use to register staged prints and
  check printer status.
- Printer controls: **Start print** on a queued job (it checks the printer is
  idle, error-free and loaded with the right spool, and asks you to confirm the
  plate is clear), **Pause / Resume**, **Stop** (asks first) and a **chamber
  light** toggle.
- A progress badge (`73%`) on the sidebar entry while a print runs.

## How it works

The plugin keeps one LAN MQTT connection to the printer for status, using the
project's own `bin/printer-python` and `printer/status.py`. When the printer
starts, finishes or fails a queued file, the queue updates itself. Printer
commands are sent only when you press a control or an agent runs one of the
explicit commands. You can turn them off entirely with the `controls` setting. Queue records live in this plugin's
storage on the BB server.
