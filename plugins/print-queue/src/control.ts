// Printer control: server-side guards plus the runner for scripts/p1s_control.py.
//
// Two layers of checks guard every write:
//   1. here, against the monitor's latest snapshot (fast, and the UI shows the
//      same checklist before the user confirms)
//   2. in p1s_control.py, against a fresh report right before it publishes
// Starting a print also needs an explicit plate-clear confirmation from the
// caller. Stopping needs an explicit confirm.
import { spawn as nodeSpawn } from "node:child_process";
import { z } from "zod";
import type { Job } from "./queue";
import type { Snapshot } from "./printer";

export const checkSchema = z.object({ name: z.string(), ok: z.boolean(), detail: z.string() });
export type Check = z.infer<typeof checkSchema>;

export const controlResultSchema = z.object({
  ok: z.boolean(),
  action: z.string().nullable(),
  message: z.string(),
  checks: z.array(checkSchema),
  state: z.string().nullable(),
});
export type ControlResult = z.infer<typeof controlResultSchema>;

export const PRINTER_ACTIONS = ["pause", "resume", "stop", "light_on", "light_off"] as const;
export type PrinterAction = (typeof PRINTER_ACTIONS)[number];

/** Minimal view of the printer the guards need. */
export interface ControlView {
  phase: string;
  receivedAt: number | null;
  snapshot: Snapshot | null;
}

const IDLE = new Set(["IDLE", "FINISH", "FAILED"]);
const ALLOWED: Record<Exclude<PrinterAction, "light_on" | "light_off">, Set<string>> = {
  pause: new Set(["RUNNING", "PREPARE"]),
  resume: new Set(["PAUSE"]),
  stop: new Set(["RUNNING", "PAUSE", "PREPARE"]),
};
/** A snapshot older than this is too stale to approve a write. */
export const FRESH_MS = 90_000;

/** `PLA white` → `PLA`, `PETG-HF black` → `PETG-HF`; null when the first word isn't a type. */
export function materialType(material: string | null): string | null {
  const first = material?.trim().split(/\s+/)[0] ?? "";
  return /^[A-Za-z]{2,5}(-[A-Za-z]{1,3})?$/.test(first) ? first.toUpperCase() : null;
}

/** `A3` → 2, `B1` → 4, `ext` → 254 (the printer's global tray ids). */
export function slotToGlobalTray(slot: string | null): number | null {
  if (slot === "ext") return 254;
  const m = slot ? /^([A-D])([1-4])$/.exec(slot) : null;
  return m ? (m[1]!.charCodeAt(0) - 65) * 4 + Number(m[2]) - 1 : null;
}

function trayAt(snapshot: Snapshot, globalTray: number) {
  if (globalTray === 254) return snapshot.ams.external;
  const unit = snapshot.ams.units.find((u) => u.id === String(Math.floor(globalTray / 4)));
  return unit?.trays.find((t) => t.id === String(globalTray % 4)) ?? null;
}

function liveChecks(view: ControlView, now: number): { checks: Check[]; snapshot: Snapshot | null } {
  const s = view.snapshot;
  const fresh = view.phase === "online" && s?.haveReport === true && view.receivedAt !== null && now - view.receivedAt < FRESH_MS;
  const age = view.receivedAt === null ? "never" : `${Math.round((now - view.receivedAt) / 1000)}s ago`;
  return {
    checks: [{ name: "printer online", ok: fresh, detail: fresh ? `report ${age}` : `monitor ${view.phase}, last report ${age}` }],
    snapshot: fresh ? s : null,
  };
}

