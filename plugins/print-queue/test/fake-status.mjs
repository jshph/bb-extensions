// Stands in for scripts/p1s_status.py: argv = [printerDir, "--interval", n] or [printerDir, "--once"].
const mode = process.env.FAKE_MODE ?? "stream";
const snap = (pct) => ({
  ok: true, connected: true, haveReport: true, at: Date.now() / 1000, state: "RUNNING", file: "a.3mf", subtask: null,
  percent: pct, remainingMin: 10, layer: 5, totalLayers: 50, stage: "2", stageCur: 0,
  nozzle: { temp: 245, target: 245, diameter: "0.4", type: "stainless_steel" }, bed: { temp: 70, target: 70 },
  chamberTemp: 5, speedLevel: 2, wifi: "-38dBm", light: "on", printError: 0, hms: [],
  ams: { units: [{ id: "0", humidity: "2", temp: 31, trays: [{ id: "3", type: "PETG", brand: null, color: "#161616", remain: null, nozzleMin: 220, nozzleMax: 270 }] }], trayNow: "3", external: null },
});
if (mode === "error") {
  console.log(JSON.stringify({ ok: false, error: "connect failed: boom" }));
  process.exit(4);
}
if (process.argv.includes("--once")) {
  console.log("library noise");
  console.log(JSON.stringify(snap(42)));
  process.exit(0);
}
let pct = 0;
const timer = setInterval(() => console.log(JSON.stringify(snap(pct++))), 20);
process.stdin.on("end", () => { clearInterval(timer); process.exit(0); });
process.stdin.resume();
