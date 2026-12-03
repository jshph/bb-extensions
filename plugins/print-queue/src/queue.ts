// Queue model and pure queue logic. No I/O here, so tests can drive it directly.
import { z } from "zod";
import { normalizeFile } from "./format";

export * from "./format";

export const JOB_STATUSES = ["queued", "printing", "done", "failed", "cancelled"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export const FINISHED_STATUSES: readonly JobStatus[] = ["done", "failed", "cancelled"];

export const jobSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** File name on the printer's SD card, e.g. `oasis_puck_v2.3mf`. */
  file: z.string().nullable(),
  /** Absolute STL path on `stlHostId`, opened in BB's STL viewer. */
  stlPath: z.string().nullable(),
  stlHostId: z.string().nullable(),
  material: z.string().nullable(),
  /** AMS slot label: A1..A4 (B1.. for a second AMS) or `ext` for the external spool. */
  slot: z.string().nullable(),
  estMinutes: z.number().nullable(),
  estGrams: z.number().nullable(),
  threadId: z.string().nullable(),
  notes: z.string().nullable(),
  status: z.enum(JOB_STATUSES),
  createdAt: z.string(),
  updatedAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  /** The monitor saw the printer running this job's file, so it may auto-complete it. */
  seenOnPrinter: z.boolean(),
  /** Who made the last status change: a person/agent, or the monitor's auto-sync. */
  statusBy: z.enum(["manual", "auto"]),
});
export type Job = z.infer<typeof jobSchema>;

/** History beyond this many finished jobs is dropped, oldest first. */
export const HISTORY_LIMIT = 100;

/** Find by exact id, then by unique id prefix. */
export function findJob(jobs: readonly Job[], idOrPrefix: string): Job | { error: string } {
  const key = idOrPrefix.trim().toLowerCase();
  const exact = jobs.find((j) => j.id === key);
  if (exact) return exact;
  const matches = jobs.filter((j) => j.id.startsWith(key));
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) return { error: `no job with id ${idOrPrefix}` };
  return { error: `id prefix ${idOrPrefix} matches ${matches.length} jobs: ${matches.map((j) => j.id).join(", ")}` };
}

/** Jobs in display order: printing, then queued (queue order), then finished (newest first). */
export function orderedJobs(jobs: readonly Job[]): { active: Job[]; queued: Job[]; history: Job[] } {
  const active = jobs.filter((j) => j.status === "printing");
  const queued = jobs.filter((j) => j.status === "queued");
  const history = jobs
    .filter((j) => FINISHED_STATUSES.includes(j.status))
    .sort((a, b) => (b.finishedAt ?? b.updatedAt).localeCompare(a.finishedAt ?? a.updatedAt));
  return { active, queued, history };
}

/** Apply a status change, stamping start/finish times. Returns a new job. */
export function withStatus(job: Job, status: JobStatus, now: string, by: "manual" | "auto"): Job {
  const next: Job = { ...job, status, updatedAt: now, statusBy: by };
  if (status === "printing") {
    next.startedAt = job.status === "printing" ? job.startedAt : now;
    next.finishedAt = null;
  } else if (status === "queued") {
    next.startedAt = null;
    next.finishedAt = null;
    next.seenOnPrinter = false;
  } else {
    next.finishedAt = now;
  }
  return next;
}

/**
 * Move a queued job within the queued sub-order. `to` is up/down/top/bottom or a
 * 1-based queue position. Non-queued jobs keep their array slots.
 */
export function moveQueued(jobs: readonly Job[], id: string, to: "up" | "down" | "top" | "bottom" | number): Job[] {
  const queuedIdx = jobs.map((j, i) => (j.status === "queued" ? i : -1)).filter((i) => i >= 0);
  const order = queuedIdx.map((i) => jobs[i]!);
  const from = order.findIndex((j) => j.id === id);
  if (from < 0) throw new Error(`job ${id} is not queued`);
  let target =
    to === "up" ? from - 1 : to === "down" ? from + 1 : to === "top" ? 0 : to === "bottom" ? order.length - 1 : to - 1;
  target = Math.max(0, Math.min(order.length - 1, target));
  const [moved] = order.splice(from, 1);
  order.splice(target, 0, moved!);
  const out = [...jobs];
  queuedIdx.forEach((slotIndex, k) => {
    out[slotIndex] = order[k]!;
  });
  return out;
}

