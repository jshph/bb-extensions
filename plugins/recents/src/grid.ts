import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

type GridThread = Pick<
  PluginSidebarThread,
  | "id"
  | "parentThreadId"
  | "latestAttentionAt"
  | "createdAt"
  | "isHidden"
  | "isArchived"
  | "indicator"
  | "isUnread"
>;

export const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MIN_RECENT_CARDS = 12;
export const MAX_CARDS = 60;

export interface RecentCard<Thread extends GridThread = PluginSidebarThread> {
  thread: Thread;
  depth: number;
  descendants: readonly Thread[];
  attentionThreads: readonly Thread[];
  isExpanded: boolean;
}

export interface RecentGrid<Thread extends GridThread = PluginSidebarThread> {
  needsYou: RecentCard<Thread>[];
  recent: RecentCard<Thread>[];
  olderCount: number;
}

const ATTENTION_INDICATORS: ReadonlySet<PluginSidebarThread["indicator"]> =
  new Set(["waiting-for-input", "unread-error", "queued-failed"]);

export function needsAttention(thread: GridThread): boolean {
  return ATTENTION_INDICATORS.has(thread.indicator);
}

function compareThreads(a: GridThread, b: GridThread): number {
  return (
    b.latestAttentionAt - a.latestAttentionAt ||
    b.createdAt - a.createdAt ||
    a.id.localeCompare(b.id)
  );
}

export function getRecentGrid<Thread extends GridThread>({
  threads,
  expandedThreadIds,
  showOlder,
  now,
  visitedAtById,
}: {
  threads: readonly Thread[];
  expandedThreadIds: ReadonlySet<string>;
  showOlder: boolean;
  now: number;
  visitedAtById: ReadonlyMap<string, number>;
}): RecentGrid<Thread> {
  const visible = threads.filter(
    (thread) => !thread.isHidden && !thread.isArchived,
  );
  const ids = new Set(visible.map((thread) => thread.id));
  const children = new Map<string, Thread[]>();
  const roots: Thread[] = [];
  for (const thread of visible) {
    if (thread.parentThreadId === null || !ids.has(thread.parentThreadId)) {
      roots.push(thread);
      continue;
    }
    const siblings = children.get(thread.parentThreadId) ?? [];
    siblings.push(thread);
    children.set(thread.parentThreadId, siblings);
  }
  for (const siblings of children.values()) siblings.sort(compareThreads);

  const visited = new Set<string>();
  const collectDescendants = (thread: Thread, into: Thread[]) => {
    for (const child of children.get(thread.id) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      into.push(child);
      collectDescendants(child, into);
    }
  };

  interface Family {
    root: Thread;
    descendants: Thread[];
    latestAttentionAt: number;
    openedAt: number;
    isUnread: boolean;
  }
  const families: Family[] = [];
  for (const root of [...roots, ...visible]) {
    if (visited.has(root.id)) continue;
    visited.add(root.id);
    const descendants: Thread[] = [];
    collectDescendants(root, descendants);
    const members = [root, ...descendants];
    families.push({
      root,
      descendants,
      openedAt: Math.max(
        root.createdAt,
        ...members.map((thread) => visitedAtById.get(thread.id) ?? 0),
      ),
      isUnread: members.some((thread) => thread.isUnread),
      latestAttentionAt: Math.max(
        root.latestAttentionAt,
        ...descendants.map((thread) => thread.latestAttentionAt),
      ),
    });
  }
  families.sort(
    (a, b) =>
      b.latestAttentionAt - a.latestAttentionAt ||
      compareThreads(a.root, b.root),
  );

  const cardsFor = (family: Family): RecentCard<Thread>[] => {
    const isExpanded =
      family.descendants.length > 0 && expandedThreadIds.has(family.root.id);
    const rootCard: RecentCard<Thread> = {
      thread: family.root,
      depth: 0,
      descendants: family.descendants,
      attentionThreads: [family.root, ...family.descendants]
        .filter(needsAttention)
        .sort(compareThreads),
      isExpanded,
    };
    if (!isExpanded) return [rootCard];
    const depthById = new Map([[family.root.id, 0]]);
    const childCards = family.descendants.map((thread) => {
      const depth = (depthById.get(thread.parentThreadId ?? "") ?? 0) + 1;
      depthById.set(thread.id, depth);
      return {
        thread,
        depth,
        descendants: [],
        attentionThreads: needsAttention(thread) ? [thread] : [],
        isExpanded: false,
      };
    });
    return [rootCard, ...childCards];
  };

  const attentionFamilies = families.filter((family) =>
    [family.root, ...family.descendants].some(needsAttention),
  );
  const quietFamilies = families
    .filter((family) => !attentionFamilies.includes(family))
    .sort(
      (a, b) => b.openedAt - a.openedAt || a.root.id.localeCompare(b.root.id),
    );
  const shownQuiet = showOlder
    ? quietFamilies
    : quietFamilies.filter(
        (family, index) =>
          index < MIN_RECENT_CARDS ||
          family.isUnread ||
          now - family.openedAt < RECENT_WINDOW_MS,
      );
  const cappedQuiet = shownQuiet.slice(
    0,
    Math.max(0, MAX_CARDS - attentionFamilies.length),
  );
  return {
    needsYou: attentionFamilies.slice(0, MAX_CARDS).flatMap(cardsFor),
    recent: cappedQuiet.flatMap(cardsFor),
    olderCount: quietFamilies.length - shownQuiet.length,
  };
}
