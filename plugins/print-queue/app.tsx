// bb-plugin-print-queue — frontend entry.
//
// The Print Queue page: live P1S card, the ordered queue, and recent history.
// Data comes from the server over RPC; the server pushes printer snapshots on
// the "printer" realtime channel and a refetch hint on "queue".
//
// "Open STL" links hand a host file target to BB, which opens it with the
// user's .stl opener (the STL Viewer plugin) in the page's side panel.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  definePluginApp,
  experimental_FileLink as FileLink,
  useBbNavigate,
  useRealtime,
  useRpc,
  type ExperimentalBadge,
} from "@get-bb/plugin-sdk/app";
import type { JobView, PrinterView, Snapshot, Tray, rpcContract } from "./server";
import { formatMinutes, normalizeFile, slotToTray, trayNowToSlot } from "./src/format";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { LiveControls, StartPrintDialog } from "./src/ui-controls";

const PLUGIN_ID = "print-queue";
const PRINTER_ICON = `${PLUGIN_ID}/printer`;
const RUNNING = new Set(["RUNNING", "PAUSE", "PREPARE", "SLICING"]);

type State = { jobs: JobView[]; printer: PrinterView; defaultHostId: string | null };

// ------------------------------------------------------------------ data

function usePrintQueue() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const report = useCallback((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)), []);
  const refetch = useCallback(() => {
    rpc.call("state").then((next) => {
      setState(next);
      setError(null);
    }, report);
  }, [rpc, report]);
  useEffect(refetch, [refetch]);
  useRealtime("queue", refetch);
  useRealtime("printer", (payload) => {
    if (payload && typeof payload === "object" && "phase" in payload) {
      setState((prev) => (prev ? { ...prev, printer: payload as PrinterView } : prev));
    }
  });
  const act = useCallback(
    (p: Promise<unknown>) => {
      p.then(refetch, report);
    },
    [refetch, report],
  );
  return { rpc, state, error, act };
}

function usePrinterOnly(): PrinterView | null {
  const rpc = useRpc<typeof rpcContract>();
  const [printer, setPrinter] = useState<PrinterView | null>(null);
  useEffect(() => {
    rpc.call("printer").then(setPrinter, () => setPrinter(null));
  }, [rpc]);
  useRealtime("printer", (payload) => {
    if (payload && typeof payload === "object" && "phase" in payload) setPrinter(payload as PrinterView);
  });
  return printer;
}

function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

// ------------------------------------------------------------------ formatting

function ago(ms: number | null, now: number): string {
  if (ms === null) return "never";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function when(iso: string | null): string {
  if (iso === null) return "";
  const d = new Date(iso);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? clock(d.getTime()) : d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + clock(d.getTime());
}

function temp(t: { temp: number | null; target: number | null }): string {
  const cur = t.temp === null ? "–" : Math.round(t.temp);
  return t.target ? `${cur}° / ${Math.round(t.target)}°` : `${cur}°`;
}

/** Only #rrggbb from the printer ever reaches a style attribute. */
function safeColor(c: string | null | undefined): string | null {
  return c && /^#[0-9a-f]{6}$/i.test(c) ? c : null;
}

function trayFor(snapshot: Snapshot | null, slot: string | null): Tray | null {
  if (!snapshot) return null;
  if (slot === "ext") return snapshot.ams.external;
  const pos = slotToTray(slot);
  if (!pos) return null;
  return snapshot.ams.units.find((u) => u.id === pos.unit)?.trays.find((t) => t.id === pos.tray) ?? null;
}

const STATE_META: Record<string, { label: string; tone: "live" | "warn" | "bad" | "ok" | "idle" }> = {
  RUNNING: { label: "Printing", tone: "live" },
  PREPARE: { label: "Preparing", tone: "live" },
  SLICING: { label: "Slicing", tone: "live" },
  PAUSE: { label: "Paused", tone: "warn" },
  FINISH: { label: "Finished", tone: "ok" },
  FAILED: { label: "Failed", tone: "bad" },
  IDLE: { label: "Idle", tone: "idle" },
};

const TONE_CLASS = {
  live: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  warn: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  bad: "bg-destructive/15 text-destructive",
  ok: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  idle: "bg-muted text-muted-foreground",
} as const;

// ------------------------------------------------------------------ small pieces

function Pill({ tone, children }: { tone: keyof typeof TONE_CLASS; children: ReactNode }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium", TONE_CLASS[tone])}>
      {tone === "live" ? <span className="size-1.5 animate-pulse rounded-full bg-current" /> : null}
      {children}
    </span>
  );
}

