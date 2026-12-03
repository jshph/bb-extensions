import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin, type PrinterView } from "../server";
import { controlArgs, materialType, slotToGlobalTray, type ControlResult } from "../src/control";
import type { Snapshot } from "../src/printer";

const NOW = 1_800_000_000_000;

function snapshot(over: Partial<Snapshot> = {}): Snapshot {
  return {
    ok: true, connected: true, haveReport: true, at: NOW / 1000, state: "IDLE", file: null, subtask: null,
    percent: 0, remainingMin: 0, layer: 0, totalLayers: 0, stage: null, stageCur: null,
    nozzle: { temp: 25, target: 0, diameter: "0.4", type: "stainless_steel" }, bed: { temp: 25, target: 0 },
    chamberTemp: 5, speedLevel: 2, wifi: "-40dBm", light: "on", printError: 0, hms: [],
    ams: {
      units: [{ id: "0", humidity: "2", temp: 30, trays: ["PLA", "PLA-S", "PLA", "PETG"].map((type, i) => ({
        id: String(i), type, brand: null, color: "#FFFFFF", remain: null, nozzleMin: 190, nozzleMax: 240,
      })) }],
      trayNow: "255", external: null,
    },
    ...over,
  };
}

const okResult = (action: string): ControlResult => ({ ok: true, action, message: `${action} ok`, checks: [], state: "PREPARE" });

async function setup(snap: Snapshot | null, opts: { controls?: boolean; result?: ControlResult; receivedAt?: number } = {}) {
  const runControl = vi.fn(async (args: string[]) => opts.result ?? okResult(args[0]!));
  const view: PrinterView = { phase: snap ? "online" : "offline", error: null, receivedAt: opts.receivedAt ?? NOW - 5000, snapshot: snap };
  const { bb, harness } = createFakePluginHost({
    pluginId: "print-queue",
    settings: { monitor: false, ...(opts.controls === false ? { controls: false } : {}) },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_main" }) },
      threads: { get: async ({ threadId }: { threadId: string }) => ({ id: threadId, title: null, environmentId: null }) },
      files: { list: async () => ({ files: [] }) },
    } as never,
  });
  await createPlugin({ runControl, initialView: view, now: () => NOW })(bb);
  const cli = (...argv: string[]) => harness.behavior.runCli(argv, { threadId: "thr_x" } as never);
  const add = async (...argv: string[]) => JSON.parse((await cli("add", "Body", "--json", ...argv)).stdout!).job as { id: string };
  return { cli, harness, runControl, add, view };
}

describe("control helpers", () => {
  it("maps slots and materials", () => {
    expect(slotToGlobalTray("A3")).toBe(2);
    expect(slotToGlobalTray("B1")).toBe(4);
    expect(slotToGlobalTray("ext")).toBe(254);
    expect(materialType("PLA white")).toBe("PLA");
    expect(materialType("petg-hf black")).toBe("PETG-HF");
    expect(materialType("white")).toBe("WHITE"); // single word: caller's problem, still an exact-type check
    expect(materialType(null)).toBeNull();
    expect(controlArgs("start", { file: "b.3mf", amsMap: [2], expect: ["PLA"], bedLevel: false })).toEqual([
      "start", "--file", "b.3mf", "--ams-map", "2", "--expect-type", "PLA",
    ]);
    expect(controlArgs("light_off")).toEqual(["light", "off"]);
  });
});

