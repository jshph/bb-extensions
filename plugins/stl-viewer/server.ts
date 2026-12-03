// bb-plugin-stl-viewer — backend entry.
//
// The frontend file opener can't read host files directly, so it asks this
// server to resolve the opener's (source, path) pair to a host + absolute path
// and mint a short-lived preview URL for the file's directory. The browser then
// streams the raw STL bytes from that URL (STLs here run to 40 MB, far too big
// to ship as base64 over RPC).
import path from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const sourceSchema = z.object({
  kind: z.enum(["workspace", "host", "thread-storage"]),
  threadId: z.string().nullable(),
  environmentId: z.string().nullable(),
  projectId: z.string().nullable(),
  experimental_hostId: z.string().optional(),
});

export const rpcContract = defineRpcContract({
  stl_open: {
    input: z.object({
      path: z.string().min(1).max(4096),
      source: sourceSchema,
    }),
    output: z.object({
      url: z.string(),
      fileName: z.string(),
      absolutePath: z.string(),
      expiresAtMs: z.number(),
    }),
  },
});

const PREVIEW_TTL_MS = 15 * 60 * 1000;

type Source = z.infer<typeof sourceSchema>;

export default async function plugin(bb: BbPluginApi) {
  async function resolve(
    source: Source,
    filePath: string,
  ): Promise<{ hostId: string | undefined; absolutePath: string; root: string | null }> {
    switch (source.kind) {
      case "host": {
        if (!path.posix.isAbsolute(filePath)) {
          throw new Error(`Host path must be absolute: ${filePath}`);
        }
        return {
          hostId: source.experimental_hostId,
          absolutePath: path.posix.normalize(filePath),
          root: null,
        };
      }
      case "thread-storage": {
        if (source.threadId === null) throw new Error("Thread storage file has no thread");
        const location = await bb.sdk.threads.storageLocation({ threadId: source.threadId });
        const root = location.storageRootPath;
        return {
          hostId: location.hostId,
          absolutePath: path.posix.resolve(root, filePath),
          root,
        };
      }
      case "workspace": {
        let environmentId = source.environmentId;
        if (environmentId === null && source.threadId !== null) {
          const thread = (await bb.sdk.threads.get({ threadId: source.threadId })) as {
            environmentId?: string | null;
          };
          environmentId = thread.environmentId ?? null;
        }
        if (environmentId === null) {
          throw new Error("Workspace file has no environment to resolve against");
        }
        const env = await bb.sdk.environments.get({ environmentId });
        if (env.path === null) throw new Error(`Environment ${environmentId} has no workspace path`);
        return {
          hostId: source.experimental_hostId ?? env.hostId,
          absolutePath: path.posix.resolve(env.path, filePath),
          root: env.path,
        };
      }
    }
  }

  bb.rpc.register(rpcContract, {
    stl_open: async ({ path: filePath, source }) => {
      if (!/\.stl$/i.test(filePath)) throw new Error("Only .stl files can be opened");
      const { hostId, absolutePath, root } = await resolve(source, filePath);
      if (root !== null) {
        const rel = path.posix.relative(root, absolutePath);
        if (rel.startsWith("..") || path.posix.isAbsolute(rel)) {
          throw new Error("Path escapes its workspace root");
        }
      }
      const dir = path.posix.dirname(absolutePath);
      const fileName = path.posix.basename(absolutePath);
      const preview = await bb.sdk.files.createPreview({
        ...(hostId === undefined ? {} : { hostId }),
        rootPath: dir,
        ttlMs: PREVIEW_TTL_MS,
      });
      const base = preview.baseUrl.endsWith("/") ? preview.baseUrl : `${preview.baseUrl}/`;
      return {
        url: `${base}${encodeURIComponent(fileName)}`,
        fileName,
        absolutePath,
        expiresAtMs: preview.expiresAtMs,
      };
    },
  });

  bb.log.info("stl-viewer loaded");
}
