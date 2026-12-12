import type { FastifyInstance } from "fastify";
import type { WriteWorkspaceFileOptions } from "../shared/apiTypes.js";
import type { PiWebConfigService } from "./configRoutes.js";
import type { ProjectService } from "./projects/projectService.js";
import { moveWorkspaceDirectory } from "./workspaces/directoryMoveService.js";
import { deleteWorkspaceDirectory, deleteWorkspaceFile, moveWorkspaceFile, readWorkspaceFile, writeWorkspaceFile } from "./workspaces/fileContentService.js";
import { isAbsoluteishFileSuggestionQuery, listFileSuggestions, listPathSuggestions } from "./workspaces/fileSuggestions.js";
import { listWorkspaceTree } from "./workspaces/fileTreeService.js";
import { readWorkspaceFilePreview } from "./workspaces/filePreviewService.js";
import { workspaceFilePreviewResponsePolicy } from "./workspaces/filePreviewResponsePolicy.js";
import { applyWorkspaceFilePreviewErrorResponsePolicy, applyWorkspaceFilePreviewResponsePolicy } from "./workspaces/filePreviewResponseHeaders.js";
import { resolveWorkspaceContext } from "./workspaces/workspaceContext.js";
import { pathAccessForWorkspaceContext } from "./workspaces/effectivePathAccess.js";
import type { WorkspaceCatalog } from "./workspaces/workspaceCatalog.js";
import { sendWorkspaceRequestError } from "./workspaces/workspaceRouteErrors.js";

export interface WorkspaceExplorerRouteOptions {
  config?: Pick<PiWebConfigService, "read">;
}

