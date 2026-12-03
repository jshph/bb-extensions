import { describe, expect, it } from "vitest";
import {
  formatMinutes,
  moveQueued,
  normalizeFile,
  parseGrams,
  parseMinutes,
  parseSlot,
  reconcile,
  slotToTray,
  trayNowToSlot,
  trimHistory,
  withStatus,
  HISTORY_LIMIT,
  type Job,
} from "../src/queue";

const T0 = "2026-12-01T10:00:00.000Z";
function job(id: string, over: Partial<Job> = {}): Job {
  return {
    id, title: id, file: `${id}.3mf`, stlPath: null, stlHostId: null, material: null, slot: null,
    estMinutes: null, estGrams: null, threadId: null, notes: null, status: "queued",
    createdAt: T0, updatedAt: T0, startedAt: null, finishedAt: null, seenOnPrinter: false, statusBy: "manual",
    ...over,
  };
}
const snap = (state: string, file: string | null) => ({ connected: true, haveReport: true, state, file, subtask: null });

describe("parsers", () => {
  it("parses durations", () => {
    expect(parseMinutes("34m")).toBe(34);
    expect(parseMinutes("2h40m")).toBe(160);
    expect(parseMinutes("2h 40m")).toBe(160);
    expect(parseMinutes("1:30")).toBe(90);
    expect(parseMinutes("160")).toBe(160);
    expect(parseMinutes("1.5h")).toBe(90);
    expect(parseMinutes("34 min")).toBe(34);
    expect(parseMinutes("soon")).toBeNull();
    expect(parseMinutes("2h banana")).toBeNull();
  });
  it("parses grams and slots", () => {
    expect(parseGrams("144")).toBe(144);
    expect(parseGrams("144.5 g")).toBe(144.5);
    expect(parseGrams("lots")).toBeNull();
    expect(parseSlot("a4")).toBe("A4");
    expect(parseSlot("ext")).toBe("ext");
    expect(parseSlot("A5")).toBeNull();
    expect(parseSlot("3")).toBeNull();
  });
  it("maps slots to printer tray ids and back", () => {
    expect(slotToTray("A4")).toEqual({ unit: "0", tray: "3" });
    expect(slotToTray("B1")).toEqual({ unit: "1", tray: "0" });
    expect(trayNowToSlot("3")).toBe("A4");
    expect(trayNowToSlot("254")).toBe("ext");
    expect(trayNowToSlot("255")).toBeNull();
  });
  it("normalizes file names", () => {
    expect(normalizeFile("Oasis_Puck_v2.gcode.3mf")).toBe("oasis_puck_v2");
    expect(normalizeFile("/data/oasis_puck_v2.3mf")).toBe("oasis_puck_v2");
    expect(normalizeFile("")).toBeNull();
    expect(formatMinutes(160)).toBe("2h 40m");
    expect(formatMinutes(34)).toBe("34m");
  });
});

describe("queue ordering", () => {
  it("moves within queued jobs only, leaving others in place", () => {
    const jobs = [job("a"), job("p", { status: "printing" }), job("b"), job("c")];
    const ids = (js: Job[]) => js.filter((j) => j.status === "queued").map((j) => j.id);
    expect(ids(moveQueued(jobs, "c", "top"))).toEqual(["c", "a", "b"]);
    expect(ids(moveQueued(jobs, "a", "down"))).toEqual(["b", "a", "c"]);
    expect(ids(moveQueued(jobs, "a", 3))).toEqual(["b", "c", "a"]);
    expect(ids(moveQueued(jobs, "a", "up"))).toEqual(["a", "b", "c"]);
    expect(moveQueued(jobs, "c", "top")[1]!.id).toBe("p");
    expect(() => moveQueued(jobs, "p", "up")).toThrow(/not queued/);
  });
  it("stamps times on status changes", () => {
    const started = withStatus(job("a"), "printing", T0, "manual");
    expect(started.startedAt).toBe(T0);
    const done = withStatus(started, "done", "2026-12-01T11:00:00.000Z", "auto");
    expect(done.finishedAt).toBe("2026-12-01T11:00:00.000Z");
    expect(done.statusBy).toBe("auto");
    const again = withStatus(done, "queued", T0, "manual");
    expect(again.startedAt).toBeNull();
    expect(again.finishedAt).toBeNull();
  });
  it("trims old history", () => {
    const many = Array.from({ length: HISTORY_LIMIT + 5 }, (_, i) =>
      job(`h${i}`, { status: "done", finishedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }),
    );
    const trimmed = trimHistory([job("q"), ...many]);
    expect(trimmed).toHaveLength(HISTORY_LIMIT + 1);
    expect(trimmed.some((j) => j.id === "h0")).toBe(false);
    expect(trimmed.some((j) => j.id === "q")).toBe(true);
  });
});

describe("reconcile (auto-sync)", () => {
  it("promotes a queued job when the printer starts its file", () => {
    const { jobs, changes } = reconcile([job("a"), job("b")], snap("RUNNING", "b.3mf"), T0);
    expect(jobs[1]!.status).toBe("printing");
    expect(jobs[1]!.seenOnPrinter).toBe(true);
    expect(changes).toHaveLength(1);
  });
  it("marks a manually-started job as seen, then done on FINISH", () => {
    let jobs = [job("a", { status: "printing", startedAt: T0 })];
    jobs = reconcile(jobs, snap("RUNNING", "a.3mf"), T0).jobs;
    expect(jobs[0]!.seenOnPrinter).toBe(true);
    const r = reconcile(jobs, snap("FINISH", "a.3mf"), "2026-12-01T10:34:00.000Z");
    expect(r.jobs[0]!.status).toBe("done");
    expect(r.jobs[0]!.statusBy).toBe("auto");
  });
  it("marks failed on FAILED", () => {
    const jobs = [job("a", { status: "printing", seenOnPrinter: true })];
    expect(reconcile(jobs, snap("FAILED", "a.3mf"), T0).jobs[0]!.status).toBe("failed");
  });
  it("does not complete a printing job the monitor never saw running", () => {
    const jobs = [job("a", { status: "printing" })];
    const r = reconcile(jobs, snap("FINISH", "a.3mf"), T0);
    expect(r.jobs[0]!.status).toBe("printing");
    expect(r.changes).toEqual([]);
  });
  it("completes the one seen printing job when FINISH arrives with the file cleared", () => {
    const jobs = [job("a", { status: "printing", seenOnPrinter: true }), job("b", { status: "printing" })];
    const r = reconcile(jobs, snap("FINISH", null), T0);
    expect(r.jobs[0]!.status).toBe("done");
    expect(r.jobs[1]!.status).toBe("printing");
    const two = [job("a", { status: "printing", seenOnPrinter: true }), job("b", { status: "printing", seenOnPrinter: true })];
    expect(reconcile(two, snap("FINISH", null), T0).changes).toEqual([]);
    expect(reconcile(jobs, snap("RUNNING", null), T0).changes).toEqual([]);
  });
  it("ignores offline snapshots and unknown files", () => {
    const jobs = [job("a")];
    expect(reconcile(jobs, { ...snap("RUNNING", "a.3mf"), connected: false }, T0).changes).toEqual([]);
    expect(reconcile(jobs, snap("RUNNING", "other.3mf"), T0).changes).toEqual([]);
    expect(reconcile(jobs, snap("IDLE", "a.3mf"), T0).changes).toEqual([]);
  });
});