function Swatch({ color, title, className }: { color: string | null; title?: string; className?: string }) {
  const c = safeColor(color);
  return (
    <span
      title={title}
      className={cn("inline-block size-3 shrink-0 rounded-full border border-border", !c && "bg-muted", className)}
      style={c ? { backgroundColor: c } : undefined}
    />
  );
}

function Section({ title, count, action, children }: { title: string; count?: number; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {count !== undefined ? <span className="text-xs text-muted-foreground">{count}</span> : null}
        <div className="ml-auto">{action}</div>
      </div>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="rounded-lg border border-dashed border-border px-4 py-5 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function IconButton({ label, icon, onClick, disabled, tone }: { label: string; icon: string; onClick: () => void; disabled?: boolean; tone?: "danger" }) {
  return (
    <span title={label} className="inline-flex">
      <Button
        variant="ghost"
        size="icon"
        className={cn("size-8 text-muted-foreground hover:text-foreground", tone === "danger" && "hover:text-destructive")}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
      >
        <Icon name={icon} className="size-4" />
      </Button>
    </span>
  );
}

function StlLink({ job, hostId, compact }: { job: JobView; hostId: string | null; compact?: boolean }) {
  const host = job.stlHostId ?? hostId;
  if (!job.stlPath || !host) return null;
  const name = job.stlPath.split("/").pop();
  return (
    <FileLink
      target={{ kind: "host", hostId: host, path: job.stlPath }}
      title={`Open ${job.stlPath} in the STL viewer`}
      className={cn(
        "inline-flex h-8 items-center gap-1.5 rounded-md border border-input px-2.5 text-xs font-medium text-foreground no-underline hover:bg-state-hover",
      )}
    >
      <Icon name="Layers" className="size-3.5" />
      {compact ? "STL" : `Open STL`}
      {!compact && name ? <span className="hidden font-mono text-[11px] text-muted-foreground sm:inline">{name}</span> : null}
    </FileLink>
  );
}

function ThreadChip({ job }: { job: JobView }) {
  const navigate = useBbNavigate();
  if (!job.threadId) return null;
  const label = job.threadTitle ?? job.threadId;
  return (
    <button
      type="button"
      onClick={() => navigate.toThread(job.threadId!)}
      title={`Open thread ${job.threadId}`}
      className="inline-flex max-w-[16rem] items-center gap-1 truncate rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
    >
      <Icon name="MessageSquare" className="size-3.5 shrink-0" />
      <span className="truncate">{label}</span>
    </button>
  );
}

function MaterialChip({ job, snapshot }: { job: JobView; snapshot: Snapshot | null }) {
  if (!job.material && !job.slot) return null;
  const tray = trayFor(snapshot, job.slot);
  const mismatch =
    tray && job.material && tray.type && !job.material.toUpperCase().includes(tray.type.toUpperCase().replace(/-S$/, ""));
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 text-xs", mismatch ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground")}
      title={
        tray
          ? `${job.slot} holds ${tray.type ?? "nothing"}${tray.color ? ` ${tray.color}` : ""}${mismatch ? " — check the spool" : ""}`
          : undefined
      }
    >
      <Swatch color={tray?.color ?? null} />
      {[job.material, job.slot].filter(Boolean).join(" · ")}
      {mismatch ? <Icon name="AlertTriangle" className="size-3.5" /> : null}
    </span>
  );
}