/** Drop the oldest finished jobs beyond HISTORY_LIMIT. */
export function trimHistory(jobs: readonly Job[]): Job[] {
  const { history } = orderedJobs(jobs);
  if (history.length <= HISTORY_LIMIT) return [...jobs];
  const drop = new Set(history.slice(HISTORY_LIMIT).map((j) => j.id));
  return jobs.filter((j) => !drop.has(j.id));
}

/** The subset of a printer snapshot reconcile needs. */
export interface ReconcileSnapshot {
  connected: boolean;
  haveReport: boolean;
  state: string | null;
  file: string | null;
  subtask: string | null;
}

const RUNNING_STATES = new Set(["RUNNING", "PAUSE", "PREPARE", "SLICING"]);

/**
 * Keep the queue in step with what the printer reports. Read-only with respect
 * to the printer: this only updates queue records.
 *  - printer running file X and a queued job has file X → mark it printing
 *  - printer running the file of a printing job → remember we saw it
 *  - printer FINISH/FAILED for a printing job we saw running → done / failed
 */
export function reconcile(jobs: readonly Job[], snap: ReconcileSnapshot, now: string): { jobs: Job[]; changes: string[] } {
  const changes: string[] = [];
  if (!snap.connected || !snap.haveReport || snap.state === null) return { jobs: [...jobs], changes };
  const key = normalizeFile(snap.file) ?? normalizeFile(snap.subtask);
  const out = [...jobs];
  if (key === null) {
    // After a print ends the P1S may clear gcode_file while still reporting
    // FINISH/FAILED. If exactly one printing job was seen running, it is the one.
    if (snap.state === "FINISH" || snap.state === "FAILED") {
      const seen = out.map((j, i) => [j, i] as const).filter(([j]) => j.status === "printing" && j.seenOnPrinter);
      if (seen.length === 1) {
        const [job, idx] = seen[0]!;
        const status = snap.state === "FINISH" ? "done" : "failed";
        out[idx] = withStatus(job, status, now, "auto");
        changes.push(`${job.id} printing → ${status} (printer reported ${snap.state}, file cleared)`);
      }
    }
    return { jobs: out, changes };
  }
  const matches = (j: Job) => normalizeFile(j.file) === key;

  if (RUNNING_STATES.has(snap.state)) {
    let idx = out.findIndex((j) => j.status === "printing" && matches(j));
    if (idx < 0) {
      idx = out.findIndex((j) => j.status === "queued" && matches(j));
      if (idx >= 0) {
        out[idx] = { ...withStatus(out[idx]!, "printing", now, "auto"), seenOnPrinter: true };
        changes.push(`${out[idx]!.id} queued → printing (printer started ${snap.file ?? key})`);
        return { jobs: out, changes };
      }
    }
    if (idx >= 0 && !out[idx]!.seenOnPrinter) {
      out[idx] = { ...out[idx]!, seenOnPrinter: true };
      changes.push(`${out[idx]!.id} seen running on printer`);
    }
  } else if (snap.state === "FINISH" || snap.state === "FAILED") {
    const idx = out.findIndex((j) => j.status === "printing" && j.seenOnPrinter && matches(j));
    if (idx >= 0) {
      const status = snap.state === "FINISH" ? "done" : "failed";
      out[idx] = withStatus(out[idx]!, status, now, "auto");
      changes.push(`${out[idx]!.id} printing → ${status} (printer reported ${snap.state})`);
    }
  }
  return { jobs: out, changes };
}
