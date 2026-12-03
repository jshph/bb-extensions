// Printer control UI: Start-print dialog (plate-clear confirmation + live
// preflight checklist), Pause/Resume, Stop (confirm dialog) and the chamber
// light toggle. Every action goes through the server, which re-checks state,
// and through p1s_control.py, which checks again right before publishing.
import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { Check, ControlResult, JobView, PrinterView, rpcContract } from "../server";
import { formatMinutes } from "./format";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

function useControlCall() {
  const rpc = useRpc<typeof rpcContract>();
  const [pending, setPending] = useState<string | null>(null);
  const run = useCallback(async (label: string, call: () => Promise<ControlResult>): Promise<ControlResult | null> => {
    setPending(label);
    try {
      const r = await call();
      if (r.ok) toast.success(r.message);
      else toast.error(r.message);
      return r;
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      setPending(null);
    }
  }, []);
  return { rpc, pending, run };
}

function CheckList({ checks }: { checks: Check[] }) {
  return (
    <ul className="space-y-1 text-sm">
      {checks.map((c) => (
        <li key={c.name} className="flex items-start gap-2">
          <Icon
            name={c.ok ? "CircleCheck" : "CircleX"}
            className={cn("mt-0.5 size-4 shrink-0", c.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive")}
            aria-label={c.ok ? "passed" : "failed"}
          />
          <span className="min-w-0">
            <span className={cn(!c.ok && "font-medium")}>{c.name}</span>
            <span className="text-muted-foreground"> — {c.detail}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function Toggle({ checked, onChange, children, disabled }: { checked: boolean; onChange: (v: boolean) => void; children: React.ReactNode; disabled?: boolean }) {
  return (
    <label className={cn("flex cursor-pointer items-start gap-2.5 text-sm", disabled && "cursor-not-allowed opacity-60")}>
      <input
        type="checkbox"
        className="mt-0.5 size-4 shrink-0 accent-foreground"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>{children}</span>
    </label>
  );
}

/** "Start print" for a queued job: live checklist, plate-clear confirmation, then start. */
export function StartPrintDialog({ job, open, onOpenChange }: { job: JobView; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { rpc, pending, run } = useControlCall();
  const [check, setCheck] = useState<{ ok: boolean; checks: Check[]; controlsEnabled: boolean } | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [plateClear, setPlateClear] = useState(false);
  const [bedLevel, setBedLevel] = useState(false);
  const [result, setResult] = useState<ControlResult | null>(null);

  const recheck = useCallback(() => {
    rpc.call("job_start_check", { id: job.id }).then(
      (r) => {
        setCheck(r);
        setCheckError(null);
      },
      (e: unknown) => setCheckError(e instanceof Error ? e.message : String(e)),
    );
  }, [rpc, job.id]);

  useEffect(() => {
    if (!open) return;
    setPlateClear(false);
    setBedLevel(false);
    setResult(null);
    setCheck(null);
    recheck();
    const t = setInterval(recheck, 5000);
    return () => clearInterval(t);
  }, [open, recheck]);

  const canStart = check?.ok === true && plateClear && pending === null;
  const start = async () => {
    const r = await run("start", () => rpc.call("job_start", { id: job.id, plateClear: true, bedLevel }));
    setResult(r);
    if (r?.ok) onOpenChange(false);
    else recheck();
  };

  return (
    <Dialog open={open} onOpenChange={(v) => pending === null && onOpenChange(v)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Start print on the P1S</DialogTitle>
          <DialogDescription>
            {job.title} · <span className="font-mono">{job.file ?? "no file"}</span>
            {job.estMinutes !== null ? ` · ~${formatMinutes(job.estMinutes)}` : ""}
            {job.slot ? ` · ${[job.material, job.slot].filter(Boolean).join(" in ")}` : ""}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="rounded-lg border border-border p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Preflight (live)</span>
              <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={recheck}>
                Recheck
              </Button>
            </div>
            {checkError ? (
              <p className="text-sm text-destructive">{checkError}</p>
            ) : check === null ? (
              <p className="text-sm text-muted-foreground">Checking…</p>
            ) : (
              <>
                <CheckList checks={check.checks} />
                {!check.controlsEnabled ? (
                  <p className="mt-2 text-sm text-destructive">Printer controls are off in the plugin settings.</p>
                ) : null}
                <p className="mt-2 text-xs text-muted-foreground">
                  The printer checks again right before starting: SD-card file, state, errors, and the spool in the slot.
                </p>
              </>
            )}
          </div>

          {result && !result.ok && result.checks.length > 0 ? (
            <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3">
              <p className="mb-2 text-sm font-medium text-destructive">The printer refused: {result.message}</p>
              <CheckList checks={result.checks.filter((c) => !c.ok)} />
            </div>
          ) : null}

          <div className="space-y-2.5">
            <Toggle checked={plateClear} onChange={setPlateClear} disabled={pending !== null}>
              <span className="font-medium">The build plate is clear</span>
              <span className="block text-xs text-muted-foreground">
                I've checked the textured PEI plate is empty and seated. Nothing on the printer can sense this.
              </span>
            </Toggle>
            <Toggle checked={bedLevel} onChange={setBedLevel} disabled={pending !== null}>
              Run bed levelling first <span className="text-xs text-muted-foreground">(off by default)</span>
            </Toggle>
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" disabled={pending !== null} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!canStart} onClick={() => void start()}>
            {pending === "start" ? <Icon name="Spinner" className="size-4 animate-spin" /> : <Icon name="Play" className="size-4" />}
            {pending === "start" ? "Starting…" : "Start print"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const ACTIVE = new Set(["RUNNING", "PREPARE", "PAUSE"]);

/** Pause / Resume / Stop / chamber light for the live print card. */
export function LiveControls({ printer }: { printer: PrinterView }) {
  const { rpc, pending, run } = useControlCall();
  const [confirmStop, setConfirmStop] = useState(false);
  const s = printer.snapshot;
  if (printer.phase !== "online" || !s?.haveReport) return null;
  const state = s.state ?? "";
  const lightOn = s.light === "on";
  const busy = pending !== null;
  const act = (action: "pause" | "resume" | "light_on" | "light_off") =>
    void run(action, () => rpc.call("printer_control", { action }));

  return (
    <div className="flex flex-wrap items-center gap-2">
      {state === "RUNNING" || state === "PREPARE" ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => act("pause")}>
          {pending === "pause" ? <Icon name="Spinner" className="size-3.5 animate-spin" /> : <Icon name="Pause" className="size-3.5" />}
          {pending === "pause" ? "Pausing…" : "Pause"}
        </Button>
      ) : null}
      {state === "PAUSE" ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => act("resume")}>
          {pending === "resume" ? <Icon name="Spinner" className="size-3.5 animate-spin" /> : <Icon name="Play" className="size-3.5" />}
          {pending === "resume" ? "Resuming…" : "Resume"}
        </Button>
      ) : null}
      {ACTIVE.has(state) ? (
        <Button
          size="sm"
          variant="outline"
          className="border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive"
          disabled={busy}
          onClick={() => setConfirmStop(true)}
        >
          <Icon name="Square" className="size-3.5" />
          Stop
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        aria-pressed={lightOn}
        disabled={busy || s.light === null}
        onClick={() => act(lightOn ? "light_off" : "light_on")}
        className="ml-auto"
      >
        {pending === "light_on" || pending === "light_off" ? (
          <Icon name="Spinner" className="size-3.5 animate-spin" />
        ) : (
          <span className={cn("size-2.5 rounded-full border border-border", lightOn ? "bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.8)]" : "bg-muted")} />
        )}
        Chamber light {s.light === null ? "?" : lightOn ? "on" : "off"}
      </Button>

      <Dialog open={confirmStop} onOpenChange={(v) => pending === null && setConfirmStop(v)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Stop this print?</DialogTitle>
            <DialogDescription>
              The P1S stops <span className="font-mono">{s.file ?? "the current print"}</span> now
              {s.percent !== null ? ` at ${s.percent}%` : ""}. A stopped print can't be resumed. Its queue job is
              marked cancelled.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => setConfirmStop(false)}>
              Keep printing
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={async () => {
                const r = await run("stop", () => rpc.call("printer_control", { action: "stop", confirm: true }));
                if (r?.ok) setConfirmStop(false);
              }}
            >
              {pending === "stop" ? <Icon name="Spinner" className="size-4 animate-spin" /> : null}
              {pending === "stop" ? "Stopping…" : "Stop print"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
