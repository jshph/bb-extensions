// bb-plugin-stl-viewer — frontend entry.
//
// Registers a file opener for .stl files. The viewer is a Three.js scene with
// OrbitControls wired for both mouse and touch:
//   touch: 1 finger = orbit, 2 fingers = pinch zoom + pan, double-tap = fit
//   mouse: left = orbit, right / shift+left = pan, wheel = zoom, dbl-click = fit
import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  useRpc,
  type PluginFileOpenerProps,
} from "@get-bb/plugin-sdk/app";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import type { rpcContract } from "./server";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

type ViewPreset = "iso" | "top" | "front" | "right";

interface ModelInfo {
  triangles: number;
  size: THREE.Vector3;
  bytes: number;
}

interface Viewer {
  fit: (preset?: ViewPreset) => void;
  setWireframe: (on: boolean) => void;
  setGrid: (on: boolean) => void;
  setGeometry: (geometry: THREE.BufferGeometry) => void;
  dispose: () => void;
}

const VIEW_DIRS: Record<ViewPreset, THREE.Vector3> = {
  iso: new THREE.Vector3(1, -1.2, 0.9).normalize(),
  top: new THREE.Vector3(0, -0.0001, 1).normalize(),
  front: new THREE.Vector3(0, -1, 0),
  right: new THREE.Vector3(1, 0, 0),
};

/** Builds the Three.js scene inside `host`. Renders on demand only. */
function createViewer(host: HTMLDivElement): Viewer {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const canvas = renderer.domElement;
  canvas.style.display = "block";
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.touchAction = "none";
  host.appendChild(canvas);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 10000);
  camera.up.set(0, 0, 1); // STL/CAD convention: Z up

  scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1.6));
  const headlight = new THREE.DirectionalLight(0xffffff, 1.8);
  headlight.position.set(0.4, 0.6, 1);
  camera.add(headlight);
  scene.add(camera);

  const material = new THREE.MeshStandardMaterial({
    color: 0x8fa7c4,
    metalness: 0.05,
    roughness: 0.55,
    side: THREE.DoubleSide,
  });
  let mesh: THREE.Mesh | null = null;
  let grid: THREE.GridHelper | null = null;
  let gridOn = true;
  let radius = 10;
  let floorZ = 0;

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.12;
  controls.screenSpacePanning = true;
  controls.zoomToCursor = true;
  controls.rotateSpeed = 0.9;
  controls.zoomSpeed = 1.1;
  controls.mouseButtons = {
    LEFT: THREE.MOUSE.ROTATE,
    MIDDLE: THREE.MOUSE.DOLLY,
    RIGHT: THREE.MOUSE.PAN,
  };
  controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };

  let needsRender = true;
  controls.addEventListener("change", () => {
    needsRender = true;
  });

  let frame = 0;
  const tick = () => {
    frame = requestAnimationFrame(tick);
    controls.update(); // advances damping; fires "change" while moving
    if (needsRender) {
      needsRender = false;
      renderer.render(scene, camera);
    }
  };
  frame = requestAnimationFrame(tick);

  const resize = () => {
    const w = Math.max(1, host.clientWidth);
    const h = Math.max(1, host.clientHeight);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    needsRender = true;
  };
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  resize();

  const rebuildGrid = () => {
    if (grid !== null) {
      scene.remove(grid);
      grid.geometry.dispose();
      (grid.material as THREE.Material).dispose();
      grid = null;
    }
    if (!gridOn || mesh === null) return;
    // Grid spacing snaps to a 1/2/5 × 10^n step so cells read as round mm.
    const span = radius * 4;
    const raw = span / 20;
    const pow = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? raw;
    const divisions = Math.max(2, Math.round(span / step));
    grid = new THREE.GridHelper(divisions * step, divisions, 0x7a8699, 0x4a5260);
    grid.rotation.x = Math.PI / 2; // GridHelper is XZ; lay it on XY
    grid.position.z = floorZ;
    const mat = grid.material as THREE.Material;
    mat.transparent = true;
    mat.opacity = 0.35;
    mat.depthWrite = false;
    scene.add(grid);
  };

  const fit = (preset: ViewPreset = "iso") => {
    const fov = THREE.MathUtils.degToRad(camera.fov);
    const fitH = radius / Math.sin(fov / 2);
    const fitW = radius / Math.sin(Math.atan(Math.tan(fov / 2) * camera.aspect));
    const dist = Math.max(fitH, fitW) * 1.08;
    controls.target.set(0, 0, 0);
    camera.position.copy(VIEW_DIRS[preset]).multiplyScalar(dist);
    camera.near = Math.max(dist / 1000, 0.001);
    camera.far = dist * 100;
    camera.updateProjectionMatrix();
    controls.minDistance = radius * 0.02;
    controls.maxDistance = dist * 20;
    controls.update();
    needsRender = true;
  };

  // Double-tap / double-click → fit. OrbitControls owns single pointers.
  let lastTap = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  let activePointers = 0;
  const onPointerDown = (e: PointerEvent) => {
    activePointers += 1;
    if (e.pointerType !== "touch" || activePointers > 1) return;
    const now = performance.now();
    const near = Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < 30;
    if (now - lastTap < 300 && near) {
      fit();
      lastTap = 0;
    } else {
      lastTap = now;
      lastTapX = e.clientX;
      lastTapY = e.clientY;
    }
  };
  const onPointerUp = () => {
    activePointers = Math.max(0, activePointers - 1);
  };
  const onDblClick = () => fit();
  const onContextMenu = (e: Event) => e.preventDefault();
  // iOS Safari fires proprietary gesture events that would zoom the page.
  const blockGesture = (e: Event) => e.preventDefault();
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("dblclick", onDblClick);
  canvas.addEventListener("contextmenu", onContextMenu);
  host.addEventListener("gesturestart", blockGesture);
  host.addEventListener("gesturechange", blockGesture);

  return {
    fit,
    setWireframe(on) {
      material.wireframe = on;
      needsRender = true;
    },
    setGrid(on) {
      gridOn = on;
      rebuildGrid();
      needsRender = true;
    },
    setGeometry(geometry) {
      if (mesh !== null) {
        scene.remove(mesh);
        mesh.geometry.dispose();
      }
      geometry.computeBoundingBox();
      const box = geometry.boundingBox!;
      const center = box.getCenter(new THREE.Vector3());
      geometry.translate(-center.x, -center.y, -center.z);
      if (geometry.getAttribute("normal") === undefined) geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      radius = Math.max(geometry.boundingSphere?.radius ?? 1, 1e-3);
      floorZ = box.min.z - center.z;
      mesh = new THREE.Mesh(geometry, material);
      scene.add(mesh);
      rebuildGrid();
      fit();
    },
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("dblclick", onDblClick);
      canvas.removeEventListener("contextmenu", onContextMenu);
      host.removeEventListener("gesturestart", blockGesture);
      host.removeEventListener("gesturechange", blockGesture);
      controls.dispose();
      mesh?.geometry.dispose();
      material.dispose();
      if (grid !== null) {
        grid.geometry.dispose();
        (grid.material as THREE.Material).dispose();
      }
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}

