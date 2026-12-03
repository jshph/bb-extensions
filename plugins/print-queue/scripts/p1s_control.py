"""P1S control for the Print Queue BB plugin. Every action re-checks printer state first.

usage: printer-python p1s_control.py <repo>/printer <action> [options]

  light on|off
  pause                      only while RUNNING / PREPARE
  resume                     only while PAUSE
  stop                       only while RUNNING / PAUSE / PREPARE
  start --file NAME.3mf --ams-map 2[,0] [--expect-type PLA[,PETG]]
        [--bed-level] [--ignore-error CODE] [--ignore-hms] [--dry-run]
                             starts a file ALREADY on the SD card (stage_job.py
                             uploads it). Requires IDLE/FINISH/FAILED, no print
                             error, no HMS alerts, the file on the SD card, and
                             each mapped AMS tray holding the expected type.
                             Bed levelling is off unless --bed-level.

Prints exactly one JSON object on stdout:
  {"ok": bool, "action": str, "message": str, "checks": [{"name","ok","detail"}], "state": str|null}

The plugin decides whether an action is allowed (plate-clear confirmation, UI
confirm dialogs). This script is the last line of defence: it refuses anything
the printer's live state does not allow.
"""
import json, os, sys, time

OUT = sys.stdout
sys.stdout = sys.stderr  # library chatter must not corrupt our JSON line

IDLE_STATES = {"IDLE", "FINISH", "FAILED"}
ACTION_STATES = {
    "pause": {"RUNNING", "PREPARE"},
    "resume": {"PAUSE"},
    "stop": {"RUNNING", "PAUSE", "PREPARE"},
}


# ---------------------------------------------------------------- pure helpers

def ams_trays(dump):
    """{global_tray_id: tray dict} from a mqtt dump; external spool is 254."""
    pr = (dump or {}).get("print", {}) or {}
    out = {}
    for u in (pr.get("ams") or {}).get("ams") or []:
        try:
            unit = int(u.get("id"))
        except (TypeError, ValueError):
            continue
        for t in u.get("tray") or []:
            try:
                out[unit * 4 + int(t.get("id"))] = t
            except (TypeError, ValueError):
                pass
    if isinstance(pr.get("vt_tray"), dict):
        out[254] = pr["vt_tray"]
    return out


def sd_name(line):
    """`-rw-rw-rw- 1 u g 123 Dec 01 20:00 my file.3mf` -> `my file.3mf`; bare names pass through."""
    parts = str(line).strip().split(None, 8)
    return parts[8] if len(parts) == 9 else str(line).strip()


def check(name, ok, detail):
    return {"name": name, "ok": bool(ok), "detail": detail}


def preflight_start(dump, sd_files, remote, mapping, expect_types, ignore_errors=(), ignore_hms=False):
    """Return the list of checks for starting `remote`; all must be ok."""
    pr = (dump or {}).get("print", {}) or {}
    state = pr.get("gcode_state")
    checks = [check("printer idle", state in IDLE_STATES, f"state {state}")]
    err = pr.get("print_error") or 0
    checks.append(check("no print error", not err or err in ignore_errors,
                        "none" if not err else f"print_error {err}" + (" (ignored)" if err in ignore_errors else "")))
    hms = [h for h in (pr.get("hms") or []) if isinstance(h, dict)]
    checks.append(check("no HMS alerts", not hms or ignore_hms,
                        "none" if not hms else ", ".join(f"{h.get('attr')}/{h.get('code')}" for h in hms)))
    names = None if sd_files is None else {sd_name(n) for n in sd_files if str(n).strip() and not str(n).startswith("d")}
    checks.append(check("file on SD card", names is not None and remote in names,
                        "SD card not readable" if names is None else (remote if remote in names else f"{remote} not found")))
    trays = ams_trays(dump)
    for i, slot in enumerate(mapping):
        t = trays.get(slot)
        want = expect_types[i] if i < len(expect_types) else None
        have = (t or {}).get("tray_type")
        label = "ext" if slot == 254 else f"{chr(65 + slot // 4)}{slot % 4 + 1}"
        if t is None or not have:
            checks.append(check(f"AMS {label} loaded", False, f"{label} is empty"))
        elif want:
            checks.append(check(f"AMS {label} is {want}", have.upper() == want.upper(),
                                f"{label} holds {have} #{(t.get('tray_color') or '')[:6]}"))
        else:
            checks.append(check(f"AMS {label} loaded", True, f"{label} holds {have}"))
    return checks


def start_payload(remote, mapping, bed_level=False):
    """Same project_file command print_job.py --no-bed-level sends, for a file already on the SD card."""
    return {"print": {
        "command": "project_file", "param": "Metadata/plate_1.gcode", "file": remote,
        "url": f"ftp:///{remote}", "bed_leveling": bool(bed_level), "bed_type": "textured_plate",
        "flow_cali": True, "vibration_cali": True, "layer_inspect": False,
        "use_ams": all(s != 254 for s in mapping), "ams_mapping": mapping, "skip_objects": None,
        "sequence_id": str(int(time.time()) % 100000000),
    }}


def command_payload(action):
    return {"print": {"command": action, "param": "", "sequence_id": str(int(time.time()) % 100000000)}}


def light_payload(on):
    return {"system": {"command": "ledctrl", "led_node": "chamber_light", "led_mode": "on" if on else "off",
                       "led_on_time": 500, "led_off_time": 500, "loop_times": 0, "interval_time": 0,
                       "sequence_id": str(int(time.time()) % 100000000)}}


def light_mode(dump):
    for l in ((dump or {}).get("print", {}) or {}).get("lights_report") or []:
        if isinstance(l, dict) and l.get("node") == "chamber_light":
            return l.get("mode")
    return None


