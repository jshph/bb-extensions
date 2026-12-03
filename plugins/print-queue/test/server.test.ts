import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";

async function setup() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "print-queue",
    settings: { monitor: false },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_main" }) },
      threads: { get: async ({ threadId }: { threadId: string }) => ({ id: threadId, title: `Title of ${threadId}`, environmentId: "env_1" }) },
      environments: { get: async () => ({ id: "env_1", hostId: "host_thread" }) },
      files: { list: async () => ({ files: [{ path: "puck.stl" }] }) },
    } as never,
  });
  await plugin(bb);
  const cli = (...argv: string[]) => harness.behavior.runCli(argv, { threadId: "thr_caller", cwd: "/work/repo" } as never);
  return { bb, harness, cli };
}

describe("bb print-queue CLI", () => {
  it("adds, lists, reorders, marks and removes jobs", async () => {
    const { cli, harness } = await setup();
    const a = await cli("add", "Oasis", "puck", "v2", "--file", "oasis_puck_v2.3mf", "--stl", "/models/puck.stl",
      "--material", "PETG black", "--slot", "a4", "--est", "34m", "--status", "printing", "--json");
    expect(a.exitCode).toBe(0);
    const puck = JSON.parse(a.stdout!).job;
    expect(puck).toMatchObject({
      title: "Oasis puck v2", file: "oasis_puck_v2.3mf", stlPath: "/models/puck.stl", stlHostId: "host_thread",
      slot: "A4", estMinutes: 34, status: "printing", threadId: "thr_caller",
    });

    const b = await cli("enqueue", "Cylinder body", "--file", "oasis_cyl_body.3mf", "--stl", "models/body.stl",
      "--est", "2h40m", "--grams", "144", "--thread", "thr_other", "--json");
    const body = JSON.parse(b.stdout!).job;
    expect(body.stlPath).toBe("/work/repo/models/body.stl");
    expect(body.threadId).toBe("thr_other");
    expect(body.estMinutes).toBe(160);

    await cli("add", "Third", "--file", "third.3mf", "--position", "1");
    const list = JSON.parse((await cli("list", "--json")).stdout!);
    expect(list.active.map((j: { id: string }) => j.id)).toEqual([puck.id]);
    expect(list.queued.map((j: { title: string }) => j.title)).toEqual(["Third", "Cylinder body"]);

    await cli("move", body.id, "top");
    const after = JSON.parse((await cli("list", "--json")).stdout!);
    expect(after.queued[0].id).toBe(body.id);

    const dup = await cli("add", "Again", "--file", "OASIS_CYL_BODY.3mf", "--json");
    expect(dup.exitCode).not.toBe(0);
    expect(JSON.parse(dup.stdout!).error.code).toBe("duplicate");

    const marked = await cli("mark", puck.id.slice(0, 4), "done", "--json");
    expect(JSON.parse(marked.stdout!).status).toBe("done");
    expect(JSON.parse(marked.stdout!).finishedAt).not.toBeNull();

    const bad = await cli("mark", body.id, "exploded");
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toMatch(/unknown status/);

    const cleared = await cli("clear", "--json");
    expect(JSON.parse(cleared.stdout!).removed).toBe(1);

    const removed = await cli("rm", body.id);
    expect(removed.exitCode).toBe(0);
    expect(JSON.parse((await cli("list", "--json")).stdout!).queued).toHaveLength(1);
    expect(harness.inspection.realtimeSignals?.length ?? 1).toBeGreaterThan(0);
  });

  it("validates fields and updates", async () => {
    const { cli } = await setup();
    expect((await cli("add", "X", "--slot", "Z9")).exitCode).not.toBe(0);
    expect((await cli("add", "X", "--est", "soon")).exitCode).not.toBe(0);
    expect((await cli("add", "X", "--stl", "model.obj")).exitCode).not.toBe(0);
    const id = JSON.parse((await cli("add", "X", "--file", "x.3mf", "--json")).stdout!).job.id;
    const up = JSON.parse((await cli("update", id, "--notes", "brim", "--grams", "12g", "--title", "Y", "--json")).stdout!).job;
    expect(up).toMatchObject({ title: "Y", notes: "brim", estGrams: 12 });
    const cleared = JSON.parse((await cli("update", id, "--notes", "", "--json")).stdout!).job;
    expect(cleared.notes).toBeNull();
    const shown = await cli("show", id);
    expect(shown.stdout).toContain("x.3mf");
    expect((await cli("active", id)).stdout).toContain("printing");
  });

  it("status works with the monitor off", async () => {
    const { cli } = await setup();
    const out = await cli("status");
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain("Queue: empty");
    const js = JSON.parse((await cli("status", "--json")).stdout!);
    expect(js.printer.phase).toBeDefined();
  });
});

describe("RPC", () => {
  it("serves state with thread titles and mutates through the same store", async () => {
    const { cli, harness } = await setup();
    const id = JSON.parse((await cli("add", "Puck", "--file", "p.3mf", "--json")).stdout!).job.id;
    await cli("add", "Body", "--file", "b.3mf");
    const state = (await harness.behavior.callRpc("state", null)) as { jobs: Array<{ id: string; threadTitle: string | null }>; defaultHostId: string };
    expect(state.defaultHostId).toBe("host_main");
    expect(state.jobs[0]!.threadTitle).toBe("Title of thr_caller");
    await harness.behavior.callRpc("job_move", { id, to: "down" });
    await harness.behavior.callRpc("job_mark", { id, status: "cancelled" });
    const cleared = (await harness.behavior.callRpc("history_clear", null)) as { removed: number };
    expect(cleared.removed).toBe(1);
  });

  it("the monitor service stops cleanly when disabled", async () => {
    const { harness } = await setup();
    const svc = harness.behavior.runService("p1s-monitor");
    await new Promise((r) => setTimeout(r, 20));
    const printer = (await harness.behavior.callRpc("printer", null)) as { phase: string };
    expect(printer.phase).toBe("disabled");
    svc.controller.abort();
    await svc.done;
    await harness.lifecycle.dispose();
  });
});
