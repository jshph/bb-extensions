import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  definePluginApp,
  useBbNavigate,
  useRealtime,
  useRpc,
  type PluginFileOpenerProps,
  type PluginThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import {
  Excalidraw,
  serializeAsJSON,
} from "@excalidraw/excalidraw";
import type {
  AppState,
  BinaryFiles,
  ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";
import "./excalidraw.css";
import type { rpcContract } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";

type OpenerSource = PluginFileOpenerProps["source"];

function sourcePayload(source: OpenerSource) {
  return {
    kind: source.kind,
    threadId: source.threadId,
    environmentId: source.environmentId,
    projectId: source.projectId,
    ...(source.experimental_hostId ? { experimental_hostId: source.experimental_hostId } : {}),
  };
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function DrawingBrowser({ threadId }: PluginThreadPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [state, setState] = useState<
    | { environmentId: string; drawings: Array<{ name: string; path: string }>; truncated: boolean }
    | null
  >(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(() => {
    void rpc.call("drawings_list", { threadId }).then(
      (result) => {
        setState(result);
        setError(null);
      },
      (cause) => setError(message(cause)),
    );
  }, [rpc, threadId]);

  useEffect(load, [load]);
  useRealtime("drawings-changed", load);

  const openDrawing = useCallback(
    (environmentId: string, path: string) => {
      navigate.experimental_openFilePreview({
        target: { kind: "workspace", environmentId, path },
        location: null,
      });
    },
    [navigate],
  );

  const create = async () => {
    if (!name.trim() || creating) return;
    setCreating(true);
    setError(null);
    try {
      const created = await rpc.call("drawings_create", { threadId, name });
      setName("");
      load();
      openDrawing(created.environmentId, created.path);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 gap-2 border-b border-border p-3">
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void create();
          }}
          placeholder="New drawing name"
          aria-label="New drawing name"
        />
        <Button onClick={() => void create()} disabled={creating || !name.trim()}>
          <Icon name="Plus" className="size-4" />
          New
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {error ? <p className="mb-3 text-sm text-destructive">{error}</p> : null}
        {!state ? (
          <EmptyState>Finding Excalidraw files…</EmptyState>
        ) : state.drawings.length === 0 ? (
          <EmptyState>Create a drawing above or add an .excalidraw file to this workspace.</EmptyState>
        ) : (
          <div className="space-y-1">
            {state.drawings.map((drawing) => (
              <button
                key={drawing.path}
                type="button"
                onClick={() => openDrawing(state.environmentId, drawing.path)}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm hover:bg-muted"
              >
                <Icon name="EditFile" className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{drawing.path}</span>
              </button>
            ))}
            {state.truncated ? (
              <p className="px-2 pt-2 text-xs text-muted-foreground">Showing the first 500 matches.</p>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

function ViewBar({
  path,
  view,
  setView,
  status,
}: {
  path: string;
  view: "canvas" | "source";
  setView: (view: "canvas" | "source") => void;
  status: string;
}) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-2">
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={path}>
        {path}
      </span>
      <div className="flex rounded-md border border-border p-0.5">
        <Button
          size="sm"
          variant={view === "canvas" ? "secondary" : "ghost"}
          className="h-7 px-2"
          onClick={() => setView("canvas")}
        >
          Canvas
        </Button>
        <Button
          size="sm"
          variant={view === "source" ? "secondary" : "ghost"}
          className="h-7 px-2"
          onClick={() => setView("source")}
        >
          Source
        </Button>
      </div>
      <span className="w-12 text-right text-[11px] text-muted-foreground">{status}</span>
    </div>
  );
}

function DrawingEditor({ path, source, Original }: PluginFileOpenerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const payload = useMemo(
    () => sourcePayload(source),
    [
      source.environmentId,
      source.experimental_hostId,
      source.kind,
      source.projectId,
      source.threadId,
    ],
  );
  const [view, setView] = useState<"canvas" | "source">("canvas");
  const [scene, setScene] = useState<ExcalidrawInitialDataState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const shaRef = useRef<string | null>(null);
  const contentRef = useRef<string | null>(null);
  const savedRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savingRef = useRef(false);

  const load = useCallback(() => {
    setScene(null);
    setError(null);
    setConflict(false);
    void rpc.call("drawing_open", { source: payload, path }).then(
      ({ content, sha256 }) => {
        try {
          const parsed = JSON.parse(content) as ExcalidrawInitialDataState;
          if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.elements)) {
            throw new Error("This is not a valid Excalidraw scene");
          }
          shaRef.current = sha256;
          contentRef.current = content;
          savedRef.current = content;
          setScene(parsed);
        } catch (cause) {
          setError(message(cause));
        }
      },
      (cause) => setError(message(cause)),
    );
  }, [path, payload, rpc]);

  useEffect(load, [load, reloadNonce]);

  const save = useCallback(async () => {
    const content = contentRef.current;
    if (!content || content === savedRef.current || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const result = await rpc.call("drawing_save", {
        source: payload,
        path,
        content,
        ...(shaRef.current ? { expectedSha256: shaRef.current } : {}),
      });
      if (result.outcome === "conflict") {
        setConflict(true);
      } else {
        shaRef.current = result.sha256;
        savedRef.current = content;
        setConflict(false);
      }
    } catch (cause) {
      setError(message(cause));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [path, payload, rpc]);

  const onChange = useCallback(
    (elements: Parameters<typeof serializeAsJSON>[0], appState: AppState, files: BinaryFiles) => {
      contentRef.current = serializeAsJSON(elements, appState, files, "local");
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => void save(), 700);
    },
    [save],
  );

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      void save();
    },
    [save],
  );

  if (view === "source") {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <ViewBar path={path} view={view} setView={setView} status={saving ? "Saving…" : "Source"} />
        <div className="min-h-0 flex-1 overflow-auto">
          <Original />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <ViewBar path={path} view={view} setView={setView} status={saving ? "Saving…" : "Saved"} />
      {conflict ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted px-3 py-2 text-xs">
          This file changed on disk.
          <Button size="sm" variant="ghost" onClick={() => setReloadNonce((value) => value + 1)}>
            Reload
          </Button>
        </div>
      ) : null}
      {error ? (
        <div className="p-4 text-sm text-destructive">{error}</div>
      ) : scene ? (
        <div className="min-h-0 flex-1">
          <Excalidraw
            initialData={scene}
            onChange={onChange}
            autoFocus
            UIOptions={{ canvasActions: { loadScene: false } }}
          />
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 place-items-center text-sm text-muted-foreground">
          Loading drawing…
        </div>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.threadPanelAction({
    id: "drawings",
    title: "Excalidraw",
    icon: "EditFile",
    component: DrawingBrowser,
    layout: "flush",
  });
  app.slots.fileOpener({
    id: "excalidraw",
    title: "Excalidraw canvas",
    extensions: ["excalidraw"],
    component: DrawingEditor,
  });
});
