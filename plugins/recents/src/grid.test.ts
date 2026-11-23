import { makeSidebarThread as makeThread } from "./fixtures.test-support";
import { describe, expect, it } from "vitest";
import { MAX_VISITS, recordVisit } from "./collapse";
import { getRecentGrid, MIN_RECENT_CARDS, RECENT_WINDOW_MS } from "./grid";

const NONE: ReadonlySet<string> = new Set();
const NO_VISITS: ReadonlyMap<string, number> = new Map();
const NOW = 10 * RECENT_WINDOW_MS;

function grid(
  threads: Parameters<typeof getRecentGrid>[0]["threads"],
  options: Partial<Omit<Parameters<typeof getRecentGrid>[0], "threads">> = {},
) {
  return getRecentGrid({
    threads,
    expandedThreadIds: NONE,
    showOlder: false,
    now: NOW,
    visitedAtById: NO_VISITS,
    ...options,
  });
}

describe("getRecentGrid", () => {
  it("lifts a family into Needs you when only a sub-thread is waiting, and points at that child", () => {
    const result = grid([
      makeThread({ id: "quiet", createdAt: NOW - 1 }),
      makeThread({ id: "parent", createdAt: NOW - 50 }),
      makeThread({
        id: "child",
        parentThreadId: "parent",
        createdAt: NOW - 40,
        indicator: "waiting-for-input",
      }),
    ]);

    expect(result.needsYou.map((card) => card.thread.id)).toEqual(["parent"]);
    expect(result.needsYou[0]!.attentionThreads.map((thread) => thread.id)).toEqual(["child"]);
    expect(result.recent.map((card) => card.thread.id)).toEqual(["quiet"]);
  });

  it("keeps quiet cards in place when agents work, and moves a family forward only when you open it", () => {
    const threads = [
      makeThread({ id: "a", createdAt: NOW - 300, latestAttentionAt: NOW - 300 }),
      makeThread({ id: "b", createdAt: NOW - 200, latestAttentionAt: NOW - 200 }),
      makeThread({
        id: "a-child",
        parentThreadId: "a",
        createdAt: NOW - 250,
        latestAttentionAt: NOW - 1,
      }),
    ];
    expect(grid(threads).recent.map((card) => card.thread.id)).toEqual(["b", "a"]);

    const afterOpeningChild = grid(threads, {
      visitedAtById: new Map([["a-child", NOW - 10]]),
    });
    expect(afterOpeningChild.recent.map((card) => card.thread.id)).toEqual(["a", "b"]);
  });

  it("shows expanded sub-threads after their parent with their depth", () => {
    const result = grid(
      [
        makeThread({ id: "a", createdAt: NOW - 30 }),
        makeThread({ id: "a-child", parentThreadId: "a", createdAt: NOW - 20 }),
        makeThread({ id: "a-grandchild", parentThreadId: "a-child", createdAt: NOW - 10 }),
      ],
      { expandedThreadIds: new Set(["a"]) },
    );
    expect(result.recent.map((card) => [card.thread.id, card.depth])).toEqual([
      ["a", 0],
      ["a-child", 1],
      ["a-grandchild", 2],
    ]);
  });

  it("folds quiet families not opened for a day behind a count, but keeps unread results in view", () => {
    const threads = Array.from({ length: MIN_RECENT_CARDS + 4 }, (_unused, index) =>
      makeThread({
        id: `old_${index}`,
        createdAt: NOW - 2 * RECENT_WINDOW_MS - index,
        isUnread: false,
      }),
    );
    threads.push(makeThread({ id: "fresh", createdAt: NOW - 5, isUnread: false }));
    threads.push(
      makeThread({ id: "unread", createdAt: NOW - 5 * RECENT_WINDOW_MS, isUnread: true }),
    );

    const result = grid(threads);
    expect(result.recent).toHaveLength(MIN_RECENT_CARDS + 1);
    expect(result.recent[0]!.thread.id).toBe("fresh");
    expect(result.recent.at(-1)!.thread.id).toBe("unread");
    expect(result.olderCount).toBe(threads.length - MIN_RECENT_CARDS - 1);

    const all = grid(threads, { showOlder: true });
    expect(all.recent).toHaveLength(threads.length);
    expect(all.olderCount).toBe(0);
  });

  it("keeps threads caught in a parent cycle instead of dropping them", () => {
    const result = grid([
      makeThread({ id: "x", parentThreadId: "y" }),
      makeThread({ id: "y", parentThreadId: "x" }),
    ]);
    const ids = result.recent.flatMap((card) => [
      card.thread.id,
      ...card.descendants.map((thread) => thread.id),
    ]);
    expect(ids.sort()).toEqual(["x", "y"]);
  });
});

describe("recordVisit", () => {
  it("keeps only the most recent visits once the history is full", () => {
    let visits: Record<string, number> = {};
    for (let index = 0; index <= MAX_VISITS; index += 1)
      visits = recordVisit(visits, `thr_${index}`, index);
    expect(Object.keys(visits)).toHaveLength(MAX_VISITS);
    expect(visits.thr_0).toBeUndefined();
    expect(visits[`thr_${MAX_VISITS}`]).toBe(MAX_VISITS);
  });
});