async function fetchWithProgress(
  url: string,
  signal: AbortSignal,
  onProgress: (loaded: number, total: number | null) => void,
): Promise<ArrayBuffer> {
  const res = await fetch(url, { signal, credentials: "include" });
  if (!res.ok) throw new Error(`Couldn't load file (HTTP ${res.status})`);
  const total = Number(res.headers.get("content-length")) || null;
  if (res.body === null) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress(loaded, total);
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatMm(n: number): string {
  return n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2);
}

function ToolButton({
  label,
  icon,
  active,
  onClick,
  children,
}: {
  label: string;
  icon?: string;
  active?: boolean;
  onClick: () => void;
  children?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "flex h-9 min-w-9 items-center justify-center gap-1 rounded-md px-2 text-xs font-medium",
        "text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
        active && "bg-accent text-foreground",
      )}
    >
      {icon === undefined ? null : <Icon name={icon} className="size-4" />}
      {children}
    </button>
  );
}

function StlViewer({ path, source }: PluginFileOpenerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const hostRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<Viewer | null>(null);
  const [status, setStatus] = useState<
    | { kind: "loading"; loaded: number; total: number | null }
    | { kind: "parsing" }
    | { kind: "ready"; info: ModelInfo }
    | { kind: "error"; message: string }
  >({ kind: "loading", loaded: 0, total: null });
  const [wireframe, setWireframe] = useState(false);
  const [grid, setGrid] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [showHint, setShowHint] = useState(true);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    const viewer = createViewer(host);
    viewerRef.current = viewer;
    return () => {
      viewer.dispose();
      viewerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setStatus({ kind: "loading", loaded: 0, total: null });
    (async () => {
      const opened = await rpc.call("stl_open", { path, source });
      const buffer = await fetchWithProgress(opened.url, controller.signal, (loaded, total) => {
        setStatus({ kind: "loading", loaded, total });
      });
      if (controller.signal.aborted) return;
      setStatus({ kind: "parsing" });
      await new Promise((r) => setTimeout(r, 0)); // let "Parsing…" paint
      const geometry = new STLLoader().parse(buffer);
      if (controller.signal.aborted) {
        geometry.dispose();
        return;
      }
      const position = geometry.getAttribute("position");
      if (position === undefined || position.count === 0) {
        throw new Error("STL contains no triangles");
      }
      geometry.computeBoundingBox();
      const size = geometry.boundingBox!.getSize(new THREE.Vector3());
      viewerRef.current?.setGeometry(geometry);
      setStatus({
        kind: "ready",
        info: { triangles: Math.floor(position.count / 3), size, bytes: buffer.byteLength },
      });
    })().catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setStatus({
        kind: "error",
        message: cause instanceof Error ? cause.message : String(cause),
      });
    });
    return () => controller.abort();
    // source is a fresh object per render in some hosts; key on its fields.
  }, [
    rpc,
    path,
    source.kind,
    source.threadId,
    source.environmentId,
    source.projectId,
    source.experimental_hostId,
    reloadKey,
  ]);

  const fit = useCallback((preset?: ViewPreset) => viewerRef.current?.fit(preset), []);

  const fileName = path.split("/").pop() ?? path;

  return (
    <div className="relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-background">
      <div className="flex flex-wrap items-center gap-0.5 border-b border-border px-1.5 py-1">
        <ToolButton label="Fit to view (double-tap)" icon="Maximize2" onClick={() => fit()} />
        <ToolButton label="Isometric view" onClick={() => fit("iso")}>
          Iso
        </ToolButton>
        <ToolButton label="Top view" onClick={() => fit("top")}>
          Top
        </ToolButton>
        <ToolButton label="Front view" onClick={() => fit("front")}>
          Front
        </ToolButton>
        <ToolButton label="Right view" onClick={() => fit("right")}>
          Right
        </ToolButton>
        <span className="mx-1 h-5 w-px bg-border" />
        <ToolButton
          label="Wireframe"
          icon="Layers"
          active={wireframe}
          onClick={() => {
            const next = !wireframe;
            setWireframe(next);
            viewerRef.current?.setWireframe(next);
          }}
        />
        <ToolButton
          label="Floor grid"
          icon="GridView"
          active={grid}
          onClick={() => {
            const next = !grid;
            setGrid(next);
            viewerRef.current?.setGrid(next);
          }}
        />
        <ToolButton label="Reload file" icon="RotateCcw" onClick={() => setReloadKey((k) => k + 1)} />
        <span className="ml-auto truncate px-2 text-xs text-muted-foreground" title={path}>
          {fileName}
        </span>
      </div>

      <div
        ref={hostRef}
        // Opt out of BB's mobile panel / sidebar swipe-to-dismiss and tab
        // pager gestures so one-finger orbit doesn't close the panel.
        data-no-secondary-panel-swipe=""
        data-no-sidebar-swipe=""
        data-vaul-no-drag=""
        onPointerDown={() => setShowHint(false)}
        className="relative min-h-0 flex-1 select-none"
        style={{ touchAction: "none", overscrollBehavior: "contain" }}
      />

      {status.kind === "ready" ? (
        <div className="pointer-events-none absolute bottom-2 left-2 rounded-md bg-background/80 px-2 py-1 font-mono text-[11px] leading-4 text-muted-foreground shadow-sm backdrop-blur">
          <div>
            {formatMm(status.info.size.x)} × {formatMm(status.info.size.y)} ×{" "}
            {formatMm(status.info.size.z)} mm
          </div>
          <div>
            {status.info.triangles.toLocaleString()} tris · {formatBytes(status.info.bytes)}
          </div>
        </div>
      ) : null}
      {status.kind === "ready" && showHint ? (
        <div className="pointer-events-none absolute left-1/2 top-12 max-w-[90%] -translate-x-1/2 rounded-md bg-background/85 px-2 py-1 text-center text-[11px] leading-4 text-muted-foreground shadow-sm backdrop-blur">
          drag to orbit · pinch / wheel to zoom · two-finger / right-drag to pan · double-tap to fit
        </div>
      ) : null}

      {status.kind === "loading" || status.kind === "parsing" ? (
        <div className="pointer-events-none absolute inset-0 top-11 flex items-center justify-center">
          <div className="rounded-md bg-background/90 px-3 py-2 text-sm text-muted-foreground shadow-sm">
            {status.kind === "parsing"
              ? "Parsing…"
              : status.total !== null
                ? `Loading ${Math.round((status.loaded / status.total) * 100)}% of ${formatBytes(status.total)}`
                : status.loaded > 0
                  ? `Loading ${formatBytes(status.loaded)}…`
                  : "Loading…"}
          </div>
        </div>
      ) : null}
      {status.kind === "error" ? (
        <div className="absolute inset-0 top-11 flex items-center justify-center p-4">
          <div role="alert" className="max-w-md rounded-md border border-border bg-card p-3 text-sm">
            <div className="font-medium text-destructive">Couldn't open STL</div>
            <div className="mt-1 break-words text-muted-foreground">{status.message}</div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "stl",
    title: "STL Viewer",
    extensions: ["stl"],
    component: StlViewer,
  });
});