describe("start", () => {
  it("requires --plate-clear on the CLI and sends nothing without it", async () => {
    const { cli, add, runControl } = await setup(snapshot());
    const job = await add("--file", "b.3mf", "--slot", "A3", "--material", "PLA white");
    const r = await cli("start", job.id, "--json");
    expect(r.exitCode).not.toBe(0);
    expect(JSON.parse(r.stdout!).error.code).toBe("confirmation_required");
    expect(runControl).not.toHaveBeenCalled();
  });

  it("starts with bed levelling off, then marks the job printing", async () => {
    const { cli, add, runControl } = await setup(snapshot({ state: "FINISH" }));
    const job = await add("--file", "b.3mf", "--slot", "A3", "--material", "PLA white");
    const r = await cli("start", job.id, "--plate-clear");
    expect(r.exitCode).toBe(0);
    expect(runControl).toHaveBeenCalledTimes(1);
    expect(runControl.mock.calls[0]![0]).toEqual(["start", "--file", "b.3mf", "--ams-map", "2", "--expect-type", "PLA"]);
    const shown = JSON.parse((await cli("show", job.id, "--json")).stdout!);
    expect(shown.status).toBe("printing");
    expect(shown.seenOnPrinter).toBe(false);
  });

  it("passes --bed-level, --dry-run (no status change) and --ams-map through", async () => {
    const { cli, add, runControl } = await setup(snapshot());
    const job = await add("--file", "b.3mf", "--slot", "A3");
    await cli("start", job.id, "--dry-run", "--ams-map", "2,0", "--bed-level");
    expect(runControl.mock.calls[0]![0]).toEqual(["start", "--file", "b.3mf", "--ams-map", "2,0", "--bed-level", "--dry-run"]);
    expect(JSON.parse((await cli("show", job.id, "--json")).stdout!).status).toBe("queued");
  });

  it.each([
    ["printer busy", snapshot({ state: "RUNNING", file: "other.3mf" }), "printer idle"],
    ["print error", snapshot({ printError: 50348044 }), "no print error"],
    ["HMS alert", snapshot({ hms: [{ attr: 1, code: 2 }] }), "no HMS alerts"],
    ["wrong material in slot", snapshot(), "AMS A4 is PLA"],
    ["printer offline", null, "printer online"],
  ])("refuses when %s, without running the control script", async (_label, snap, needle) => {
    const { cli, add, runControl } = await setup(snap);
    const slot = needle === "AMS A4 is PLA" ? "A4" : "A3";
    const job = await add("--file", "b.3mf", "--slot", slot, "--material", "PLA white");
    const r = await cli("start", job.id, "--plate-clear");
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain(needle);
    expect(runControl).not.toHaveBeenCalled();
  });

  it("refuses a stale snapshot, a job without slot/file, and when controls are off", async () => {
    const stale = await setup(snapshot(), { receivedAt: NOW - 10 * 60_000 });
    const j1 = await stale.add("--file", "b.3mf", "--slot", "A3");
    expect((await stale.cli("start", j1.id, "--plate-clear")).stderr).toContain("printer online");
    const noSlot = await setup(snapshot());
    const j2 = await noSlot.add("--file", "b.3mf");
    expect((await noSlot.cli("start", j2.id, "--plate-clear")).stderr).toContain("AMS slot set");
    const off = await setup(snapshot(), { controls: false });
    const j3 = await off.add("--file", "b.3mf", "--slot", "A3");
    expect((await off.cli("start", j3.id, "--plate-clear")).stderr).toContain("controls are off");
    for (const s of [stale, noSlot, off]) expect(s.runControl).not.toHaveBeenCalled();
  });

  it("leaves the job queued when the printer-side preflight refuses", async () => {
    const refusedByPrinter: ControlResult = {
      ok: false, action: "start", message: "preflight failed: file on SD card (b.3mf not found)",
      checks: [{ name: "file on SD card", ok: false, detail: "b.3mf not found" }], state: "IDLE",
    };
    const { cli, add } = await setup(snapshot(), { result: refusedByPrinter });
    const job = await add("--file", "b.3mf", "--slot", "A3");
    const r = await cli("start", job.id, "--plate-clear");
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("file on SD card");
    expect(JSON.parse((await cli("show", job.id, "--json")).stdout!).status).toBe("queued");
  });

  it("RPC job_start requires plateClear: true and job_start_check lists the checks", async () => {
    const { harness, add, runControl } = await setup(snapshot());
    const job = await add("--file", "b.3mf", "--slot", "A3", "--material", "PLA");
    const check = (await harness.behavior.callRpc("job_start_check", { id: job.id })) as { ok: boolean; checks: unknown[] };
    expect(check.ok).toBe(true);
    expect(check.checks.length).toBeGreaterThan(4);
    await expect(harness.behavior.callRpc("job_start", { id: job.id, plateClear: false })).rejects.toBeTruthy();
    expect(runControl).not.toHaveBeenCalled();
    const r = (await harness.behavior.callRpc("job_start", { id: job.id, plateClear: true })) as ControlResult;
    expect(r.ok).toBe(true);
    expect(runControl.mock.calls[0]![0]).not.toContain("--bed-level");
  });
});

