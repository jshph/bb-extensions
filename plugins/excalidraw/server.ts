import path from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const openerSourceSchema = z
  .object({
    kind: z.enum(["workspace", "host", "thread-storage"]),
    threadId: z.string().nullable(),
    environmentId: z.string().nullable(),
    projectId: z.string().nullable(),
    experimental_hostId: z.string().min(1).optional(),
  })
  .strict();

const drawingSchema = z.object({ name: z.string(), path: z.string() });

const emptyScene = JSON.stringify(
  {
    type: "excalidraw",
    version: 2,
    source: "bb-plugin-excalidraw",
    elements: [],
    appState: { gridSize: null, viewBackgroundColor: "#ffffff" },
    files: {},
  },
  null,
  2,
);

export const rpcContract = defineRpcContract({
  drawings_list: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({
      environmentId: z.string(),
      drawings: z.array(drawingSchema),
      truncated: z.boolean(),
    }),
  },
  drawings_create: {
    input: z
      .object({ threadId: z.string().min(1), name: z.string().trim().min(1).max(160) })
      .strict(),
    output: z.object({ environmentId: z.string(), path: z.string() }),
  },
  drawing_open: {
    input: z.object({ source: openerSourceSchema, path: z.string().min(1) }).strict(),
    output: z.object({ content: z.string(), sha256: z.string() }),
  },
  drawing_save: {
    input: z
      .object({
        source: openerSourceSchema,
        path: z.string().min(1),
        content: z.string().max(25 * 1024 * 1024),
        expectedSha256: z.string().min(1).optional(),
      })
      .strict(),
    output: z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("written"), sha256: z.string() }),
      z.object({ outcome: z.literal("conflict"), currentSha256: z.string().nullable() }),
    ]),
  },
});

type OpenerSource = z.infer<typeof openerSourceSchema>;

function hostPathApi(value: string) {
  // `path.win32.isAbsolute("/workspace")` is true because Windows treats a
  // leading slash as drive-root-relative. That would turn a valid POSIX path
  // into `\\workspace\\...`, which the remote host correctly rejects as not
  // absolute. Only select win32 for a drive-qualified or UNC path.
  const isWindowsPath = /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value);
  return isWindowsPath ? path.win32 : path.posix;
}

function normalizeDrawingName(value: string): string {
  const clean = value
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^\.+|\.+$/g, "");
  if (!clean) throw new Error("Drawing name must contain a letter or number");
  return clean.toLowerCase().endsWith(".excalidraw") ? clean : `${clean}.excalidraw`;
}

function assertDrawingPath(value: string): string {
  if (!value.toLowerCase().endsWith(".excalidraw")) {
    throw new Error("Only .excalidraw files can be opened");
  }
  return value;
}

export default async function plugin(bb: BbPluginApi) {
  async function workspaceForThread(threadId: string) {
    const thread = await bb.sdk.threads.get({ threadId });
    if (!thread.environmentId) throw new Error("This thread has no workspace environment");
    const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
    if (!environment.path) throw new Error("This environment has no workspace path");
    return {
      environmentId: thread.environmentId,
      rootPath: environment.path,
      hostId: environment.hostId,
    };
  }

  async function resolveOpenerFile(source: OpenerSource, filePath: string) {
    assertDrawingPath(filePath);
    if (source.kind === "host") {
      if (!path.posix.isAbsolute(filePath) && !path.win32.isAbsolute(filePath)) {
        throw new Error("Host file paths must be absolute");
      }
      const pathApi = hostPathApi(filePath);
      return {
        path: pathApi.normalize(filePath),
        rootPath: pathApi.dirname(filePath),
        hostId: source.experimental_hostId,
      };
    }
    if (source.kind === "workspace" && source.environmentId) {
      const environment = await bb.sdk.environments.get({ environmentId: source.environmentId });
      if (!environment.path) throw new Error("This environment has no workspace path");
      const pathApi = hostPathApi(environment.path);
      return {
        path: pathApi.join(environment.path, ...filePath.split("/")),
        rootPath: environment.path,
        hostId: environment.hostId,
      };
    }
    if (source.kind === "workspace" && source.projectId) {
      const project = await bb.sdk.projects.get({ projectId: source.projectId });
      const hostId = source.experimental_hostId ?? (await bb.sdk.system.config()).primaryHostId;
      const candidates = project.sources.filter((item) => item.hostId === hostId);
      if (candidates.length !== 1) {
        throw new Error("Could not resolve a single workspace for this project");
      }
      const rootPath = candidates[0]!.path;
      const pathApi = hostPathApi(rootPath);
      return { path: pathApi.join(rootPath, ...filePath.split("/")), rootPath, hostId };
    }
    if (source.kind === "thread-storage" && source.threadId) {
      const storage = await bb.sdk.threads.storageLocation({ threadId: source.threadId });
      const rootPath = storage.storageRootPath;
      const pathApi = hostPathApi(rootPath);
      return {
        path: pathApi.join(rootPath, ...filePath.split("/")),
        rootPath,
        hostId: storage.hostId,
      };
    }
    throw new Error("Could not resolve this file's workspace");
  }

  bb.rpc.register(rpcContract, {
    async drawings_list({ threadId }) {
      const workspace = await workspaceForThread(threadId);
      const result = await bb.sdk.files.list({
        hostId: workspace.hostId,
        path: workspace.rootPath,
        query: ".excalidraw",
        limit: 500,
      });
      const drawings = result.files
        .filter((file) => file.path.toLowerCase().endsWith(".excalidraw"))
        .map((file) => ({
          name: file.name,
          // BB's recursive file listing already returns paths relative to the
          // requested root. Preserve that identity for file-preview targets.
          path: file.path.replace(/\\/g, "/"),
        }))
        .sort((left, right) => left.path.localeCompare(right.path));
      return { environmentId: workspace.environmentId, drawings, truncated: result.truncated };
    },
    async drawings_create({ threadId, name }) {
      const workspace = await workspaceForThread(threadId);
      const fileName = normalizeDrawingName(name);
      const pathApi = hostPathApi(workspace.rootPath);
      const result = await bb.sdk.files.write({
        hostId: workspace.hostId,
        path: pathApi.join(workspace.rootPath, fileName),
        rootPath: workspace.rootPath,
        content: emptyScene,
        expectedSha256: null,
      });
      if (result.outcome === "conflict") {
        throw new Error(`A drawing named ${fileName} already exists`);
      }
      bb.realtime.publish("drawings-changed", { threadId });
      return { environmentId: workspace.environmentId, path: fileName };
    },
    async drawing_open({ source, path: filePath }) {
      const target = await resolveOpenerFile(source, filePath);
      const file = await bb.sdk.files.read({
        ...(target.hostId ? { hostId: target.hostId } : {}),
        path: target.path,
        rootPath: target.rootPath,
      });
      return { content: file.content, sha256: file.sha256 };
    },
    async drawing_save({ source, path: filePath, content, expectedSha256 }) {
      const target = await resolveOpenerFile(source, filePath);
      const result = await bb.sdk.files.write({
        ...(target.hostId ? { hostId: target.hostId } : {}),
        path: target.path,
        rootPath: target.rootPath,
        content,
        ...(expectedSha256 ? { expectedSha256 } : {}),
      });
      if (result.outcome === "conflict") {
        return { outcome: "conflict" as const, currentSha256: result.currentSha256 };
      }
      return { outcome: "written" as const, sha256: result.sha256 };
    },
  });

  bb.log.info("Excalidraw plugin loaded");
}
