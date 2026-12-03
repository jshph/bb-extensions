// bb-plugin-print-queue — backend entry.
//
// One shared print queue for the Bambu P1S, kept in bb.storage.kv, plus a
// read-only live monitor of the printer. Three surfaces share the same store:
//   - `bb print-queue …` CLI (agents in the 3D printing project register jobs)
//   - the Print Queue page (app.tsx, over RPC + realtime)
//   - the monitor's auto-sync (queued → printing → done/failed from the
//     printer's own report)
//
// Safety: nothing in this plugin sends a control command to the printer. The
// monitor only reads the MQTT report (scripts/p1s_status.py). Marking a job
// "printing" in the queue does NOT start a print.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  type BbPluginApi,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  FINISHED_STATUSES,
  JOB_STATUSES,
  findJob,
  formatMinutes,
  jobSchema,
  moveQueued,
  normalizeFile,
  orderedJobs,
  parseGrams,
  parseMinutes,
  parseSlot,
  reconcile,
  trayNowToSlot,
  trimHistory,
  withStatus,
  type Job,
  type JobStatus,
} from "./src/queue";
import { readOnce, runMonitor, snapshotSchema, type MonitorPhase, type Snapshot } from "./src/printer";
import {
  PRINTER_ACTIONS,
  actionPreflight,
  checkSchema,
  controlArgs,
  controlResultSchema,
  makeControlRunner,
  startPreflight,
  type ControlResult,
  type ControlRunner,
  type PrinterAction,
} from "./src/control";

export type { Job, JobStatus } from "./src/queue";
export type { Snapshot, Tray } from "./src/printer";
export type { Check, ControlResult, PrinterAction } from "./src/control";

const phaseSchema = z.enum(["disabled", "starting", "online", "offline", "error"]);
const printerViewSchema = z.object({
  phase: phaseSchema,
  error: z.string().nullable(),
  /** ms epoch when the last snapshot arrived. */
  receivedAt: z.number().nullable(),
  snapshot: snapshotSchema.nullable(),
});
export type PrinterView = z.infer<typeof printerViewSchema>;

const jobViewSchema = jobSchema.extend({ threadTitle: z.string().nullable() });
export type JobView = z.infer<typeof jobViewSchema>;

export const rpcContract = defineRpcContract({
  state: {
    input: z.null(),
    output: z.object({
      jobs: z.array(jobViewSchema),
      printer: printerViewSchema,
      defaultHostId: z.string().nullable(),
    }),
  },
  printer: { input: z.null(), output: printerViewSchema },
  job_mark: {
    input: z.object({ id: z.string().min(1).max(64), status: z.enum(JOB_STATUSES) }),
    output: jobSchema,
  },
  job_move: {
    input: z.object({ id: z.string().min(1).max(64), to: z.enum(["up", "down", "top", "bottom"]) }),
    output: z.object({ ok: z.literal(true) }),
  },
  job_remove: {
    input: z.object({ id: z.string().min(1).max(64) }),
    output: z.object({ removed: z.boolean() }),
  },
  history_clear: { input: z.null(), output: z.object({ removed: z.number() }) },
  job_start_check: {
    input: z.object({ id: z.string().min(1).max(64) }),
    output: z.object({ ok: z.boolean(), checks: z.array(checkSchema), controlsEnabled: z.boolean() }),
  },
  /** Starts the printer. `plateClear: true` is the user's explicit confirmation. */
  job_start: {
    input: z.object({ id: z.string().min(1).max(64), plateClear: z.literal(true), bedLevel: z.boolean().default(false) }),
    output: controlResultSchema,
  },
  /** Pause / resume / stop / chamber light. Stop needs `confirm: true`. */
  printer_control: {
    input: z.object({ action: z.enum(PRINTER_ACTIONS), confirm: z.boolean().default(false) }),
    output: controlResultSchema,
  },
});

/** Realtime channels app.tsx listens on. */
export const QUEUE_CHANNEL = "queue";
export const PRINTER_CHANNEL = "printer";

const KV_JOBS = "jobs";
const STATE_LABEL: Record<string, string> = {
  IDLE: "idle",
  PREPARE: "preparing",
  RUNNING: "printing",
  PAUSE: "paused",
  FINISH: "finished",
  FAILED: "failed",
  SLICING: "slicing",
};

function locateScript(name: string): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, "scripts", name), path.join(here, "..", "scripts", name)]) {
    if (existsSync(candidate)) return candidate;
  }
  return path.join(here, "scripts", name);
}

function newId(): string {
  return randomBytes(3).toString("hex");
}

function cliError(message: string, hint?: string, code = "invalid_value"): PluginCliError {
  return new PluginCliError(message, { code, ...(hint ? { hint } : {}) });
}

/** Test seams: a mock control runner and a seeded printer view. */
export interface PluginDeps {
  runControl?: ControlRunner;
  initialView?: PrinterView;
  now?: () => number;
}

export default function plugin(bb: BbPluginApi) {
  return setup(bb, {});
}

export function createPlugin(deps: PluginDeps) {
  return (bb: BbPluginApi) => setup(bb, deps);
}