describe("active print controls", () => {
  it("pause / resume follow the printer state", async () => {
    const running = await setup(snapshot({ state: "RUNNING", file: "b.3mf" }));
    expect((await running.cli("pause")).exitCode).toBe(0);
    expect(running.runControl.mock.calls[0]![0]).toEqual(["pause"]);
    expect((await running.cli("resume")).exitCode).not.toBe(0);
    const paused = await setup(snapshot({ state: "PAUSE", file: "b.3mf" }));
    expect((await paused.cli("resume")).exitCode).toBe(0);
    expect((await paused.cli("pause")).exitCode).not.toBe(0);
    expect(paused.runControl).toHaveBeenCalledTimes(1);
  });

  it("stop needs confirmation and marks the matching job cancelled", async () => {
    const { cli, add, harness, runControl } = await setup(snapshot({ state: "RUNNING", file: "b.3mf" }));
    const job = await add("--file", "b.3mf", "--status", "printing");
    expect((await cli("stop")).exitCode).not.toBe(0);
    expect(((await harness.behavior.callRpc("printer_control", { action: "stop" })) as ControlResult).ok).toBe(false);
    expect(runControl).not.toHaveBeenCalled();
    const r = (await harness.behavior.callRpc("printer_control", { action: "stop", confirm: true })) as ControlResult;
    expect(r.ok).toBe(true);
    expect(runControl.mock.calls[0]![0]).toEqual(["stop"]);
    expect(JSON.parse((await cli("show", job.id, "--json")).stdout!).status).toBe("cancelled");
  });

  it("stop is refused when nothing is printing", async () => {
    const { cli, runControl } = await setup(snapshot({ state: "IDLE" }));
    expect((await cli("stop", "--confirm")).stderr).toContain("printer state allows stop");
    expect(runControl).not.toHaveBeenCalled();
  });

  it("light toggles and updates the live view", async () => {
    const { cli, harness, runControl } = await setup(snapshot({ state: "RUNNING", light: "on" }));
    expect((await cli("light", "toggle")).exitCode).toBe(0);
    expect(runControl.mock.calls[0]![0]).toEqual(["light", "off"]);
    const printer = (await harness.behavior.callRpc("printer", null)) as PrinterView;
    expect(printer.snapshot?.light).toBe("off");
    expect((await cli("light", "blink")).exitCode).not.toBe(0);
  });

  it("runs one printer command at a time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const runControl = vi.fn(async (args: string[]) => {
      await gate;
      return okResult(args[0]!);
    });
    const { bb, harness } = createFakePluginHost({ pluginId: "print-queue", settings: { monitor: false } });
    await createPlugin({
      runControl,
      initialView: { phase: "online", error: null, receivedAt: NOW, snapshot: snapshot({ state: "RUNNING" }) },
      now: () => NOW,
    })(bb);
    const first = harness.behavior.callRpc("printer_control", { action: "light_off" });
    const second = (await harness.behavior.callRpc("printer_control", { action: "pause" })) as ControlResult;
    expect(second.ok).toBe(false);
    expect(second.message).toContain("another printer command");
    release();
    expect(((await first) as ControlResult).ok).toBe(true);
    expect(runControl).toHaveBeenCalledTimes(1);
  });
});

describe("makeControlRunner", () => {
  it("runs the script and parses its JSON line; reports timeouts and missing interpreters", async () => {
    const { makeControlRunner } = await import("../src/control");
    const path = await import("node:path");
    const script = path.join(path.dirname(new URL(import.meta.url).pathname), "fake-control.mjs");
    const run = makeControlRunner({ python: () => process.execPath, script, printerDir: () => "/printer", timeoutMs: 1500 });
    const ok = await run(["light", "off"]);
    expect(ok).toMatchObject({ ok: true, action: "light", message: "light off @ /printer" });
    expect((await run(["fail"])).ok).toBe(false);
    const hung = await run(["hang"]);
    expect(hung.ok).toBe(false);
    expect(hung.message).toContain("timed out");
    const missing = makeControlRunner({ python: () => "/nonexistent/python", script, printerDir: () => "/p" });
    expect((await missing(["pause"])).message).toContain("could not run printer control");
  });
});
