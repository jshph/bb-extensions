import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import { useAtom, useAtomValue } from "jotai";
import { clsx as cn } from "clsx";
import {
  experimental_Icon as Icon,
  experimental_ProviderIcon as ProviderIcon,
  experimental_ThreadActionsContextMenu as ThreadActionsContextMenu,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_resolveThreadStatus,
  ThreadTitle,
  useBbNavigate,
  useSidebarThreadDraft,
  useSidebarThreadDraftIds,
  useSidebarThreadRowStatus,
  type PluginProvidersState,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { expandedGridThreadIdsAtom, visitedThreadsAtom } from "./collapse";
import { getRecentAncestorIds } from "./model";
import { getRecentGrid, type RecentCard } from "./grid";
import {
  CreatingRow,
  RecentsHeader,
  isPlainClick,
  toThreadActionTarget,
  useThreadMetadata,
  type RecentsProps,
} from "./Recents";
import "./grid.css";

const GROUP_LABEL_CLASS =
  "px-2 pb-1 pt-2 text-xs font-normal leading-5 text-subtle-foreground/75";
const GRID_CLASS = "grid grid-cols-2 gap-2 sm:grid-cols-3";

function ThreadLink({
  thread,
  label,
  className,
  children,
}: {
  thread: PluginSidebarThread;
  label: string;
  className: string;
  children: ReactNode;
}) {
  const navigate = useBbNavigate();
  return (
    <a
      href={thread.href}
      aria-label={label}
      onClick={(event) => {
        if (!isPlainClick(event)) return;
        event.preventDefault();
        navigate.toThread(thread.id);
      }}
      className={cn(
        "rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        className,
      )}
    >
      {children}
    </a>
  );
}

function childSummary(card: RecentCard): string {
  const count = card.descendants.length;
  const waiting = card.attentionThreads.filter(
    (thread) => thread.id !== card.thread.id,
  ).length;
  const base = `${count} sub-thread${count === 1 ? "" : "s"}`;
  return waiting > 0 ? `${base} · ${waiting} need${waiting === 1 ? "s" : ""} you` : base;
}

interface RecentThreadCardProps {
  card: RecentCard;
  highlighted: boolean;
  onToggleExpanded: (threadId: string) => void;
  projectName: string | null;
  provider: PluginProvidersState["providers"][number] | null;
}

function RecentThreadCard({
  card,
  highlighted,
  onToggleExpanded,
  projectName,
  provider,
}: RecentThreadCardProps) {
  const { thread, depth, descendants, isExpanded } = card;
  const hiddenThreads = isExpanded ? [] : descendants;
  const draftThreadIds = useSidebarThreadDraftIds();
  const { indicator, rowStatus, label } = experimental_resolveThreadStatus({
    thread,
    hiddenThreads,
    hasUnsubmittedDraft:
      useSidebarThreadDraft(thread.id).hasUnsubmittedDraft ||
      hiddenThreads.some((child) => draftThreadIds.has(child.id)),
    rowStatus: useSidebarThreadRowStatus(thread.id),
  });
  const { metadataText } = useThreadMetadata(thread, projectName);
  const waitingChild = isExpanded
    ? null
    : (card.attentionThreads.find((child) => child.id !== thread.id) ?? null);
  const title = thread.displayTitle;
  return (
    <ThreadActionsContextMenu thread={toThreadActionTarget(thread)}>
      <li
        data-recents-card=""
        data-depth={depth}
        data-needs-you={card.attentionThreads.length > 0 ? "" : undefined}
        className={cn(
          "flex select-none flex-col gap-1 rounded-lg border border-border-seam bg-surface-raised p-2",
          highlighted && "bg-surface-selected",
          depth > 0 && "border-dashed",
        )}
      >
        <ThreadLink
          thread={thread}
          label={`Open ${title}${label ? ` — ${label}` : ""}`}
          className="flex min-w-0 flex-1 flex-col gap-1 text-foreground"
        >
          <span className="flex items-start gap-1">
            {depth > 0 ? (
              <Icon
                name="CornerDownRight"
                className="mt-0.5 size-3.5 shrink-0 text-subtle-foreground"
                aria-hidden="true"
              />
            ) : null}
            <span
              data-recents-card-title=""
              className="min-w-0 flex-1 text-sm font-medium leading-5"
            >
              <ThreadTitle threadId={thread.id} />
            </span>
            {indicator !== "none" || rowStatus !== null ? (
              <span className="flex size-5 shrink-0 items-center justify-center">
                <ThreadStatusGlyph indicator={indicator} rowStatus={rowStatus} />
              </span>
            ) : null}
          </span>
          {label && card.attentionThreads.length > 0 ? (
            <span className="truncate text-xs text-muted-foreground">{label}</span>
          ) : null}
          <span
            className="mt-auto flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
            title={metadataText}
          >
            <ProviderIcon
              providerKind="agent"
              provider={provider ?? { id: thread.providerId }}
              className={cn("size-3.5 shrink-0", depth > 0 && "opacity-60")}
            />
            <span className="min-w-0 truncate">{metadataText}</span>
          </span>
        </ThreadLink>
        {waitingChild ? (
          <ThreadLink
            thread={waitingChild}
            label={`Open ${waitingChild.displayTitle}${waitingChild.indicatorLabel ? ` — ${waitingChild.indicatorLabel}` : ""}`}
            className="flex min-w-0 items-center gap-1 text-xs text-foreground hover:bg-surface-selected"
          >
            <Icon
              name="CornerDownRight"
              className="size-3.5 shrink-0 text-subtle-foreground"
              aria-hidden="true"
            />
            <span className="min-w-0 truncate">
              <ThreadTitle threadId={waitingChild.id} />
            </span>
          </ThreadLink>
        ) : null}
        {descendants.length > 0 ? (
          <button
            type="button"
            aria-expanded={isExpanded}
            aria-label={
              isExpanded
                ? `Hide threads under ${title}`
                : `Show threads under ${title}`
            }
            onClick={() => onToggleExpanded(thread.id)}
            className="flex min-h-6 cursor-pointer items-center gap-1 rounded-md text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Icon
              name="ChevronRight"
              className={cn(
                "size-3 shrink-0 transition-transform duration-150",
                isExpanded && "rotate-90",
              )}
              aria-hidden="true"
            />
            <span className="min-w-0 truncate">{childSummary(card)}</span>
          </button>
        ) : null}
      </li>
    </ThreadActionsContextMenu>
  );
}

export function RecentsGrid({
  highlightedThreadId,
  projectNamesById,
  providersById,
  showCreatingRow,
  threads,
}: RecentsProps) {
  const headingId = useId();
  const [expandedList, setExpandedList] = useAtom(expandedGridThreadIdsAtom);
  const expandedThreadIds = useMemo(() => new Set(expandedList), [expandedList]);
  const [showOlder, setShowOlder] = useState(false);
  const visits = useAtomValue(visitedThreadsAtom);
  const visitedAtById = useMemo(() => new Map(Object.entries(visits)), [visits]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const toggleExpanded = useCallback(
    (threadId: string) => {
      setExpandedList((current) =>
        current.includes(threadId)
          ? current.filter((id) => id !== threadId)
          : [...current, threadId],
      );
    },
    [setExpandedList],
  );
  useEffect(() => {
    if (highlightedThreadId === null) return;
    const ancestorIds = getRecentAncestorIds({ threadId: highlightedThreadId, threads });
    if (ancestorIds.length === 0) return;
    setExpandedList((current) => {
      const missing = ancestorIds.filter((id) => !current.includes(id));
      return missing.length === 0 ? current : [...current, ...missing];
    });
  }, [highlightedThreadId, setExpandedList, threads]);
  const grid = useMemo(
    () =>
      getRecentGrid({ threads, expandedThreadIds, showOlder, now, visitedAtById }),
    [threads, expandedThreadIds, showOlder, now, visitedAtById],
  );
  if (!showCreatingRow && grid.needsYou.length === 0 && grid.recent.length === 0) {
    return null;
  }
  const renderCards = (cards: readonly RecentCard[]) =>
    cards.map((card) => (
      <RecentThreadCard
        key={card.thread.id}
        card={card}
        highlighted={card.thread.id === highlightedThreadId}
        onToggleExpanded={toggleExpanded}
        projectName={projectNamesById.get(card.thread.projectId) ?? null}
        provider={providersById.get(card.thread.providerId) ?? null}
      />
    ));
  return (
    <section
      data-recents=""
      data-root-compose-mobile-recents=""
      data-recents-layout="grid"
      aria-labelledby={headingId}
      className="md:mt-4"
    >
      <RecentsHeader headingId={headingId} />
      {showCreatingRow ? <CreatingRow /> : null}
      {grid.needsYou.length > 0 ? (
        <>
          <h3 className={GROUP_LABEL_CLASS}>Needs you</h3>
          <ul data-recents-group="needs-you" className={GRID_CLASS}>
            {renderCards(grid.needsYou)}
          </ul>
          {grid.recent.length > 0 ? (
            <h3 className={GROUP_LABEL_CLASS}>Latest</h3>
          ) : null}
        </>
      ) : null}
      {grid.recent.length > 0 ? (
        <ul data-recents-group="recent" className={GRID_CLASS}>
          {renderCards(grid.recent)}
        </ul>
      ) : null}
      {grid.olderCount > 0 || showOlder ? (
        <button
          type="button"
          data-recents-older=""
          onClick={() => setShowOlder((value) => !value)}
          className="mt-2 flex min-h-9 w-full cursor-pointer items-center justify-center rounded-md text-xs text-muted-foreground hover:bg-surface-raised hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {showOlder ? "Show fewer" : `Show ${grid.olderCount} older`}
        </button>
      ) : null}
    </section>
  );
}
