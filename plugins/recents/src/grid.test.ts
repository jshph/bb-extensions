import { makeSidebarThread as makeThread } from "./fixtures.test-support";
import { describe, expect, it } from "vitest";
import { getRecentGrid, MIN_RECENT_CARDS, RECENT_WINDOW_MS } from "./grid";

const NONE: ReadonlySet<string> = new Set();
const NOW = 10 * RECENT_WINDOW_MS;

describe("getRecentGrid", () => {
  it("lifts a family into Needs you when only a sub-thread is waiting, and points at that child", () => {
    const grid = getRecentGrid({
      expandedThreadIds: NONE,
      showOlder: false,
      now: NOW,
      threads: [
        makeThread({ id: "quiet", latestAttentionAt: NOW - 1 }),
        makeThread({ id: "parent", latestAttentionAt: NOW - 50 }),
        makeThread({
          id: "child",
          parentThreadId: "parent",
          latestAttentionAt: NOW - 40,
          indicator: "waiting-for-input",
        }),
      ],
    });

    expect(grid.needsYou.map((card) => card.thread.id)).toEqual(["parent"]);
    expect(grid.needsYou[0]!.attentionThreads.map((thread) => thread.id)).toEqual(["child"]);
    expect(grid.needsYou[0]!.descendants.map((thread) => thread.id)).toEqual(["child"]);
    expect(grid.recent.map((card) => card.thread.id)).toEqual(["quiet"]);
  });

  it("orders families by their most recent member and keeps children folded until expanded", () => {
    const threads = [
      makeThread({ id: "a", latestAttentionAt: NOW - 30 }),
      makeThread({ id: "b", latestAttentionAt: NOW - 20 }),
      makeThread({ id: "a-child", parentThreadId: "a", latestAttentionAt: NOW - 10 }),
      makeThread({ id: "a-grandchild", parentThreadId: "a-child", latestAttentionAt: NOW - 15 }),
    ];
    const folded = getRecentGrid({ threads, expandedThreadIds: NONE, showOlder: false, now: NOW });
    expect(folded.recent.map((card) => card.thread.id)).toEqual(["a", "b"]);

    const expanded = getRecentGrid({
      threads,
      expandedThreadIds: new Set(["a"]),
      showOlder: false,
      now: NOW,
    });
    expect(expanded.recent.map((card) => [card.thread.id, card.depth])).toEqual([
      ["a", 0],
      ["a-child", 1],
      ["a-grandchild", 2],
      ["b", 0],
    ]);
  });

  it("folds quiet families older than a day behind a count, keeping a minimum on screen", () => {
    const threads = Array.from({ length: MIN_RECENT_CARDS + 4 }, (_unused, index) =>
      makeThread({
        id: `old_${index}`,
        latestAttentionAt: NOW - 2 * RECENT_WINDOW_MS - index,
      }),
    );
    threads.push(makeThread({ id: "fresh", latestAttentionAt: NOW - 5 }));

    const grid = getRecentGrid({ threads, expandedThreadIds: NONE, showOlder: false, now: NOW });
    expect(grid.recent).toHaveLength(MIN_RECENT_CARDS);
    expect(grid.recent[0]!.thread.id).toBe("fresh");
    expect(grid.olderCount).toBe(threads.length - MIN_RECENT_CARDS);

    const all = getRecentGrid({ threads, expandedThreadIds: NONE, showOlder: true, now: NOW });
    expect(all.recent).toHaveLength(threads.length);
    expect(all.olderCount).toBe(0);
  });

  it("keeps threads caught in a parent cycle instead of dropping them", () => {
    const grid = getRecentGrid({
      expandedThreadIds: NONE,
      showOlder: false,
      now: NOW,
      threads: [
        makeThread({ id: "x", parentThreadId: "y", latestAttentionAt: NOW - 1 }),
        makeThread({ id: "y", parentThreadId: "x", latestAttentionAt: NOW - 2 }),
      ],
    });
    const ids = grid.recent.flatMap((card) => [card.thread.id, ...card.descendants.map((thread) => thread.id)]);
    expect(ids.sort()).toEqual(["x", "y"]);
  });
});