/** The checklist shown before starting `job`, and the args for p1s_control.py. */
export function startPreflight(
  job: Job,
  view: ControlView,
  now: number,
  opts: { amsMap?: number[]; ignoreHms?: boolean; ignoreError?: number } = {},
): { checks: Check[]; ok: boolean; amsMap: number[]; expect: string[] } {
  const { checks, snapshot: s } = liveChecks(view, now);
  checks.push({ name: "job is queued", ok: job.status === "queued", detail: job.status });
  checks.push({ name: "SD-card file set", ok: job.file !== null, detail: job.file ?? "no --file on this job" });
  const slotTray = slotToGlobalTray(job.slot);
  const amsMap = opts.amsMap ?? (slotTray === null ? [] : [slotTray]);
  checks.push({
    name: "AMS slot set",
    ok: amsMap.length > 0,
    detail: amsMap.length > 0 ? (opts.amsMap ? `mapping ${amsMap.join(",")}` : job.slot!) : "no --slot on this job",
  });
  const want = materialType(job.material);
  const expect = !opts.amsMap && want ? [want] : [];
  if (s) {
    const state = s.state ?? "UNKNOWN";
    checks.push({ name: "printer idle", ok: IDLE.has(state), detail: state });
    const err = s.printError;
    checks.push({
      name: "no print error",
      ok: !err || err === opts.ignoreError,
      detail: err ? `print_error ${err}${err === opts.ignoreError ? " (ignored)" : ""}` : "none",
    });
    checks.push({
      name: "no HMS alerts",
      ok: s.hms.length === 0 || opts.ignoreHms === true,
      detail: s.hms.length ? s.hms.map((h) => `${h.attr}/${h.code}`).join(", ") : "none",
    });
    amsMap.forEach((g, i) => {
      const tray = trayAt(s, g);
      const label = g === 254 ? "ext" : `${String.fromCharCode(65 + Math.floor(g / 4))}${(g % 4) + 1}`;
      const type = expect[i];
      if (!tray?.type) checks.push({ name: `AMS ${label} loaded`, ok: false, detail: `${label} is empty` });
      else if (type)
        checks.push({
          name: `AMS ${label} is ${type}`,
          ok: tray.type.toUpperCase() === type,
          detail: `${label} holds ${tray.type}${tray.color ? ` ${tray.color}` : ""}`,
        });
      else checks.push({ name: `AMS ${label} loaded`, ok: true, detail: `${label} holds ${tray.type}` });
    });
  }
  return { checks, ok: checks.every((c) => c.ok), amsMap, expect };
}

/** Whether `action` makes sense in the printer's current state. */
export function actionPreflight(action: PrinterAction, view: ControlView, now: number): { checks: Check[]; ok: boolean } {
  const { checks, snapshot: s } = liveChecks(view, now);
  if (s && (action === "pause" || action === "resume" || action === "stop")) {
    const state = s.state ?? "UNKNOWN";
    checks.push({ name: `printer state allows ${action}`, ok: ALLOWED[action].has(state), detail: state });
  }
  return { checks, ok: checks.every((c) => c.ok) };
}

/** Command-line arguments for p1s_control.py (after the printer dir). */
export function controlArgs(
  action: PrinterAction | "start",
  start?: { file: string; amsMap: number[]; expect: string[]; bedLevel: boolean; dryRun?: boolean; ignoreHms?: boolean; ignoreError?: number },
): string[] {
  if (action === "light_on") return ["light", "on"];
  if (action === "light_off") return ["light", "off"];
  if (action !== "start") return [action];
  if (!start) throw new Error("start needs a file and AMS mapping");
  return [
    "start",
    "--file",
    start.file,
    "--ams-map",
    start.amsMap.join(","),
    ...(start.expect.length ? ["--expect-type", start.expect.join(",")] : []),
    ...(start.bedLevel ? ["--bed-level"] : []),
    ...(start.dryRun ? ["--dry-run"] : []),
    ...(start.ignoreHms ? ["--ignore-hms"] : []),
    ...(start.ignoreError !== undefined ? ["--ignore-error", String(start.ignoreError)] : []),
  ];
}

export type ControlRunner = (args: string[], signal?: AbortSignal) => Promise<ControlResult>;

/** Run p1s_control.py once and parse its single JSON line. */
export function makeControlRunner(cfg: {
  python: () => string;
  script: string;
  printerDir: () => string;
  timeoutMs?: number;
  spawn?: typeof nodeSpawn;
}): ControlRunner {
  const spawn = cfg.spawn ?? nodeSpawn;
  return (args, signal) =>
    new Promise((resolve) => {
      const fail = (message: string): void =>
        resolve({ ok: false, action: args[0] ?? null, message, checks: [], state: null });
      const child = spawn(cfg.python(), [cfg.script, cfg.printerDir(), ...args], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        fail(`printer control timed out after ${(cfg.timeoutMs ?? 120_000) / 1000}s`);
      }, cfg.timeoutMs ?? 120_000);
      const onAbort = () => child.kill("SIGKILL");
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout?.on("data", (c: Buffer) => (out += c.toString("utf8")));
      child.stderr?.on("data", (c: Buffer) => (err = (err + c.toString("utf8")).slice(-2000)));
      child.once("error", (e) => {
        clearTimeout(timer);
        fail(`could not run printer control: ${e.message}`);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        for (const line of out.trim().split("\n").reverse()) {
          try {
            const parsed = controlResultSchema.safeParse(JSON.parse(line));
            if (parsed.success) return resolve(parsed.data);
          } catch {
            /* not our line */
          }
        }
        fail(`printer control exited (code ${code}) without a result: ${err.trim().split("\n").pop() ?? ""}`);
      });
    });
}