// ------------------------------------------------------------------ live card

function AmsStrip({ snapshot }: { snapshot: Snapshot }) {
  const loaded = trayNowToSlot(snapshot.ams.trayNow);
  const trays = snapshot.ams.units.flatMap((u) =>
    u.trays.map((t) => ({ slot: `${String.fromCharCode(65 + Number(u.id))}${Number(t.id) + 1}`, t })),
  );
  if (trays.length === 0) return null;
  return (
    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
      {trays.map(({ slot, t }) => (
        <div
          key={slot}
          className={cn(
            "flex min-w-0 items-center gap-2 rounded-md border px-2 py-1.5",
            slot === loaded ? "border-sky-500/60 bg-sky-500/10 ring-1 ring-sky-500/40" : "border-border",
          )}
          title={`${slot}: ${t.type ?? "empty"}${t.brand ? ` (${t.brand})` : ""}${t.color ? ` ${t.color}` : ""}`}
        >
          <Swatch color={t.color} className="size-4" />
          <div className="min-w-0 leading-tight">
            <div className="text-[11px] font-medium text-muted-foreground">
              {slot}
              {slot === loaded ? " · loaded" : ""}
            </div>
            <div className="truncate text-xs">{t.type ?? "empty"}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="truncate text-sm font-medium tabular-nums">{value}</div>
      {sub ? <div className="truncate text-xs text-muted-foreground">{sub}</div> : null}
    </div>
  );
}

function LiveCard({ state, act, now }: { state: State; act: (p: Promise<unknown>) => void; now: number }) {
  const rpc = useRpc<typeof rpcContract>();
  const { printer } = state;
  const s = printer.snapshot;
  const online = printer.phase === "online" && s?.haveReport;
  const key = s ? (normalizeFile(s.file) ?? normalizeFile(s.subtask)) : null;
  const printing = state.jobs.filter((j) => j.status === "printing");
  const job =
    (key && state.jobs.find((j) => j.status !== "queued" && normalizeFile(j.file) === key && (j.status === "printing" || RUNNING.has(s?.state ?? "")))) ||
    printing[0] ||
    null;
  const meta = STATE_META[s?.state ?? ""] ?? { label: s?.state ?? "Unknown", tone: "idle" as const };
  const running = RUNNING.has(s?.state ?? "");
  const pct = Math.max(0, Math.min(100, s?.percent ?? 0));
  const errors = s ? [...(s.printError ? [`Print error ${s.printError}`] : []), ...s.hms.map((h) => `HMS ${h.attr ?? "?"}/${h.code ?? "?"}`)] : [];
  const untracked = s && running && key && !state.jobs.some((j) => normalizeFile(j.file) === key && j.status !== "done");

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="space-y-4 p-4">
        <div className="flex flex-wrap items-start gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
            <Icon name={PRINTER_ICON} fallback="Zap" className="size-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {online ? <Pill tone={meta.tone}>{meta.label}</Pill> : <Pill tone="idle">{printer.phase === "disabled" ? "Monitor off" : printer.phase === "starting" ? "Connecting…" : "Offline"}</Pill>}
              <span className="text-xs text-muted-foreground">Bambu P1S</span>
            </div>
            <div className="mt-1 truncate text-base font-semibold">{job?.title ?? s?.file ?? "No active print"}</div>
            {s?.file ? <div className="truncate font-mono text-xs text-muted-foreground">{s.file}</div> : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {job ? <StlLink job={job} hostId={state.defaultHostId} /> : null}
          </div>
        </div>

        {online && s && (running || s.state === "FINISH" || s.state === "FAILED") ? (
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between text-sm tabular-nums">
              <span className="text-2xl font-semibold">{pct}%</span>
              <span className="text-muted-foreground">
                {running && s.remainingMin !== null
                  ? `${formatMinutes(s.remainingMin)} left · done ≈ ${clock(now + s.remainingMin * 60_000)}`
                  : meta.label}
              </span>
            </div>
            <div
              className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              aria-label="Print progress"
            >
              <div
                className={cn(
                  "h-full rounded-full transition-[width] duration-700",
                  s.state === "FAILED" ? "bg-destructive" : s.state === "PAUSE" ? "bg-amber-500" : s.state === "FINISH" ? "bg-emerald-500" : "bg-sky-500",
                )}
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        ) : null}

        {online && s ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Layer" value={s.totalLayers ? `${s.layer ?? 0} / ${s.totalLayers}` : "—"} />
            <Stat label="Nozzle" value={temp(s.nozzle)} sub={s.nozzle.diameter ? `${s.nozzle.diameter} mm ${s.nozzle.type ?? ""}` : undefined} />
            <Stat label="Bed" value={temp(s.bed)} />
            <Stat
              label="Job"
              value={job ? (job.estMinutes !== null ? `est ${formatMinutes(job.estMinutes)}` : "tracked") : "—"}
              sub={job?.startedAt ? `started ${when(job.startedAt)}` : undefined}
            />
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {printer.error ?? (printer.phase === "disabled" ? "Monitoring is off in the plugin settings." : "Waiting for the first report from the printer…")}
          </p>
        )}

        <LiveControls printer={printer} />

        {online && s ? <AmsStrip snapshot={s} /> : null}

        {errors.length > 0 ? (
          <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            <Icon name="AlertTriangle" className="mt-0.5 size-4 shrink-0" />
            <span>{errors.join(" · ")}</span>
          </div>
        ) : null}

        {untracked ? (
          <p className="text-xs text-muted-foreground">
            This file is not in the queue. Register it with{" "}
            <code className="rounded bg-muted px-1">bb print-queue add "…" --file {s?.file} --status printing</code>.
          </p>
        ) : null}
      </div>

      {job ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/30 px-4 py-2">
          <MaterialChip job={job} snapshot={s} />
          <ThreadChip job={job} />
          {job.status === "printing" ? (
            <div className="ml-auto flex items-center gap-1">
              <span className="mr-1 hidden text-xs text-muted-foreground sm:inline">Queue only:</span>
              <Button size="sm" variant="outline" onClick={() => act(rpc.call("job_mark", { id: job.id, status: "done" }))}>
                <Icon name="Check" className="size-3.5" /> Done
              </Button>
              <Button size="sm" variant="ghost" onClick={() => act(rpc.call("job_mark", { id: job.id, status: "failed" }))}>
                Failed
              </Button>
            </div>
          ) : (
            <span className="ml-auto text-xs text-muted-foreground">{job.status}</span>
          )}
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ queue + history

function QueueRow({
  job,
  index,
  total,
  state,
  act,
}: {
  job: JobView;
  index: number;
  total: number;
  state: State;
  act: (p: Promise<unknown>) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [confirm, setConfirm] = useState(false);
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    if (!confirm) return;
    const t = setTimeout(() => setConfirm(false), 4000);
    return () => clearTimeout(t);
  }, [confirm]);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 sm:flex-nowrap">
      <span className="flex size-6 shrink-0 items-center justify-center self-start rounded-full bg-muted text-xs font-semibold tabular-nums sm:self-center">{index + 1}</span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-sm font-medium">{job.title}</span>
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{job.id}</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {job.file ? <span className="truncate font-mono text-xs text-muted-foreground">{job.file}</span> : null}
          <MaterialChip job={job} snapshot={state.printer.snapshot} />
          {job.estMinutes !== null || job.estGrams !== null ? (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Icon name="Clock" className="size-3.5" />
              {[job.estMinutes !== null ? formatMinutes(job.estMinutes) : null, job.estGrams !== null ? `${job.estGrams} g` : null]
                .filter(Boolean)
                .join(" · ")}
            </span>
          ) : null}
          <ThreadChip job={job} />
        </div>
        {job.notes ? <p className="text-xs text-muted-foreground">{job.notes}</p> : null}
      </div>
      <div className="flex w-full shrink-0 items-center justify-end gap-0.5 sm:w-auto">
        <StlLink job={job} hostId={state.defaultHostId} compact />
        <IconButton label="Move up" icon="ArrowUp" disabled={index === 0} onClick={() => act(rpc.call("job_move", { id: job.id, to: "up" }))} />
        <IconButton label="Move down" icon="ArrowDown" disabled={index === total - 1} onClick={() => act(rpc.call("job_move", { id: job.id, to: "down" }))} />
        <IconButton label="Start print on the P1S…" icon="Play" onClick={() => setStarting(true)} />
        <IconButton label="Mark done" icon="Check" onClick={() => act(rpc.call("job_mark", { id: job.id, status: "done" }))} />
        {confirm ? (
          <Button size="sm" variant="destructive" className="h-8" onClick={() => act(rpc.call("job_remove", { id: job.id }))}>
            Remove?
          </Button>
        ) : (
          <IconButton label="Remove from queue" icon="Trash2" tone="danger" onClick={() => setConfirm(true)} />
        )}
      </div>
      <StartPrintDialog job={job} open={starting} onOpenChange={setStarting} />
    </li>
  );
}

const HISTORY_ICON: Record<string, { icon: string; className: string }> = {
  done: { icon: "CircleCheck", className: "text-emerald-600 dark:text-emerald-400" },
  failed: { icon: "CircleX", className: "text-destructive" },
  cancelled: { icon: "X", className: "text-muted-foreground" },
};

function HistoryRow({ job, state, act }: { job: JobView; state: State; act: (p: Promise<unknown>) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const meta = HISTORY_ICON[job.status] ?? HISTORY_ICON.cancelled!;
  const took =
    job.startedAt && job.finishedAt ? (new Date(job.finishedAt).getTime() - new Date(job.startedAt).getTime()) / 60_000 : null;
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 sm:flex-nowrap">
      <Icon name={meta.icon} className={cn("size-4 shrink-0", meta.className)} aria-label={job.status} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-sm">{job.title}</span>
          <span className="shrink-0 text-xs text-muted-foreground">
            {job.status}
            {job.statusBy === "auto" ? " (auto)" : ""} · {when(job.finishedAt)}
            {took !== null && took > 0 ? ` · took ${formatMinutes(took)}` : ""}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3">
          {job.file ? <span className="truncate font-mono text-[11px] text-muted-foreground">{job.file}</span> : null}
          <ThreadChip job={job} />
        </div>
      </div>
      <div className="flex w-full shrink-0 items-center justify-end gap-0.5 sm:w-auto">
        <StlLink job={job} hostId={state.defaultHostId} compact />
        <IconButton label="Queue again" icon="RotateCcw" onClick={() => act(rpc.call("job_mark", { id: job.id, status: "queued" }))} />
        <IconButton label="Remove from history" icon="Trash2" tone="danger" onClick={() => act(rpc.call("job_remove", { id: job.id }))} />
      </div>
    </li>
  );
}

// ------------------------------------------------------------------ page

function PrintQueuePage() {
  const { rpc, state, error, act } = usePrintQueue();
  const now = useNow(5000);
  const ordered = useMemo(() => {
    const jobs = state?.jobs ?? [];
    return {
      queued: jobs.filter((j) => j.status === "queued"),
      history: jobs
        .filter((j) => j.status === "done" || j.status === "failed" || j.status === "cancelled")
        .sort((a, b) => (b.finishedAt ?? b.updatedAt).localeCompare(a.finishedAt ?? a.updatedAt)),
      printing: jobs.filter((j) => j.status === "printing"),
    };
  }, [state]);
  const [showAll, setShowAll] = useState(false);

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl space-y-6 px-4 pb-8 pt-3 md:px-5 md:pt-4">
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        {state === null ? (
          <Empty>Loading print queue…</Empty>
        ) : (
          <>
            <LiveCard state={state} act={act} now={now} />

            {ordered.printing.length > 1 ? (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                {ordered.printing.length} jobs are marked printing: {ordered.printing.map((j) => j.title).join(", ")}.
              </p>
            ) : null}

            <Section title="Up next" count={ordered.queued.length}>
              {ordered.queued.length === 0 ? (
                <Empty>
                  Queue is empty. Agents add jobs with <code>bb print-queue add "Title" --file x.3mf --stl path.stl</code>.
                </Empty>
              ) : (
                <ol className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                  {ordered.queued.map((job, i) => (
                    <QueueRow key={job.id} job={job} index={i} total={ordered.queued.length} state={state} act={act} />
                  ))}
                </ol>
              )}
            </Section>

            <Section
              title="Recent"
              count={ordered.history.length}
              action={
                ordered.history.length > 0 ? (
                  <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => act(rpc.call("history_clear"))}>
                    Clear history
                  </Button>
                ) : null
              }
            >
              {ordered.history.length === 0 ? (
                <Empty>No finished prints yet.</Empty>
              ) : (
                <>
                  <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                    {(showAll ? ordered.history : ordered.history.slice(0, 8)).map((job) => (
                      <HistoryRow key={job.id} job={job} state={state} act={act} />
                    ))}
                  </ul>
                  {ordered.history.length > 8 ? (
                    <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setShowAll((v) => !v)}>
                      {showAll ? "Show fewer" : `Show all ${ordered.history.length}`}
                    </Button>
                  ) : null}
                </>
              )}
            </Section>

            <p className="text-xs text-muted-foreground">
              Status comes from the P1S over LAN MQTT, and finished or failed prints update their job automatically.
              Start, Pause/Resume, Stop and the light send commands to the printer; Start needs the plate-clear
              confirmation and Stop asks first. Every other button only changes the queue.
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function HeaderStatus() {
  const printer = usePrinterOnly();
  const now = useNow(5000);
  if (!printer) return null;
  const online = printer.phase === "online";
  return (
    <span className="mr-1 inline-flex items-center gap-1.5 text-xs text-muted-foreground" title={printer.error ?? undefined}>
      <span className={cn("size-2 rounded-full", online ? "bg-emerald-500" : printer.phase === "disabled" ? "bg-muted-foreground" : "bg-amber-500")} />
      {online ? `Live · ${ago(printer.receivedAt, now)}` : printer.phase === "disabled" ? "Monitor off" : printer.phase === "starting" ? "Connecting…" : "Offline"}
    </span>
  );
}

function usePrintBadge(): ExperimentalBadge | null {
  const printer = usePrinterOnly();
  const s = printer?.snapshot;
  if (!printer || printer.phase !== "online" || !s?.haveReport) return null;
  if (s.printError || s.hms.length > 0) return { text: "ERR", tone: "critical", label: "Printer reports an error" };
  if (s.state === "PAUSE") return { text: "PAUSE", tone: "warning", label: "Print paused" };
  if (s.state === "FAILED") return { text: "FAIL", tone: "critical", label: "Print failed" };
  if (s.state === "RUNNING" || s.state === "PREPARE") {
    const pct = Math.max(0, Math.min(100, s.percent ?? 0));
    return { text: `${pct}%`, label: `Printing ${pct}%${s.remainingMin !== null ? `, ${formatMinutes(s.remainingMin)} left` : ""}` };
  }
  return null;
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "print-queue",
    title: "Print Queue",
    icon: PRINTER_ICON,
    path: "queue",
    component: PrintQueuePage,
    headerContent: HeaderStatus,
    experimental_useBadge: usePrintBadge,
  });
});