def parse_args(argv):
    if len(argv) < 2:
        raise ValueError("usage: p1s_control.py <printer dir> <action> [options]")
    opts = {"printer_dir": argv[0], "action": argv[1], "args": [], "file": None, "ams_map": [],
            "expect": [], "bed_level": False, "dry_run": False, "ignore_errors": set(), "ignore_hms": False}
    it = iter(argv[2:])
    for a in it:
        if a == "--file":
            opts["file"] = next(it)
        elif a == "--ams-map":
            opts["ams_map"] = [int(x) for x in next(it).split(",") if x.strip()]
        elif a == "--expect-type":
            opts["expect"] = [x.strip() for x in next(it).split(",")]
        elif a == "--bed-level":
            opts["bed_level"] = True
        elif a == "--dry-run":
            opts["dry_run"] = True
        elif a == "--ignore-error":
            opts["ignore_errors"].add(int(next(it)))
        elif a == "--ignore-hms":
            opts["ignore_hms"] = True
        else:
            opts["args"].append(a)
    return opts


# ---------------------------------------------------------------- printer I/O

class Session:
    """Thin wrapper over a bambulabs_api Printer so tests can substitute a fake."""

    def __init__(self, printer):
        self.p = printer

    def dump(self):
        return self.p.mqtt_dump() or {}

    def state(self):
        return (self.dump().get("print", {}) or {}).get("gcode_state")

    def publish(self, payload):
        return bool(self.p.mqtt_client._PrinterMQTTClient__publish_command(payload))

    def sd_files(self):
        try:
            _, files = self.p.ftp_client.list_directory()
            return files
        except Exception:
            return None

    def wait_report(self, seconds=20):
        for _ in range(int(seconds * 2)):
            pr = self.dump().get("print", {}) or {}
            if pr.get("gcode_state") and "ams" in pr:
                return True
            time.sleep(0.5)
        return False

    def wait_for(self, predicate, seconds):
        deadline = time.time() + seconds
        while time.time() < deadline:
            if predicate(self.dump()):
                return True
            time.sleep(1)
        return False


def run(session, opts):
    action = opts["action"]
    res = {"ok": False, "action": action, "message": "", "checks": [], "state": None}
    if not session.wait_report():
        res["message"] = "no status report from the printer (offline?)"
        return res
    state = session.state()
    res["state"] = state

    if action == "light":
        mode = (opts["args"] or [""])[0]
        if mode not in ("on", "off"):
            res["message"] = "light needs on|off"
            return res
        if not session.publish(light_payload(mode == "on")):
            res["message"] = "publish failed"
            return res
        session.wait_for(lambda d: light_mode(d) == mode, 8)
        res.update(ok=True, message=f"chamber light {mode}" + ("" if light_mode(session.dump()) == mode else " (sent; not confirmed yet)"))
        return res

    if action in ACTION_STATES:
        allowed = ACTION_STATES[action]
        res["checks"].append(check(f"printer state allows {action}", state in allowed, f"state {state}"))
        if state not in allowed:
            res["message"] = f"cannot {action} while the printer is {state}"
            return res
        if not session.publish(command_payload(action)):
            res["message"] = "publish failed"
            return res
        target = {"pause": {"PAUSE"}, "resume": {"RUNNING"}, "stop": {"FAILED", "IDLE", "FINISH"}}[action]
        confirmed = session.wait_for(lambda d: (d.get("print", {}) or {}).get("gcode_state") in target, 30)
        res["state"] = session.state()
        res.update(ok=True, message=f"{action} sent; printer now {res['state']}" + ("" if confirmed else " (not confirmed yet)"))
        return res

    if action == "start":
        remote, mapping = opts["file"], opts["ams_map"]
        if not remote or not mapping:
            res["message"] = "start needs --file and --ams-map"
            return res
        checks = preflight_start(session.dump(), session.sd_files(), remote, mapping, opts["expect"],
                                 opts["ignore_errors"], opts["ignore_hms"])
        res["checks"] = checks
        failed = [c for c in checks if not c["ok"]]
        if failed:
            res["message"] = "preflight failed: " + "; ".join(f"{c['name']} ({c['detail']})" for c in failed)
            return res
        if opts["dry_run"]:
            res.update(ok=True, message="dry run: all checks passed; nothing sent")
            return res
        if not session.publish(start_payload(remote, mapping, opts["bed_level"])):
            res["message"] = "publish failed"
            return res
        started = session.wait_for(
            lambda d: (d.get("print", {}) or {}).get("gcode_state") in ("PREPARE", "RUNNING")
            and (d.get("print", {}) or {}).get("gcode_file") == remote, 60)
        res["state"] = session.state()
        res.update(ok=True, message=f"started {remote}; printer {res['state']}" + ("" if started else " (start not confirmed yet)"))
        return res

    res["message"] = f"unknown action {action}"
    return res


def main(argv):
    try:
        opts = parse_args(argv)
    except (ValueError, StopIteration) as e:
        OUT.write(json.dumps({"ok": False, "action": None, "message": str(e) or "bad arguments", "checks": [], "state": None}) + "\n")
        return 2
    sys.path.insert(0, os.path.abspath(opts["printer_dir"]))
    try:
        from status import connect
        p = connect()
    except Exception as e:
        OUT.write(json.dumps({"ok": False, "action": opts["action"], "message": f"connect failed: {e.__class__.__name__}: {e}",
                              "checks": [], "state": None}) + "\n")
        return 4
    try:
        res = run(Session(p), opts)
    finally:
        try:
            p.mqtt_stop()
        except Exception:
            pass
    OUT.write(json.dumps(res, default=str) + "\n")
    OUT.flush()
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