async function setup(bb: BbPluginApi, deps: PluginDeps) {
  const settings = bb.settings.define({
    repoPath: {
      type: "string",
      label: "3D printing repo",
      description:
        "Checkout holding bin/printer-python and printer/ (status.py, .env, printer.json) on the BB server machine.",
      default: "/workspace/projects/3d-printing",
    },
    monitor: {
      type: "boolean",
      label: "Monitor the P1S",
      description: "Keep one read-only LAN MQTT connection open and stream status to the Print Queue page.",
      default: true,
    },
    pollSeconds: {
      type: "number",
      label: "Status interval (seconds)",
      description: "How often the monitor reports status (5–300).",
      default: 15,
      experimental_schema: z.number().int().min(5).max(300),
    },
    autoSync: {
      type: "boolean",
      label: "Auto-sync job status",
      description:
        "When the printer starts a queued job's file, mark it printing; when it finishes or fails, mark it done or failed.",
      default: true,
    },
    controls: {
      type: "boolean",
      label: "Allow printer controls",
      description:
        "Enable Start print (with plate-clear confirmation), Pause/Resume, Stop and the chamber light toggle. Off = read-only.",
      default: true,
    },
  });

  const script = locateScript("p1s_status.py");
  const controlScript = locateScript("p1s_control.py");
  const clock = deps.now ?? Date.now;
  let current = await settings.get();
  const paths = (repoPath: string) => ({
    python: path.join(repoPath, "bin", "printer-python"),
    printerDir: path.join(repoPath, "printer"),
    script,
  });

  // ---------------------------------------------------------------- storage
  async function readJobs(): Promise<Job[]> {
    const raw = (await bb.storage.kv.get<unknown[]>(KV_JOBS)) ?? [];
    const jobs: Job[] = [];
    for (const item of Array.isArray(raw) ? raw : []) {
      const parsed = jobSchema.safeParse(item);
      if (parsed.success) jobs.push(parsed.data);
      else bb.log.warn(`dropping unreadable job record: ${parsed.error.issues[0]?.message}`);
    }
    return jobs;
  }

  // Every write goes through one chain so CLI, UI and auto-sync never interleave.
  let chain: Promise<unknown> = Promise.resolve();
  function mutate<T>(reason: string, fn: (jobs: Job[]) => { jobs: Job[] | null; result: T }): Promise<T> {
    const run = chain.then(async () => {
      const { jobs, result } = fn(await readJobs());
      if (jobs !== null) {
        await bb.storage.kv.set(KV_JOBS, trimHistory(jobs));
        bb.realtime.publish(QUEUE_CHANNEL, { reason });
      }
      return result;
    });
    chain = run.catch(() => undefined);
    return run;
  }

  function nowIso(): string {
    return new Date().toISOString();
  }

  // ---------------------------------------------------------------- printer
  const view: PrinterView = deps.initialView ?? { phase: "starting", error: null, receivedAt: null, snapshot: null };
  function publishPrinter() {
    bb.realtime.publish(PRINTER_CHANNEL, view);
  }
  function setPhase(phase: MonitorPhase, error: string | null) {
    if (view.phase === phase && view.error === error) return;
    view.phase = phase;
    view.error = error;
    publishPrinter();
  }
  let autoSync = (await settings.get()).autoSync;

  function onSnapshot(snapshot: Snapshot) {
    view.snapshot = snapshot;
    view.receivedAt = Date.now();
    publishPrinter();
    if (!autoSync) return;
    void mutate("auto-sync", (jobs) => {
      const { jobs: next, changes } = reconcile(jobs, snapshot, nowIso());
      if (changes.length > 0) bb.log.info(`auto-sync: ${changes.join("; ")}`);
      return { jobs: changes.length > 0 ? next : null, result: undefined };
    }).catch((cause) => bb.log.warn(`auto-sync failed: ${String(cause)}`));
  }

  let restartMonitor: (() => void) | null = null;
  settings.onChange((next, prev) => {
    current = next;
    autoSync = next.autoSync;
    if (next.monitor !== prev.monitor || next.repoPath !== prev.repoPath || next.pollSeconds !== prev.pollSeconds) {
      restartMonitor?.();
    }
  });

  bb.background.service("p1s-monitor", {
    async start(signal) {
      while (!signal.aborted) {
        const cfg = await settings.get();
        const inner = new AbortController();
        const relay = () => inner.abort();
        signal.addEventListener("abort", relay, { once: true });
        restartMonitor = relay;
        try {
          if (!cfg.monitor) {
            setPhase("disabled", null);
            await new Promise<void>((resolve) => inner.signal.addEventListener("abort", () => resolve(), { once: true }));
          } else {
            const p = paths(cfg.repoPath);
            if (!existsSync(p.python) || !existsSync(p.printerDir)) {
              setPhase("error", `missing ${p.python} or ${p.printerDir}; set the repoPath setting`);
              await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 60_000);
                inner.signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
              });
            } else {
              await runMonitor(
                { ...p, intervalSec: cfg.pollSeconds, onSnapshot, onPhase: setPhase, log: bb.log },
                inner.signal,
              );
            }
          }
        } finally {
          signal.removeEventListener("abort", relay);
          restartMonitor = null;
        }
      }
    },
  });

  // ---------------------------------------------------------------- helpers
  const titleCache = new Map<string, { title: string | null; at: number }>();
  async function threadTitle(threadId: string | null): Promise<string | null> {
    if (threadId === null) return null;
    const hit = titleCache.get(threadId);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.title;
    let title: string | null = null;
    try {
      const thread = (await bb.sdk.threads.get({ threadId })) as { title?: string | null };
      title = thread.title ?? null;
    } catch {
      title = null;
    }
    titleCache.set(threadId, { title, at: Date.now() });
    return title;
  }

  async function primaryHostId(): Promise<string | null> {
    try {
      const cfg = (await bb.sdk.system.config()) as { primaryHostId?: string | null };
      return cfg.primaryHostId ?? null;
    } catch {
      return null;
    }
  }

  /** The machine a CLI invocation's paths live on (multi-machine rule). */
  async function invokingHostId(ctx: PluginCliContext): Promise<string | null> {
    if (ctx.threadId) {
      try {
        const thread = (await bb.sdk.threads.get({ threadId: ctx.threadId })) as { environmentId?: string | null };
        if (thread.environmentId) {
          const env = (await bb.sdk.environments.get({ environmentId: thread.environmentId })) as { hostId?: string };
          if (env.hostId) return env.hostId;
        }
      } catch {
        /* fall through to the server machine */
      }
    }
    return primaryHostId();
  }

  /** Resolve an --stl argument to an absolute path on the invoking host. */
  async function resolveStl(
    input: string,
    ctx: PluginCliContext,
  ): Promise<{ path: string | null; hostId: string | null; warning: string | null }> {
    const text = input.trim();
    if (text === "") return { path: null, hostId: null, warning: null };
    if (!/\.stl$/i.test(text)) throw cliError(`--stl must be an .stl file: ${text}`);
    let abs = text;
    if (!path.posix.isAbsolute(text)) {
      if (!ctx.cwd) throw cliError(`relative --stl path needs a working directory: ${text}`, "Pass an absolute path.");
      abs = path.posix.resolve(ctx.cwd, text);
    }
    const hostId = await invokingHostId(ctx);
    let warning: string | null = null;
    try {
      const listing = await bb.sdk.files.list({
        ...(hostId ? { hostId } : {}),
        path: path.posix.dirname(abs),
        query: path.posix.basename(abs),
        limit: 50,
      });
      if (!JSON.stringify(listing).includes(path.posix.basename(abs))) warning = `STL not found yet at ${abs}`;
    } catch (cause) {
      warning = `could not check STL at ${abs}: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
    return { path: abs, hostId, warning };
  }

  function requireJob(jobs: Job[], id: string): Job {
    const found = findJob(jobs, id);
    if ("error" in found) throw cliError(found.error, "Run `bb print-queue list --all` to see job ids.", "not_found");
    return found;
  }

  function jobLine(job: Job, index?: number): string {
    const bits = [
      job.file ?? "(no file)",
      [job.material, job.slot].filter(Boolean).join(" ") || null,
      job.estMinutes !== null ? `~${formatMinutes(job.estMinutes)}` : null,
      job.estGrams !== null ? `${job.estGrams} g` : null,
      job.threadId ? `thread ${job.threadId}` : null,
    ].filter(Boolean);
    const prefix = index !== undefined ? `${String(index).padStart(2)}. ` : "";
    return `${prefix}[${job.id}] ${job.title} — ${bits.join(" · ")}`;
  }

  function jobDetail(job: Job): string {
    const rows: Array<[string, string | null]> = [
      ["id", job.id],
      ["title", job.title],
      ["status", `${job.status}${job.statusBy === "auto" ? " (auto-sync)" : ""}`],
      ["file", job.file],
      ["stl", job.stlPath ? `${job.stlPath}${job.stlHostId ? `  (host ${job.stlHostId})` : ""}` : null],
      ["material", job.material],
      ["slot", job.slot],
      ["estimate", job.estMinutes !== null ? formatMinutes(job.estMinutes) : null],
      ["weight", job.estGrams !== null ? `${job.estGrams} g` : null],
      ["thread", job.threadId],
      ["notes", job.notes],
      ["created", job.createdAt],
      ["started", job.startedAt],
      ["finished", job.finishedAt],
    ];
    return rows
      .filter(([, v]) => v !== null && v !== "")
      .map(([k, v]) => `${k.padEnd(9)} ${v}`)
      .join("\n");
  }

  function printerSummary(v: PrinterView): string {
    const s = v.snapshot;
    const age = v.receivedAt ? `${Math.round((Date.now() - v.receivedAt) / 1000)}s ago` : "never";
    const lines: string[] = [];
    if (!s || !s.haveReport) {
      lines.push(`P1S  ${v.phase.toUpperCase()}${v.error ? ` — ${v.error}` : ""}  (last report ${age})`);
      return lines.join("\n");
    }
    const state = s.state ?? "UNKNOWN";
    const running = state === "RUNNING" || state === "PAUSE" || state === "PREPARE";
    const eta =
      running && s.remainingMin !== null
        ? ` (ETA ${new Date(Date.now() + s.remainingMin * 60_000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})`
        : "";
    lines.push(
      `P1S  ${state} (${STATE_LABEL[state] ?? state.toLowerCase()})  ${s.file ?? "-"}` +
        (running || state === "FINISH"
          ? `  ${s.percent ?? "?"}%  layer ${s.layer ?? "?"}/${s.totalLayers ?? "?"}  ${formatMinutes(s.remainingMin)} left${eta}`
          : ""),
    );
    const t = (x: { temp: number | null; target: number | null }) =>
      `${x.temp === null ? "?" : Math.round(x.temp)}/${x.target === null ? "?" : Math.round(x.target)}°C`;
    lines.push(
      `     nozzle ${t(s.nozzle)}  bed ${t(s.bed)}` +
        (s.chamberTemp !== null ? `  chamber ${Math.round(s.chamberTemp)}°C` : "") +
        (s.wifi ? `  wifi ${s.wifi}` : ""),
    );
    const active = trayNowToSlot(s.ams.trayNow);
    const trays = s.ams.units.flatMap((u) =>
      u.trays.map((tr) => {
        const slot = `${String.fromCharCode(65 + Number(u.id))}${Number(tr.id) + 1}`;
        const label = `${slot} ${tr.type ?? "empty"}${tr.color ? ` ${tr.color}` : ""}${tr.brand ? ` (${tr.brand})` : ""}`;
        return slot === active ? `[${label}]*` : label;
      }),
    );
    if (trays.length > 0) lines.push(`     AMS  ${trays.join(" · ")}${active ? "   (* = loaded)" : ""}`);
    const errs = [s.printError ? `print_error ${s.printError}` : null, ...s.hms.map((h) => `HMS ${h.attr}/${h.code}`)].filter(
      Boolean,
    );
    lines.push(`     errors: ${errs.length ? errs.join(", ") : "none"}`);
    lines.push(`     monitor ${v.phase}${v.error ? ` (${v.error})` : ""}, last report ${age}`);
    return lines.join("\n");
  }

  function queueSummary(jobs: Job[], historyCount = 5): string {
    const { active, queued, history } = orderedJobs(jobs);
    const out: string[] = [];
    out.push(active.length ? `Printing:\n${active.map((j) => `    ${jobLine(j)}`).join("\n")}` : "Printing: (none tracked)");
    out.push(
      queued.length ? `Queue (${queued.length}):\n${queued.map((j, i) => jobLine(j, i + 1)).join("\n")}` : "Queue: empty",
    );
    if (historyCount > 0 && history.length) {
      out.push(
        `Recent (${Math.min(historyCount, history.length)} of ${history.length}):\n` +
          history
            .slice(0, historyCount)
            .map((j) => `    ${j.status.padEnd(9)} ${jobLine(j)}`)
            .join("\n"),
      );
    }
    return out.join("\n");
  }

  function untrackedNote(jobs: Job[], v: PrinterView): string | null {
    const s = v.snapshot;
    if (!s || !s.haveReport || !["RUNNING", "PAUSE", "PREPARE"].includes(s.state ?? "")) return null;
    const key = normalizeFile(s.file) ?? normalizeFile(s.subtask);
    if (key === null) return null;
    if (jobs.some((j) => normalizeFile(j.file) === key && !FINISHED_STATUSES.includes(j.status))) return null;
    return `note: the printer is running ${s.file ?? key}, which is not in the queue. Register it with \`bb print-queue add "<title>" --file ${s.file ?? key} --status printing\`.`;
  }

  const json = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value, null, 2) });

  // ---------------------------------------------------------------- control
  const runControl: ControlRunner =
    deps.runControl ??
    makeControlRunner({
      python: () => paths(current.repoPath).python,
      script: controlScript,
      printerDir: () => paths(current.repoPath).printerDir,
    });
  let controlBusy: string | null = null;

  function refused(action: string, message: string, checks: ControlResult["checks"] = []): ControlResult {
    return { ok: false, action, message, checks, state: view.snapshot?.state ?? null };
  }
  const failedChecks = (checks: ControlResult["checks"]) =>
    checks
      .filter((c) => !c.ok)
      .map((c) => `${c.name} (${c.detail})`)
      .join("; ");

  /** One printer command at a time, and only while controls are enabled. */
  async function exclusive(action: string, fn: () => Promise<ControlResult>): Promise<ControlResult> {
    if (!current.controls) return refused(action, "printer controls are off (plugin setting `controls`)");
    if (controlBusy !== null) return refused(action, `another printer command is running (${controlBusy})`);
    controlBusy = action;
    try {
      return await fn();
    } finally {
      controlBusy = null;
    }
  }

  interface StartOptions {
    bedLevel: boolean;
    dryRun?: boolean;
    amsMap?: number[];
    ignoreHms?: boolean;
    ignoreError?: number;
  }

  async function startJob(id: string, opts: StartOptions, signal?: AbortSignal): Promise<ControlResult> {
    if (!current.controls) return refused("start", "printer controls are off (plugin setting `controls`)");
    const found = findJob(await readJobs(), id);
    if ("error" in found) return refused("start", found.error);
    const pre = startPreflight(found, view, clock(), opts);
    if (!pre.ok) return refused("start", `preflight failed: ${failedChecks(pre.checks)}`, pre.checks);
    const result = await exclusive("start", () =>
      runControl(
        controlArgs("start", {
          file: found.file!,
          amsMap: pre.amsMap,
          expect: pre.expect,
          bedLevel: opts.bedLevel,
          dryRun: opts.dryRun,
          ignoreHms: opts.ignoreHms,
          ignoreError: opts.ignoreError,
        }),
        signal,
      ),
    );
    bb.log.info(
      `control: start ${found.file} (job ${found.id}, ams ${pre.amsMap.join(",")}, bed levelling ${opts.bedLevel ? "on" : "off"}${opts.dryRun ? ", dry run" : ""}) → ${result.ok ? "ok" : "refused"}: ${result.message}`,
    );
    if (result.ok && !opts.dryRun) {
      await mutate("start", (jobs) => ({
        jobs: jobs.map((j) => (j.id === found.id ? { ...withStatus(j, "printing", nowIso(), "manual"), seenOnPrinter: false } : j)),
        result: undefined,
      }));
    }
    return { ...result, checks: [...pre.checks, ...result.checks.filter((c) => !pre.checks.some((p) => p.name === c.name))] };
  }

  async function printerAction(action: PrinterAction, confirm: boolean, signal?: AbortSignal): Promise<ControlResult> {
    if (!current.controls) return refused(action, "printer controls are off (plugin setting `controls`)");
    if (action === "stop" && !confirm) return refused(action, "stop needs explicit confirmation");
    const pre = actionPreflight(action, view, clock());
    if (!pre.ok) return refused(action, `refused: ${failedChecks(pre.checks)}`, pre.checks);
    const stoppedFile = view.snapshot?.file ?? null;
    const result = await exclusive(action, () => runControl(controlArgs(action), signal));
    bb.log.info(`control: ${action} → ${result.ok ? "ok" : "refused"}: ${result.message}`);
    if (!result.ok) return result;
    if (action === "stop") {
      await mutate("stop", (jobs) => {
        const key = normalizeFile(stoppedFile);
        const printing = jobs.filter((j) => j.status === "printing");
        const target = printing.find((j) => key !== null && normalizeFile(j.file) === key) ?? (printing.length === 1 ? printing[0] : undefined);
        if (!target) return { jobs: null, result: undefined };
        return { jobs: jobs.map((j) => (j.id === target.id ? withStatus(j, "cancelled", nowIso(), "manual") : j)), result: undefined };
      });
    }
    if ((action === "light_on" || action === "light_off") && view.snapshot) {
      view.snapshot = { ...view.snapshot, light: action === "light_on" ? "on" : "off" };
      publishPrinter();
    }
    return result;
  }

  function formatControl(r: ControlResult): string {
    const lines = [`${r.ok ? "OK" : "REFUSED"}: ${r.message}`];
    for (const c of r.checks) lines.push(`  ${c.ok ? "✓" : "✗"} ${c.name} — ${c.detail}`);
    return lines.join("\n");
  }
  const controlReply = (r: ControlResult, asJson: boolean) =>
    asJson
      ? { exitCode: r.ok ? 0 : 1, stdout: JSON.stringify(r, null, 2) }
      : { exitCode: r.ok ? 0 : 1, ...(r.ok ? { stdout: formatControl(r) } : { stderr: formatControl(r) }) };

  // ---------------------------------------------------------------- RPC
  bb.rpc.register(rpcContract, {
    state: async () => {
      const jobs = await readJobs();
      const titles = await Promise.all(jobs.map((j) => threadTitle(j.threadId)));
      return {
        jobs: jobs.map((j, i) => ({ ...j, threadTitle: titles[i] ?? null })),
        printer: view,
        defaultHostId: await primaryHostId(),
      };
    },
    printer: () => view,
    job_mark: ({ id, status }) =>
      mutate("mark", (jobs) => {
        const job = findJob(jobs, id);
        if ("error" in job) throw new Error(job.error);
        const next = withStatus(job, status, nowIso(), "manual");
        return { jobs: jobs.map((j) => (j.id === job.id ? next : j)), result: next };
      }),
    job_move: ({ id, to }) =>
      mutate("move", (jobs) => ({ jobs: moveQueued(jobs, id, to), result: { ok: true as const } })),
    job_remove: ({ id }) =>
      mutate("remove", (jobs) => {
        const next = jobs.filter((j) => j.id !== id);
        return { jobs: next.length === jobs.length ? null : next, result: { removed: next.length !== jobs.length } };
      }),
    job_start_check: async ({ id }) => {
      const found = findJob(await readJobs(), id);
      if ("error" in found) throw new Error(found.error);
      const pre = startPreflight(found, view, clock());
      return { ok: pre.ok && current.controls, checks: pre.checks, controlsEnabled: current.controls };
    },
    job_start: ({ id, bedLevel }) => startJob(id, { bedLevel }),
    printer_control: ({ action, confirm }) => printerAction(action, confirm),
    history_clear: () =>
      mutate("clear", (jobs) => {
        const next = jobs.filter((j) => !FINISHED_STATUSES.includes(j.status));
        return { jobs: next.length === jobs.length ? null : next, result: { removed: jobs.length - next.length } };
      }),
  });

  // ---------------------------------------------------------------- CLI
  const jobFieldOptions = {
    file: {
      type: "string",
      description: "SD-card file name on the printer, e.g. oasis_puck_v2.3mf (what stage_job.py uploaded)",
      aliases: ["sd", "3mf", "remote", "sd-file"],
      placeholder: "name.3mf",
    },
    stl: {
      type: "string",
      description: "STL to show in BB's STL viewer; absolute, or relative to your cwd. Pass \"\" to clear.",
      aliases: ["model", "stl-path"],
      placeholder: "path.stl",
    },
    material: {
      type: "string",
      description: "Filament, e.g. \"PETG black\" or \"PLA white\"",
      aliases: ["filament", "mat"],
    },
    slot: {
      type: "string",
      description: "AMS slot as the printer screen labels it: A1–A4 (B1.. for a 2nd AMS) or ext",
      aliases: ["ams", "tray", "ams-slot"],
      placeholder: "A1-A4|ext",
    },
    est: {
      type: "string",
      description: "Estimated print time: 34m, 2h40m, 1:30, or minutes",
      aliases: ["time", "eta", "estimate", "duration", "est-time"],
      placeholder: "2h40m",
    },
    grams: {
      type: "string",
      description: "Estimated filament weight in grams, e.g. 144 or 144g",
      aliases: ["weight", "g", "est-grams"],
      placeholder: "g",
    },
    thread: {
      type: "string",
      description: "Source BB thread id (defaults to the calling thread)",
      aliases: ["thread-id", "source", "source-thread"],
      placeholder: "thr_…",
    },
    notes: { type: "string", description: "Free-form notes (plate, supports, swap points…)", aliases: ["note"] },
    json: { type: "boolean", description: "Emit JSON" },
  } as const;

  type FieldInput = {
    file?: string;
    stl?: string;
    material?: string;
    slot?: string;
    est?: string;
    grams?: string;
    thread?: string;
    notes?: string;
  };

  async function parseFields(o: FieldInput, ctx: PluginCliContext): Promise<{ patch: Partial<Job>; warnings: string[] }> {
    const patch: Partial<Job> = {};
    const warnings: string[] = [];
    const blank = (v: string) => v.trim() === "";
    if (o.file !== undefined) {
      const f = o.file.trim();
      if (f !== "" && !/\.(3mf|gcode)$/i.test(f)) warnings.push(`--file ${f} does not end in .3mf`);
      patch.file = f === "" ? null : f.split("/").pop()!;
    }
    if (o.stl !== undefined) {
      const r = await resolveStl(o.stl, ctx);
      patch.stlPath = r.path;
      patch.stlHostId = r.hostId;
      if (r.warning) warnings.push(r.warning);
    }
    if (o.material !== undefined) patch.material = blank(o.material) ? null : o.material.trim();
    if (o.slot !== undefined) {
      if (blank(o.slot)) patch.slot = null;
      else {
        const slot = parseSlot(o.slot);
        if (slot === null) throw cliError(`bad --slot ${o.slot}`, "Use A1–A4 (as on the printer screen) or ext.");
        patch.slot = slot;
      }
    }
    if (o.est !== undefined) {
      if (blank(o.est)) patch.estMinutes = null;
      else {
        const m = parseMinutes(o.est);
        if (m === null) throw cliError(`bad --est ${o.est}`, "Examples: 34m, 2h40m, 1:30, 160.");
        patch.estMinutes = m;
      }
    }
    if (o.grams !== undefined) {
      if (blank(o.grams)) patch.estGrams = null;
      else {
        const g = parseGrams(o.grams);
        if (g === null) throw cliError(`bad --grams ${o.grams}`, "Examples: 144, 144g.");
        patch.estGrams = g;
      }
    }
    if (o.thread !== undefined) patch.threadId = blank(o.thread) ? null : o.thread.trim();
    if (o.notes !== undefined) patch.notes = blank(o.notes) ? null : o.notes.trim();
    return { patch, warnings };
  }

  const withWarnings = (text: string, warnings: string[]) =>
    warnings.length ? `${text}\n${warnings.map((w) => `warning: ${w}`).join("\n")}` : text;

  bb.cli.register(
    defineCli({
      name: "print-queue",
      summary: "Bambu P1S print queue and live printer status (read-only monitoring; never starts prints)",
      description:
        "Track staged and queued prints for the P1S and see live printer status. Queue changes never send commands to the printer.",
      commands: {
        status: cliCommand({
          summary: "Live P1S status (state, file, progress, layer, ETA, temps, AMS, errors) and the queue",
          options: {
            fresh: { type: "boolean", description: "Read the printer now (~5–25 s) instead of the monitor's last report" },
            json: { type: "boolean", description: "Emit JSON" },
          },
          async run({ options }, ctx) {
            let printer: PrinterView = view;
            if (options.fresh) {
              const cfg = await settings.get();
              try {
                const snapshot = await readOnce(paths(cfg.repoPath), 60_000, ctx.signal);
                printer = { ...view, snapshot, receivedAt: Date.now(), phase: snapshot.connected ? "online" : "offline" };
              } catch (cause) {
                printer = { ...view, error: cause instanceof Error ? cause.message : String(cause) };
              }
            }
            const jobs = await readJobs();
            if (options.json) return json({ printer, ...orderedJobs(jobs) });
            const note = untrackedNote(jobs, printer);
            return {
              exitCode: 0,
              stdout: [printerSummary(printer), "", queueSummary(jobs), note].filter((x) => x !== null).join("\n"),
            };
          },
        }),
        list: cliCommand({
          summary: "List printing, queued and recent jobs",
          options: {
            all: { type: "boolean", description: "Include the full history (default: last 5 finished)" },
            json: { type: "boolean", description: "Emit JSON {active, queued, history}" },
          },
          async run({ options }) {
            const jobs = await readJobs();
            const ordered = orderedJobs(jobs);
            if (options.json) return json(options.all ? ordered : { ...ordered, history: ordered.history.slice(0, 5) });
            return { exitCode: 0, stdout: queueSummary(jobs, options.all ? Number.MAX_SAFE_INTEGER : 5) };
          },
        }),
        show: cliCommand({
          summary: "Show one job",
          positionals: [{ name: "id", description: "Job id (or unique prefix)", required: true }],
          options: { json: { type: "boolean", description: "Emit JSON" } },
          async run({ positionals, options }) {
            const job = requireJob(await readJobs(), positionals.id);
            return options.json ? json(job) : { exitCode: 0, stdout: jobDetail(job) };
          },
        }),
        add: cliCommand({
          summary: "Add a print job to the queue (does not start the printer)",
          aliases: ["enqueue", "queue"],
          positionals: [{ name: "title", description: "Job title, e.g. \"Oasis puck v2\"", required: true, variadic: true }],
          options: {
            ...jobFieldOptions,
            status: {
              type: "enum",
              values: ["queued", "printing"],
              default: "queued",
              description: "queued (default) or printing, for a job already running on the printer",
            },
            position: {
              type: "integer",
              min: 1,
              max: 999,
              description: "Insert at this 1-based queue position (default: end)",
              aliases: ["at", "pos"],
            },
            force: { type: "boolean", description: "Add even if an open job already has the same --file" },
          },
          async run({ positionals, options }, ctx) {
            const title = positionals.title.join(" ").trim();
            if (title === "") throw cliError("title is empty");
            const { patch, warnings } = await parseFields(options, ctx);
            const now = nowIso();
            const job: Job = {
              id: newId(),
              title,
              file: null,
              stlPath: null,
              stlHostId: null,
              material: null,
              slot: null,
              estMinutes: null,
              estGrams: null,
              threadId: ctx.threadId ?? null,
              notes: null,
              status: options.status,
              createdAt: now,
              updatedAt: now,
              startedAt: options.status === "printing" ? now : null,
              finishedAt: null,
              seenOnPrinter: false,
              statusBy: "manual",
              ...patch,
            };
            await mutate("add", (jobs) => {
              const key = normalizeFile(job.file);
              const dup =
                key === null ? undefined : jobs.find((j) => normalizeFile(j.file) === key && !FINISHED_STATUSES.includes(j.status));
              if (dup && !options.force) {
                throw cliError(
                  `job [${dup.id}] "${dup.title}" already tracks ${dup.file} (${dup.status})`,
                  `Use \`bb print-queue update ${dup.id} …\` to change it, or --force to add another.`,
                  "duplicate",
                );
              }
              if (job.status === "printing" && jobs.some((j) => j.status === "printing")) {
                warnings.push("another job is already marked printing");
              }
              let next = [...jobs, job];
              if (options.position !== undefined && job.status === "queued") {
                next = moveQueued(next, job.id, options.position);
              }
              return { jobs: next, result: undefined };
            });
            if (options.json) return json({ job, warnings });
            return { exitCode: 0, stdout: withWarnings(`Added ${jobLine(job)}  [${job.status}]`, warnings) };
          },
        }),
        update: cliCommand({
          summary: "Change a job's fields (pass \"\" to clear one)",
          aliases: ["edit", "set"],
          positionals: [{ name: "id", description: "Job id (or unique prefix)", required: true }],
          options: {
            ...jobFieldOptions,
            title: { type: "string", description: "New title", aliases: ["name"] },
          },
          async run({ positionals, options }, ctx) {
            const { patch, warnings } = await parseFields(options, ctx);
            if (options.title !== undefined && options.title.trim() !== "") patch.title = options.title.trim();
            if (Object.keys(patch).length === 0) throw cliError("nothing to update", "Pass at least one field option.");
            const updated = await mutate("update", (jobs) => {
              const job = requireJob(jobs, positionals.id);
              const next: Job = { ...job, ...patch, updatedAt: nowIso() };
              return { jobs: jobs.map((j) => (j.id === job.id ? next : j)), result: next };
            });
            if (options.json) return json({ job: updated, warnings });
            return { exitCode: 0, stdout: withWarnings(`Updated\n${jobDetail(updated)}`, warnings) };
          },
        }),
        mark: cliCommand({
          summary: "Set a job's status: queued | printing | done | failed | cancelled (queue only; never touches the printer)",
          aliases: ["status-set", "mark-as"],
          positionals: [
            { name: "id", description: "Job id (or unique prefix)", required: true },
            { name: "status", description: "queued | printing | done | failed | cancelled", required: true },
          ],
          options: { json: { type: "boolean", description: "Emit JSON" } },
          async run({ positionals, options }) {
            const status = positionals.status.toLowerCase() as JobStatus;
            if (!JOB_STATUSES.includes(status)) {
              throw cliError(`unknown status ${positionals.status}`, `Use one of: ${JOB_STATUSES.join(", ")}.`);
            }
            const updated = await mutate("mark", (jobs) => {
              const job = requireJob(jobs, positionals.id);
              const next = withStatus(job, status, nowIso(), "manual");
              return { jobs: jobs.map((j) => (j.id === job.id ? next : j)), result: next };
            });
            return options.json ? json(updated) : { exitCode: 0, stdout: `[${updated.id}] ${updated.title} → ${updated.status}` };
          },
        }),
        active: cliCommand({
          summary: "Show the job being printed with live progress, or mark <id> as printing",
          positionals: [{ name: "id", description: "Job to mark printing (omit to show the active job)" }],
          options: { json: { type: "boolean", description: "Emit JSON" } },
          async run({ positionals, options }) {
            if (positionals.id !== undefined) {
              const updated = await mutate("mark", (jobs) => {
                const job = requireJob(jobs, positionals.id!);
                const next = withStatus(job, "printing", nowIso(), "manual");
                return { jobs: jobs.map((j) => (j.id === job.id ? next : j)), result: next };
              });
              return options.json ? json(updated) : { exitCode: 0, stdout: `[${updated.id}] ${updated.title} → printing` };
            }
            const { active } = orderedJobs(await readJobs());
            if (options.json) return json({ active, printer: view });
            if (active.length === 0) return { exitCode: 0, stdout: `No job marked printing.\n\n${printerSummary(view)}` };
            return { exitCode: 0, stdout: `${active.map(jobDetail).join("\n\n")}\n\n${printerSummary(view)}` };
          },
        }),
        move: cliCommand({
          summary: "Reorder a queued job: up | down | top | bottom | <position>",
          aliases: ["reorder"],
          positionals: [
            { name: "id", description: "Queued job id (or unique prefix)", required: true },
            { name: "to", description: "up, down, top, bottom, or a 1-based position", required: true },
          ],
          options: { json: { type: "boolean", description: "Emit JSON" } },
          async run({ positionals, options }) {
            const raw = positionals.to.toLowerCase();
            const to =
              raw === "up" || raw === "down" || raw === "top" || raw === "bottom"
                ? raw
                : /^\d+$/.test(raw) && Number(raw) >= 1
                  ? Number(raw)
                  : null;
            if (to === null) throw cliError(`bad position ${positionals.to}`, "Use up, down, top, bottom, or a number ≥ 1.");
            const jobs = await mutate("move", (current) => {
              const job = requireJob(current, positionals.id);
              if (job.status !== "queued") throw cliError(`[${job.id}] is ${job.status}, not queued`);
              const next = moveQueued(current, job.id, to);
              return { jobs: next, result: next };
            });
            const { queued } = orderedJobs(jobs);
            return options.json ? json({ queued }) : { exitCode: 0, stdout: queued.map((j, i) => jobLine(j, i + 1)).join("\n") };
          },
        }),
        remove: cliCommand({
          summary: "Remove one job from the queue or history",
          aliases: ["rm", "delete"],
          positionals: [{ name: "id", description: "Job id (or unique prefix)", required: true }],
          options: { json: { type: "boolean", description: "Emit JSON" } },
          async run({ positionals, options }) {
            const removed = await mutate("remove", (jobs) => {
              const job = requireJob(jobs, positionals.id);
              return { jobs: jobs.filter((j) => j.id !== job.id), result: job };
            });
            return options.json ? json({ removed }) : { exitCode: 0, stdout: `Removed [${removed.id}] ${removed.title}` };
          },
        }),
        start: cliCommand({
          summary: "START a queued job on the P1S (needs --plate-clear; checks idle, no errors, file on SD, AMS slot material)",
          description:
            "Only after the user has confirmed the build plate is clear. Starts a file already on the SD card (stage_job.py uploads it). Bed levelling is off unless --bed-level.",
          positionals: [{ name: "id", description: "Queued job id (or unique prefix)", required: true }],
          options: {
            "plate-clear": {
              type: "boolean",
              description: "Required: the user confirmed the build plate is clear",
              aliases: ["plate-is-clear", "bed-clear"],
            },
            "bed-level": { type: "boolean", description: "Run bed levelling before printing (default off)", aliases: ["level"] },
            "dry-run": { type: "boolean", description: "Run every check on the printer, send nothing", aliases: ["check"] },
            "ams-map": {
              type: "string",
              description: "Override the AMS mapping, 0-based trays per filament, e.g. 2,0 (multi-filament jobs)",
              aliases: ["ams-mapping", "mapping"],
              placeholder: "2[,0]",
            },
            "ignore-hms": { type: "boolean", description: "Start despite HMS alerts (only for ones the user cleared)" },
            "ignore-error": {
              type: "integer",
              min: 1,
              max: 2147483647,
              description: "Ignore this stale print_error code (only one the user cleared on screen)",
            },
            json: { type: "boolean", description: "Emit JSON" },
          },
          async run({ positionals, options }, ctx) {
            if (!options["plate-clear"] && !options["dry-run"]) {
              throw cliError(
                "starting a print needs --plate-clear",
                "Ask the user to confirm the build plate is clear, then rerun with --plate-clear. Use --dry-run to check without starting.",
                "confirmation_required",
              );
            }
            let amsMap: number[] | undefined;
            if (options["ams-map"] !== undefined) {
              amsMap = options["ams-map"].split(",").map((x) => Number(x.trim()));
              if (amsMap.length === 0 || amsMap.some((n) => !Number.isInteger(n) || n < 0 || (n > 15 && n !== 254))) {
                throw cliError(`bad --ams-map ${options["ams-map"]}`, "Use 0-based tray numbers, e.g. 2 or 2,0 (254 = external spool).");
              }
            }
            const r = await startJob(
              positionals.id,
              {
                bedLevel: options["bed-level"],
                dryRun: options["dry-run"],
                amsMap,
                ignoreHms: options["ignore-hms"],
                ignoreError: options["ignore-error"],
              },
              ctx.signal,
            );
            return controlReply(r, options.json);
          },
        }),
        pause: cliCommand({
          summary: "Pause the running print",
          options: { json: { type: "boolean", description: "Emit JSON" } },
          async run({ options }, ctx) {
            return controlReply(await printerAction("pause", false, ctx.signal), options.json);
          },
        }),
        resume: cliCommand({
          summary: "Resume a paused print",
          options: { json: { type: "boolean", description: "Emit JSON" } },
          async run({ options }, ctx) {
            return controlReply(await printerAction("resume", false, ctx.signal), options.json);
          },
        }),
        stop: cliCommand({
          summary: "STOP (cancel) the current print; needs --confirm. The job is marked cancelled",
          options: {
            confirm: { type: "boolean", description: "Required: the user asked to stop this print", aliases: ["yes", "force"] },
            json: { type: "boolean", description: "Emit JSON" },
          },
          async run({ options }, ctx) {
            if (!options.confirm) {
              throw cliError("stopping a print needs --confirm", "Only stop when the user asked to; rerun with --confirm.", "confirmation_required");
            }
            return controlReply(await printerAction("stop", true, ctx.signal), options.json);
          },
        }),
        light: cliCommand({
          summary: "Chamber light: on | off | toggle",
          aliases: ["lights", "led"],
          positionals: [{ name: "mode", description: "on, off, or toggle", required: true }],
          options: { json: { type: "boolean", description: "Emit JSON" } },
          async run({ positionals, options }, ctx) {
            const mode = positionals.mode.toLowerCase();
            if (mode !== "on" && mode !== "off" && mode !== "toggle") throw cliError(`bad mode ${positionals.mode}`, "Use on, off, or toggle.");
            const on = mode === "toggle" ? view.snapshot?.light !== "on" : mode === "on";
            return controlReply(await printerAction(on ? "light_on" : "light_off", false, ctx.signal), options.json);
          },
        }),
        clear: cliCommand({
          summary: "Clear finished jobs (done, failed, cancelled) from history",
          options: {
            keep: { type: "integer", min: 0, max: 1000, default: 0, description: "Keep this many most recent finished jobs" },
            json: { type: "boolean", description: "Emit JSON" },
          },
          async run({ options }) {
            const removed = await mutate("clear", (jobs) => {
              const { history } = orderedJobs(jobs);
              const drop = new Set(history.slice(options.keep).map((j) => j.id));
              return { jobs: drop.size ? jobs.filter((j) => !drop.has(j.id)) : null, result: drop.size };
            });
            return options.json ? json({ removed }) : { exitCode: 0, stdout: `Cleared ${removed} finished job(s).` };
          },
        }),
      },
    }),
  );

  bb.onDispose(() => {
    restartMonitor = null;
  });

  bb.log.info(`print-queue loaded (status script ${script})`);
}
