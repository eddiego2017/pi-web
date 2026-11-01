import { createReadStream } from "node:fs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { mediaRefFromSha256 } from "../../shared/mediaReferences.js";
import { firstHeaderValue, parseSingleByteRange, type HttpByteRange } from "../httpByteRange.js";
import { MediaNotFoundError, type LocalCasMediaStore, type ResolvedMedia } from "./localCasMediaStore.js";

const MEDIA_CACHE_CONTROL = "private, max-age=31536000, immutable";
const MEDIA_CONTENT_SECURITY_POLICY = "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self'; style-src 'unsafe-inline'";

export type LocalMediaResolver = Pick<LocalCasMediaStore, "resolveMedia">;

export function registerMediaRoutes(app: FastifyInstance, mediaStore: LocalMediaResolver, prefix = "/api"): void {
  const url = `${prefix}/media/blobs/:sha256`;
  const route = (headOnly: boolean) => async (request: FastifyRequest<{ Params: { sha256: string } }>, reply: FastifyReply) => {
    try {
      const media = await mediaStore.resolveMedia(mediaRefFromSha256(request.params.sha256));
      const { range, unsatisfiable } = parseSingleByteRange(firstHeaderValue(request.headers.range), media.size);
      applyMediaHeaders(reply, media);
      if (unsatisfiable) {
        return await reply
          .code(416)
          .header("Content-Range", `bytes */${String(media.size)}`)
          .header("Content-Length", "0")
          .send();
      }
      if (range === undefined) {
        reply.header("Content-Length", String(media.size));
        return headOnly ? await reply.send() : await reply.send(createReadStream(media.path));
      }
      reply
        .code(206)
        .header("Content-Range", `bytes ${String(range.start)}-${String(range.end)}/${String(media.size)}`)
        .header("Content-Length", String(rangeLength(range)));
      return headOnly ? await reply.send() : await reply.send(createReadStream(media.path, range));
    } catch (error) {
      if (error instanceof MediaNotFoundError || isInvalidDigestError(error)) {
        return reply.code(404).send({ error: "Media blob not found" });
      }
      request.log.error({ err: error, sha256: request.params.sha256 }, "failed to serve media blob");
      return reply.code(500).send({ error: "Media blob unavailable" });
    }
  };

  app.head<{ Params: { sha256: string } }>(url, { compress: false }, route(true));
  app.get<{ Params: { sha256: string } }>(url, { compress: false, exposeHeadRoute: false }, route(false));
}

function applyMediaHeaders(reply: FastifyReply, media: ResolvedMedia): void {
  void reply
    .type(media.mimeType)
    .header("Accept-Ranges", "bytes")
    .header("Cache-Control", MEDIA_CACHE_CONTROL)
    .header("Content-Security-Policy", MEDIA_CONTENT_SECURITY_POLICY)
    .header("ETag", `"sha256-${media.sha256}"`)
    .header("X-Content-Type-Options", "nosniff");
}

function rangeLength(range: HttpByteRange): number {
  return range.end - range.start + 1;
}

function isInvalidDigestError(error: unknown): boolean {
  return error instanceof Error && error.message === "Invalid media SHA-256 digest";
}