export function registerWorkspaceExplorerRoutes(app: FastifyInstance, projects: ProjectService, workspaces: WorkspaceCatalog, prefix = "/api", options: WorkspaceExplorerRouteOptions = {}): void {
  registerWorkspaceFileContentParsers(app);

  app.get<{ Params: { projectId: string; workspaceId: string }; Querystring: { path?: string; metadata?: string } }>(`${prefix}/projects/:projectId/workspaces/:workspaceId/tree`, async (request, reply) => {
    try {
      const context = await resolveWorkspaceContext(projects, workspaces, request.params.projectId, request.params.workspaceId);
      // `metadata=none` skips the per-entry size and modification time, which
      // costs one `lstat` per entry. Explorers that only render names and
      // types ask for the cheaper listing.
      const metadata = request.query.metadata !== "none";
      return await listWorkspaceTree(context.root, request.query.path, await pathAccessForWorkspaceContext(context, options.config), { metadata });
    } catch (error) {
      return sendWorkspaceRequestError(reply, error, 400);
    }
  });

  app.get<{ Params: { projectId: string; workspaceId: string }; Querystring: { path?: string } }>(`${prefix}/projects/:projectId/workspaces/:workspaceId/file`, async (request, reply) => {
    try {
      const context = await resolveWorkspaceContext(projects, workspaces, request.params.projectId, request.params.workspaceId);
      return await readWorkspaceFile(context.root, request.query.path, await pathAccessForWorkspaceContext(context, options.config));
    } catch (error) {
      return sendWorkspaceRequestError(reply, error, 400);
    }
  });

  app.put<{ Params: { projectId: string; workspaceId: string }; Body: Buffer; Querystring: { path?: string; createDirs?: string; overwrite?: string } }>(`${prefix}/projects/:projectId/workspaces/:workspaceId/file`, async (request, reply) => {
    try {
      const context = await resolveWorkspaceContext(projects, workspaces, request.params.projectId, request.params.workspaceId);
      const writeOptions: WriteWorkspaceFileOptions = {
        createDirs: request.query.createDirs !== "false",
        overwrite: request.query.overwrite !== "false",
      };
      return await writeWorkspaceFile(context.root, request.query.path, request.body, writeOptions);
    } catch (error) {
      return sendWorkspaceRequestError(reply, error, 400);
    }
  });

  app.delete<{ Params: { projectId: string; workspaceId: string }; Querystring: { path?: string } }>(`${prefix}/projects/:projectId/workspaces/:workspaceId/file`, async (request, reply) => {
    try {
      const context = await resolveWorkspaceContext(projects, workspaces, request.params.projectId, request.params.workspaceId);
      return await deleteWorkspaceFile(context.root, request.query.path);
    } catch (error) {
      return sendWorkspaceRequestError(reply, error, 400);
    }
  });

  app.delete<{ Params: { projectId: string; workspaceId: string }; Querystring: { path?: string; recursive?: string } }>(`${prefix}/projects/:projectId/workspaces/:workspaceId/directory`, async (request, reply) => {
    try {
      const context = await resolveWorkspaceContext(projects, workspaces, request.params.projectId, request.params.workspaceId);
      const { path, recursive } = request.query;
      if (recursive !== undefined && recursive !== "true" && recursive !== "false") throw new Error("recursive must be true or false");
      return await deleteWorkspaceDirectory(context.root, path, { recursive: recursive === "true" });
    } catch (error) {
      return sendWorkspaceRequestError(reply, error, 400);
    }
  });

  app.post<{ Params: { projectId: string; workspaceId: string }; Querystring: { fromPath?: string; toPath?: string; createDirs?: string; overwrite?: string } }>(`${prefix}/projects/:projectId/workspaces/:workspaceId/file/move`, async (request, reply) => {
    try {
      const context = await resolveWorkspaceContext(projects, workspaces, request.params.projectId, request.params.workspaceId);
      return await moveWorkspaceFile(context.root, request.query.fromPath, request.query.toPath, {
        createDirs: request.query.createDirs !== "false",
        overwrite: request.query.overwrite === "true",
      });
    } catch (error) {
      return sendWorkspaceRequestError(reply, error, 400);
    }
  });

  app.post<{ Params: { projectId: string; workspaceId: string }; Querystring: { fromPath?: string; toPath?: string } }>(`${prefix}/projects/:projectId/workspaces/:workspaceId/directory/move`, async (request, reply) => {
    try {
      const context = await resolveWorkspaceContext(projects, workspaces, request.params.projectId, request.params.workspaceId);
      return await moveWorkspaceDirectory(context.root, request.query.fromPath, request.query.toPath);
    } catch (error) {
      return sendWorkspaceRequestError(reply, error, 400);
    }
  });

  app.route<{ Params: { projectId: string; workspaceId: string }; Querystring: { path?: string; download?: string; showImage?: string } }>({
    method: ["GET", "HEAD"],
    url: `${prefix}/projects/:projectId/workspaces/:workspaceId/file/preview`,
    // Fastify's generated HEAD handler replaces Content-Length with the empty
    // body's length. An explicit HEAD route keeps validated representation metadata.
    exposeHeadRoute: false,
    compress: false,
    handler: async (request, reply) => {
      try {
        const context = await resolveWorkspaceContext(projects, workspaces, request.params.projectId, request.params.workspaceId);
        const download = request.query.download === "1" || request.query.download === "true";
        const head = request.method === "HEAD";
        const preview = await readWorkspaceFilePreview(context.root, request.query.path, await pathAccessForWorkspaceContext(context, options.config), {
          download,
          head,
          ...(request.headers.range === undefined ? {} : { range: request.headers.range }),
          explicitlyRequestedImage: request.query.showImage === "1",
        });
        if (preview.acceptRanges !== undefined) reply.header("Accept-Ranges", preview.acceptRanges);
        if (preview.contentRange !== undefined) reply.header("Content-Range", preview.contentRange);
        if (preview.statusCode === 416) {
          applyWorkspaceFilePreviewErrorResponsePolicy(reply);
          return await reply.code(416).header("Content-Length", "0").send();
        }
        const policy = workspaceFilePreviewResponsePolicy(preview.path, { download });
        return await applyWorkspaceFilePreviewResponsePolicy(reply, policy)
          .code(preview.statusCode ?? 200)
          .header("Cache-Control", "private, max-age=3600")
          .header("Content-Length", String(preview.size))
          .header("Last-Modified", new Date(preview.modifiedAt).toUTCString())
          .send(head ? undefined : preview.body);
      } catch (error) {
        applyWorkspaceFilePreviewErrorResponsePolicy(reply);
        return sendWorkspaceRequestError(reply, error, 400);
      }
    },
  });

  app.get<{ Params: { projectId: string; workspaceId: string }; Querystring: { q?: string; kind?: "tracked" | "untracked" | "other"; mode?: "file" | "path"; scope?: "tracked" | "all" } }>(`${prefix}/projects/:projectId/workspaces/:workspaceId/files`, async (request, reply) => {
    try {
      const context = await resolveWorkspaceContext(projects, workspaces, request.params.projectId, request.params.workspaceId);
      const query = request.query.q ?? "";
      const pathAccess = isAbsoluteishFileSuggestionQuery(query) ? await pathAccessForWorkspaceContext(context, options.config) : undefined;
      if (request.query.mode === "path") return await listPathSuggestions(context.root, query, pathAccess);
      return await listFileSuggestions(context.root, query, { kind: request.query.kind, scope: request.query.scope, pathAccess });
    } catch (error) {
      return sendWorkspaceRequestError(reply, error, 400);
    }
  });
}

function registerWorkspaceFileContentParsers(app: FastifyInstance): void {
  // Fastify's default parser only handles JSON; workspace file writes need to
  // accept text and arbitrary binary payloads. This route module is registered
  // for both local aliases, so parser registration must tolerate repeats.
  try { app.addContentTypeParser("text/plain", { parseAs: "string" }, (_request, body, done) => { done(null, Buffer.from(body)); }); } catch { /* already registered */ }
  try { app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => { done(null, body); }); } catch { /* already registered */ }
  try { app.addContentTypeParser(/^([a-z]+\/[a-z0-9.+-]+)$/u, { parseAs: "buffer" }, (_request, body, done) => { done(null, body); }); } catch { /* already registered */ }
}
