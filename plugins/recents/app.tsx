import { useEffect, useMemo } from "react";
import {
  definePluginApp,
  experimental_useSidebarThreads,
  experimental_useProviders,
  useBbContext,
  useComposer,
  type PluginHomepageSectionProps,
} from "@get-bb/plugin-sdk/app";
import { useAtomValue, useSetAtom } from "jotai";
import { Recents } from "./src/Recents";
import { RecentsGrid } from "./src/RecentsGrid";
import {
  recentsLayoutAtom,
  recordVisit,
  visitedThreadsAtom,
} from "./src/collapse";
import { useRecentsThreadReveal } from "./src/reveal";

function RecentThreads({
  experimental_lastCreatedThreadId = null,
}: PluginHomepageSectionProps) {
  const { threads, projects } = experimental_useSidebarThreads();
  const { providers } = experimental_useProviders();
  const { isSubmitting } = useComposer();
  const projectNamesById = useMemo(
    () =>
      new Map(
        projects
          .filter((project) => !project.isPersonal)
          .map((project) => [project.id, project.name]),
      ),
    [projects],
  );
  const providersById = useMemo(
    () => new Map(providers.map((provider) => [provider.id, provider])),
    [providers],
  );
  const layout = useAtomValue(recentsLayoutAtom);
  const Layout = layout === "grid" ? RecentsGrid : Recents;
  return (
    <Layout
      highlightedThreadId={experimental_lastCreatedThreadId}
      showCreatingRow={isSubmitting}
      threads={threads}
      projectNamesById={projectNamesById}
      providersById={providersById}
    />
  );
}

function useRecordThreadVisits() {
  const { threadId } = useBbContext();
  const setVisits = useSetAtom(visitedThreadsAtom);
  useEffect(() => {
    if (!threadId) return;
    setVisits((current) => recordVisit(current, threadId, Date.now()));
  }, [threadId, setVisits]);
}

function RevealRecentThreads() {
  useRecentsThreadReveal();
  useRecordThreadVisits();
  return null;
}

export default definePluginApp((app) => {
  app.slots.homepageSection({
    id: "recents",
    title: "Recent",
    experimental_layout: "flush",
    component: RecentThreads,
  });
  app.slots.experimental_appOverlay({
    id: "reveal-recents",
    component: RevealRecentThreads,
  });
});
