"""READ-ONLY P1S status reporter for the Print Queue BB plugin.

usage: printer-python p1s_status.py <repo>/printer [--once] [--interval SECONDS]

Reuses printer/status.py's connect() (which loads the access code from
printer/.env without printing it), then writes one compact JSON object per
line to stdout. It never publishes a command to the printer: no pushall, no
start/stop/pause, no light or fan control. It only reads the MQTT report the
printer already pushes.

--once      emit one snapshot and exit (used by `bb print-queue status --fresh`)
default     stream a snapshot every --interval seconds until stdin closes
            (the plugin holds stdin open; when the plugin dies, we exit)
"""
import json, os, sys, threading, time

# The plugin parses stdout line by line, so anything the library prints must
# not land there. Keep the real stdout for our JSON and route print() noise to
# stderr.
OUT = sys.stdout
sys.stdout = sys.stderr


def emit(obj):
    OUT.write(json.dumps(obj, separators=(",", ":"), default=str) + "\n")
    OUT.flush()


def num(v):
    try:
        f = float(v)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def tray_summary(t):
    color = t.get("tray_color") or ""
    return {
        "id": str(t.get("id")),
        "type": t.get("tray_type") or None,
        "brand": t.get("tray_sub_brands") or None,
        "color": ("#" + color[:6]) if len(color) >= 6 and color[:8] != "00000000" else None,
        "remain": t.get("remain") if isinstance(t.get("remain"), int) and t.get("remain") >= 0 else None,
        "nozzleMin": num(t.get("nozzle_temp_min")),
        "nozzleMax": num(t.get("nozzle_temp_max")),
    }


def snapshot(p):
    d = (p.mqtt_dump() or {}).get("print", {}) or {}
    ams = d.get("ams") or {}
    units = []
    for u in ams.get("ams") or []:
        units.append({
            "id": str(u.get("id")),
            "humidity": u.get("humidity"),
            "temp": num(u.get("temp")),
            "trays": [tray_summary(t) for t in (u.get("tray") or [])],
        })
    vt = d.get("vt_tray")
    light = next((l.get("mode") for l in (d.get("lights_report") or [])
                  if isinstance(l, dict) and l.get("node") == "chamber_light"), None)
    hms = d.get("hms") or []
    return {
        "ok": True,
        "connected": bool(p.mqtt_client_connected()),
        "haveReport": bool(d),
        "at": time.time(),
        "state": d.get("gcode_state"),
        "file": d.get("gcode_file") or None,
        "subtask": d.get("subtask_name") or None,
        "percent": d.get("mc_percent"),
        "remainingMin": d.get("mc_remaining_time"),
        "layer": d.get("layer_num"),
        "totalLayers": d.get("total_layer_num"),
        "stage": d.get("mc_print_stage"),
        "stageCur": d.get("stg_cur"),
        "nozzle": {"temp": num(d.get("nozzle_temper")), "target": num(d.get("nozzle_target_temper")),
                   "diameter": d.get("nozzle_diameter"), "type": d.get("nozzle_type")},
        "bed": {"temp": num(d.get("bed_temper")), "target": num(d.get("bed_target_temper"))},
        "chamberTemp": num(d.get("chamber_temper")),
        "speedLevel": d.get("spd_lvl"),
        "wifi": d.get("wifi_signal"),
        "light": light,
        "printError": d.get("print_error") or 0,
        "hms": [{"attr": h.get("attr"), "code": h.get("code")} for h in hms if isinstance(h, dict)],
        "ams": {"units": units, "trayNow": ams.get("tray_now"),
                "external": tray_summary(vt) if isinstance(vt, dict) else None},
    }


def main():
    args = sys.argv[1:]
    if not args:
        emit({"ok": False, "error": "usage: p1s_status.py <printer dir> [--once] [--interval S]"})
        return 2
    printer_dir = os.path.abspath(args[0])
    once = "--once" in args
    interval = 15.0
    if "--interval" in args:
        interval = max(3.0, float(args[args.index("--interval") + 1]))

    sys.path.insert(0, printer_dir)
    try:
        from status import connect  # printer/status.py: read-only connect + .env loading
    except Exception as e:  # missing venv module, missing file, ...
        emit({"ok": False, "error": f"cannot import printer/status.py: {e.__class__.__name__}: {e}"})
        return 3

    if not once:
        # Exit when the plugin closes our stdin (reload, disable, crash).
        def watch_stdin():
            try:
                while sys.stdin.read(1):
                    pass
            finally:
                os._exit(0)
        threading.Thread(target=watch_stdin, daemon=True).start()

    try:
        p = connect()
    except Exception as e:
        emit({"ok": False, "error": f"connect failed: {e.__class__.__name__}: {e}"})
        return 4
    try:
        if once:
            # status.connect() already waited for a report; give it a little longer if empty.
            for _ in range(10):
                if (p.mqtt_dump() or {}).get("print"):
                    break
                time.sleep(0.5)
            emit(snapshot(p))
            return 0
        while True:
            emit(snapshot(p))
            time.sleep(interval)
    finally:
        try:
            p.mqtt_stop()
        except Exception:
            pass


if __name__ == "__main__":
    sys.exit(main() or 0)
