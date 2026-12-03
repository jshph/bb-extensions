import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseLine, readOnce, runMonitor, type MonitorPhase, type Snapshot } from "../src/printer";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-status.mjs");
const base = { python: process.execPath, script: fake, printerDir: "/nonexistent" };

describe("parseLine", () => {
  it("ignores noise and reports script errors", () => {
    expect(parseLine("hello")).toBeNull();
    expect(parseLine("")).toBeNull();
    expect(parseLine('{"ok":false,"error":"offline"}')).toEqual({ error: "offline" });
    expect(parseLine('{"ok":true}')).toMatchObject({ error: expect.stringContaining("unexpected") });
  });
});

describe("runMonitor", () => {
  it("streams snapshots and stops the child when aborted", async () => {
    const got: Snapshot[] = [];
    const phases: MonitorPhase[] = [];
    const ac = new AbortController();
    const done = runMonitor(
      {
        ...base,
        intervalSec: 5,
        onSnapshot: (s) => {
          got.push(s);
          if (got.length === 3) ac.abort();
        },
        onPhase: (p) => phases.push(p),
      },
      ac.signal,
    );
    await done; // resolves only once the child has exited
    expect(got.length).toBeGreaterThanOrEqual(3);
    expect(got[0]!.ams.units[0]!.trays[0]!.type).toBe("PETG");
    expect(phases).toContain("online");
  });

  it("reports script errors and retries with backoff", async () => {
    process.env.FAKE_MODE = "error";
    try {
      const errors: Array<string | null> = [];
      const ac = new AbortController();
      const done = runMonitor(
        {
          ...base,
          intervalSec: 5,
          backoffMs: 10,
          onSnapshot: () => {},
          onPhase: (p, e) => {
            if (p === "error") {
              errors.push(e);
              if (errors.length === 2) ac.abort();
            }
          },
        },
        ac.signal,
      );
      await done;
      expect(errors[0]).toContain("connect failed: boom");
      expect(errors).toHaveLength(2);
    } finally {
      delete process.env.FAKE_MODE;
    }
  });
});

describe("readOnce", () => {
  it("returns the last snapshot line, skipping library noise", async () => {
    const s = await readOnce(base, 10_000);
    expect(s.percent).toBe(42);
  });
  it("rejects with the script's error", async () => {
    process.env.FAKE_MODE = "error";
    try {
      await expect(readOnce(base, 10_000)).rejects.toThrow("connect failed: boom");
    } finally {
      delete process.env.FAKE_MODE;
    }
  });
});
