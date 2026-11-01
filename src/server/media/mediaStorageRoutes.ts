import type { FastifyInstance, FastifyReply } from "fastify";
import type { MediaStorageDiagnostics, MediaStorageGcResult } from "../../shared/apiTypes.js";

export interface MediaStorageLifecycle {
  inspect(): Promise<MediaStorageDiagnostics>;
  previewGc(): Promise<MediaStorageGcResult>;
  sweepGc(): Promise<MediaStorageGcResult>;
}

export function registerMediaStorageRoutes(app: FastifyInstance, lifecycle: MediaStorageLifecycle): void {
  app.get("/media/storage", (_request, reply) => runLifecycle(reply, () => lifecycle.inspect()));
  app.post("/media/gc/preview", (_request, reply) => runLifecycle(reply, () => lifecycle.previewGc()));
  app.post("/media/gc/sweep", (_request, reply) => runLifecycle(reply, () => lifecycle.sweepGc()));
}

async function runLifecycle<T>(reply: FastifyReply, operation: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await operation();
  } catch (error) {
    reply.log.error({ err: error }, "media storage lifecycle request failed");
    return reply.code(500).send({ error: "Media storage lifecycle unavailable" });
  }
}
