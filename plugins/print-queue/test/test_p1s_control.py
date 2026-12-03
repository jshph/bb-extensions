"""Unit tests for scripts/p1s_control.py against a fake printer (no network, no bambulabs_api).
Run: python3 -m unittest discover -s test -p 'test_*.py'"""
import importlib.util, os, sys, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("p1s_control", os.path.join(HERE, "..", "scripts", "p1s_control.py"))
ctl = importlib.util.module_from_spec(spec)
_stdout = sys.stdout
spec.loader.exec_module(ctl)
sys.stdout = _stdout  # the module redirects stdout to stderr at import
ctl.time.sleep = lambda s: None  # no real waiting in tests


def dump(state="IDLE", file="", err=0, hms=(), trays=("PLA", "PLA-S", "PLA", "PETG"), light="on"):
    return {"print": {
        "gcode_state": state, "gcode_file": file, "print_error": err, "hms": list(hms),
        "lights_report": [{"node": "chamber_light", "mode": light}],
        "ams": {"ams": [{"id": "0", "tray": [{"id": str(i), "tray_type": t, "tray_color": "FFFFFFFF"} for i, t in enumerate(trays)]}]},
    }}


class FakeSession(ctl.Session):
    """Records publishes; applies the effect a real printer would report."""

    def __init__(self, d, sd=("-rw-rw-rw- 1 user group 999 Dec 01 20:00 body.3mf",)):
        self.d = d
        self.sd = list(sd) if sd is not None else None
        self.published = []

    def dump(self):
        return self.d

    def sd_files(self):
        return self.sd

    def publish(self, payload):
        self.published.append(payload)
        pr = self.d["print"]
        cmd = payload.get("print", {}).get("command") or payload.get("system", {}).get("command")
        if cmd == "pause":
            pr["gcode_state"] = "PAUSE"
        elif cmd == "resume":
            pr["gcode_state"] = "RUNNING"
        elif cmd == "stop":
            pr["gcode_state"] = "FAILED"
        elif cmd == "project_file":
            pr["gcode_state"], pr["gcode_file"] = "PREPARE", payload["print"]["file"]
        elif cmd == "ledctrl":
            pr["lights_report"] = [{"node": "chamber_light", "mode": payload["system"]["led_mode"]}]
        return True


def opts(action, *args, **kw):
    o = ctl.parse_args(["/printer", action, *args])
    o.update(kw)
    return o


class StartTests(unittest.TestCase):
    def test_start_sends_project_file_without_bed_levelling(self):
        s = FakeSession(dump("FINISH"))
        r = ctl.run(s, opts("start", "--file", "body.3mf", "--ams-map", "2", "--expect-type", "PLA"))
        self.assertTrue(r["ok"], r)
        self.assertEqual(len(s.published), 1)
        p = s.published[0]["print"]
        self.assertEqual(p["command"], "project_file")
        self.assertEqual(p["file"], "body.3mf")
        self.assertEqual(p["ams_mapping"], [2])
        self.assertIs(p["bed_leveling"], False)
        self.assertEqual(p["param"], "Metadata/plate_1.gcode")

    def test_bed_level_flag(self):
        s = FakeSession(dump("IDLE"))
        ctl.run(s, opts("start", "--file", "body.3mf", "--ams-map", "2", "--bed-level"))
        self.assertIs(s.published[0]["print"]["bed_leveling"], True)

    def test_refuses_while_printing(self):
        s = FakeSession(dump("RUNNING", "other.3mf"))
        r = ctl.run(s, opts("start", "--file", "body.3mf", "--ams-map", "2"))
        self.assertFalse(r["ok"])
        self.assertEqual(s.published, [])
        self.assertIn("printer idle", r["message"])

    def test_refuses_on_error_hms_wrong_material_missing_file(self):
        for d, sd, needle in [
            (dump("IDLE", err=50348044), None, "no print error"),
            (dump("IDLE", hms=[{"attr": 1, "code": 2}]), None, "no HMS"),
            (dump("IDLE"), None, "SD card not readable"),
            (dump("IDLE"), ["-rw 1 u g 1 Dec 01 20:00 other.3mf"], "file on SD card"),
            (dump("IDLE", trays=("PLA", "PLA", "PETG", "PETG")), None, "AMS A3 is PLA"),
            (dump("IDLE", trays=("PLA", "PLA", "", "PETG")), None, "AMS A3 loaded"),
        ]:
            s = FakeSession(d, sd=sd if sd is not None or needle == "SD card not readable" else FakeSession(d).sd)
            if needle == "SD card not readable":
                s.sd = None
            r = ctl.run(s, opts("start", "--file", "body.3mf", "--ams-map", "2", "--expect-type", "PLA"))
            self.assertFalse(r["ok"], needle)
            self.assertIn(needle, r["message"])
            self.assertEqual(s.published, [], needle)

    def test_ignore_error_and_dry_run(self):
        s = FakeSession(dump("FAILED", err=7))
        r = ctl.run(s, opts("start", "--file", "body.3mf", "--ams-map", "2", "--ignore-error", "7", "--dry-run"))
        self.assertTrue(r["ok"], r)
        self.assertIn("dry run", r["message"])
        self.assertEqual(s.published, [])

    def test_sd_names_with_spaces(self):
        self.assertEqual(ctl.sd_name("-rw-rw-rw- 1 user group 12 Dec 01 20:00 my part.3mf"), "my part.3mf")
        self.assertEqual(ctl.sd_name("plain.3mf"), "plain.3mf")


class ActiveControlTests(unittest.TestCase):
    def test_pause_resume_stop_state_gates(self):
        s = FakeSession(dump("RUNNING", "body.3mf"))
        self.assertFalse(ctl.run(s, opts("resume"))["ok"])
        self.assertTrue(ctl.run(s, opts("pause"))["ok"])
        self.assertEqual(s.d["print"]["gcode_state"], "PAUSE")
        self.assertFalse(ctl.run(s, opts("pause"))["ok"])
        self.assertTrue(ctl.run(s, opts("resume"))["ok"])
        self.assertTrue(ctl.run(s, opts("stop"))["ok"])
        self.assertEqual([p["print"]["command"] for p in s.published], ["pause", "resume", "stop"])
        self.assertFalse(ctl.run(s, opts("stop"))["ok"])  # FAILED: nothing to stop
        self.assertEqual(len(s.published), 3)

    def test_light(self):
        s = FakeSession(dump("RUNNING", light="on"))
        r = ctl.run(s, opts("light", "off"))
        self.assertTrue(r["ok"], r)
        self.assertEqual(s.published[0]["system"]["command"], "ledctrl")
        self.assertEqual(s.published[0]["system"]["led_node"], "chamber_light")
        self.assertEqual(ctl.light_mode(s.d), "off")
        self.assertFalse(ctl.run(s, opts("light", "blink"))["ok"])

    def test_unknown_action(self):
        self.assertFalse(ctl.run(FakeSession(dump()), opts("explode"))["ok"])


if __name__ == "__main__":
    unittest.main()
