// P1S status: snapshot schema plus the child-process monitor that streams it.
//
// The monitor runs scripts/p1s_status.py under the repo's bin/printer-python.
// That script only reads the printer's MQTT report; nothing here can send a
// control command. The child runs on the BB server machine, which is where
// the 3D-printing repo, its venv and printer/.env live.
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";

const num = z.number().nullable().catch(null);
const str = z.string().nullable().catch(null);

const traySchema = z.object({
  id: z.string(),
  type: str,
  brand: str,
  color: str,
  remain: num,
  nozzleMin: num,
  nozzleMax: num,
});
export type Tray = z.infer<typeof traySchema>;

export const snapshotSchema = z.object({
  ok: z.literal(true),
  connected: z.boolean(),
  haveReport: z.boolean(),
  at: z.number(),
  state: str,
  file: str,
  subtask: str,
  percent: num,
  remainingMin: num,
  layer: num,
  totalLayers: num,
  stage: z.union([z.string(), z.number()]).nullable().catch(null),
  stageCur: num,
  nozzle: z.object({ temp: num, target: num, diameter: str, type: str }),
  bed: z.object({ temp: num, target: num }),
  chamberTemp: num,
  speedLevel: num,
  wifi: str,
  /** Chamber light mode ("on" | "off" | "flashing"), null when unreported. */
  light: str.optional().transform((v) => v ?? null),
  printError: z.number().catch(0),
  hms: z.array(z.object({ attr: z.number().nullable().catch(null), code: z.number().nullable().catch(null) })).catch([]),
  ams: z.object({
    units: z.array(z.object({ id: z.string(), humidity: str, temp: num, trays: z.array(traySchema) })),
    trayNow: str,
    external: traySchema.nullable(),
  }),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

const errorLineSchema = z.object({ ok: z.literal(false), error: z.string() });

export type MonitorPhase = "disabled" | "starting" | "online" | "offline" | "error";

export interface MonitorConfig {
  python: string;
  script: string;
  printerDir: string;
  intervalSec: number;
  onSnapshot(snapshot: Snapshot): void;
  onPhase(phase: MonitorPhase, error: string | null): void;
  log?: { warn(msg: string): void; info(msg: string): void };
  spawn?: typeof nodeSpawn;
  /** Restart backoff base, ms (tests shrink it). */
  backoffMs?: number;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Parse one stdout line from the script. */
export function parseLine(line: string): { snapshot: Snapshot } | { error: string } | null {
  const text = line.trim();
  if (text === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null; // stray library output
  }
  const err = errorLineSchema.safeParse(raw);
  if (err.success) return { error: err.data.error };
  const snap = snapshotSchema.safeParse(raw);
  if (snap.success) return { snapshot: snap.data };
  return { error: `unexpected status shape: ${snap.error.issues[0]?.message ?? "invalid"}` };
}

/** Kill a child: close stdin (the script exits on EOF), SIGTERM, then SIGKILL. */
function stopChild(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.stdin.end();
  } catch {
    /* already closed */
  }
  child.kill("SIGTERM");
  const hard = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 3000);
  hard.unref?.();
}

/** Run one streaming child until it exits, stalls, or `signal` aborts. */
async function runChild(cfg: MonitorConfig, signal: AbortSignal): Promise<{ gotSnapshot: boolean; error: string | null }> {
  const spawn = cfg.spawn ?? nodeSpawn;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(cfg.python, [cfg.script, cfg.printerDir, "--interval", String(cfg.intervalSec)], {
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
  } catch (cause) {
    return { gotSnapshot: false, error: `spawn failed: ${String(cause)}` };
  }
  let gotSnapshot = false;
  let lastError: string | null = null;
  let stderrTail = "";
  let lastLineAt = Date.now();
  const stallMs = Math.max(90_000, cfg.intervalSec * 4000);

  const onAbort = () => stopChild(child);
  signal.addEventListener("abort", onAbort, { once: true });
  const watchdog = setInterval(() => {
    if (Date.now() - lastLineAt > stallMs) {
      lastError = `no status for ${Math.round(stallMs / 1000)}s; restarting monitor`;
      stopChild(child);
    }
  }, 5000);

  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const parsed = parseLine(line);
    if (parsed === null) return;
    lastLineAt = Date.now();
    if ("snapshot" in parsed) {
      gotSnapshot = true;
      cfg.onSnapshot(parsed.snapshot);
      const online = parsed.snapshot.connected && parsed.snapshot.haveReport;
      cfg.onPhase(online ? "online" : "offline", online ? null : "printer not reachable over LAN MQTT");
    } else {
      lastError = parsed.error;
    }
  });

  const exit = await new Promise<{ code: number | null; error: string | null }>((resolve) => {
    child.once("error", (e) => resolve({ code: null, error: e.message }));
    child.once("close", (code) => resolve({ code, error: null }));
  });
  clearInterval(watchdog);
  signal.removeEventListener("abort", onAbort);
  rl.close();
  if (signal.aborted) return { gotSnapshot, error: null };
  const tail = stderrTail.trim().split("\n").slice(-2).join(" | ");
  const error = exit.error ?? lastError ?? `monitor exited (code ${exit.code})${tail ? `: ${tail}` : ""}`;
  return { gotSnapshot, error };
}

/** Stream status until `signal` aborts, restarting the child with backoff. */
export async function runMonitor(cfg: MonitorConfig, signal: AbortSignal): Promise<void> {
  const base = cfg.backoffMs ?? 10_000;
  let failures = 0;
  while (!signal.aborted) {
    cfg.onPhase("starting", null);
    const result = await runChild(cfg, signal);
    if (signal.aborted) break;
    failures = result.gotSnapshot ? 0 : failures + 1;
    cfg.onPhase("error", result.error);
    cfg.log?.warn(`printer monitor stopped (${result.error}); retry #${failures}`);
    await sleep(Math.min(300_000, base * 2 ** Math.min(failures, 5)), signal);
  }
}

/** One-shot read (`--once`), for `bb print-queue status --fresh`. */
export function readOnce(
  cfg: Pick<MonitorConfig, "python" | "script" | "printerDir" | "spawn">,
  timeoutMs = 60_000,
  signal?: AbortSignal,
): Promise<Snapshot> {
  const spawn = cfg.spawn ?? nodeSpawn;
  return new Promise((resolve, reject) => {
    const child = spawn(cfg.python, [cfg.script, cfg.printerDir, "--once"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`printer status timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    const onAbort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr?.on("data", (c: Buffer) => (err = (err + c.toString("utf8")).slice(-2000)));
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      for (const line of out.trim().split("\n").reverse()) {
        const parsed = parseLine(line);
        if (parsed === null) continue;
        if ("snapshot" in parsed) return resolve(parsed.snapshot);
        return reject(new Error(parsed.error));
      }
      reject(new Error(`printer status exited (code ${code}) without output: ${err.trim().split("\n").pop() ?? ""}`));
    });
  });
}
