import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { MAX_AUDIO_PREVIEW_BYTES, MAX_INLINE_PREVIEW_BYTES } from "../shared/workspaceFiles.js";
import { appTestContext, fakeRemoteClient, registerAppTestHooks } from "./app.testSupport.js";
import { RemoteMachineRequestError, type MachineClient } from "./machines/machineClient.js";
import { workspaceFilePreviewErrorResponsePolicy, workspaceFilePreviewResponsePolicy } from "./workspaces/filePreviewResponsePolicy.js";

registerAppTestHooks();

async function remotePreviewUrl(): Promise<string> {
  const added = await appTestContext.app.inject({ method: "POST", url: "/api/machines", payload: { name: "Remote", baseUrl: "https://remote.example.test/" } });
  const remote = added.json<{ id: string }>();
  return `/api/machines/${remote.id}/projects/p1/workspaces/w1/file/preview?path=clip.mp3`;
}

describe("federated workspace audio compatibility", () => {
  it("preserves GET/HEAD full, partial, and 416 metadata while enforcing local security policy", async () => {
    const url = await remotePreviewUrl();
    const request = vi.fn<MachineClient["request"]>((method, _path, _body, options) => {
      const range = options?.range;
      const statusCode = range === "bytes=99-" ? 416 : range === undefined ? 200 : 206;
      const body = statusCode === 416 || method === "HEAD" ? "" : statusCode === 206 ? "2345" : "0123456789";
      return Promise.resolve({
        statusCode,
        headers: {
          "content-type": "text/html",
          "content-disposition": "attachment; filename=active.html",
          "content-security-policy": "default-src * 'unsafe-inline'",
          "x-content-type-options": "sniff",
          "content-length": statusCode === 416 ? "0" : statusCode === 206 ? "4" : "10",
          "accept-ranges": "bytes",
          ...(statusCode === 200 ? {} : { "content-range": statusCode === 416 ? "bytes */10" : "bytes 2-5/10" }),
          "set-cookie": "must-not-cross=1",
        },
        ...(method === "HEAD" ? {} : { body: Readable.from([body]) }),
      });
    });
    appTestContext.remoteClient = fakeRemoteClient({ request });
    for (const method of ["GET", "HEAD"] as const) {
      for (const fixture of [{ range: undefined, status: 200, body: "0123456789", contentRange: undefined }, { range: "bytes=2-5", status: 206, body: "2345", contentRange: "bytes 2-5/10" }, { range: "bytes=99-", status: 416, body: "", contentRange: "bytes */10" }]) {
        const response = await appTestContext.app.inject({ method, url, ...(fixture.range === undefined ? {} : { headers: { range: fixture.range } }) });
        const policy = fixture.status === 416 ? workspaceFilePreviewErrorResponsePolicy() : workspaceFilePreviewResponsePolicy("clip.mp3");
        expect(response.statusCode).toBe(fixture.status);
        expect(response.body).toBe(method === "HEAD" ? "" : fixture.body);
        expect(response.headers["content-length"]).toBe(String(fixture.body.length));
        expect(response.headers["content-range"]).toBe(fixture.contentRange);
        expect(response.headers["accept-ranges"]).toBe("bytes");
        expect(response.headers["content-type"]).toBe(policy.contentType);
        expect(response.headers["content-disposition"]).toBe(policy.contentDisposition);
        expect(response.headers["content-security-policy"]).toBe(policy.contentSecurityPolicy);
        expect(response.headers["x-content-type-options"]).toBe("nosniff");
        expect(response.headers["set-cookie"]).toBeUndefined();
        const expectedSignal: unknown = expect.any(AbortSignal);
        expect(request).toHaveBeenLastCalledWith(method, "/api/projects/p1/workspaces/w1/file/preview?path=clip.mp3", undefined, expect.objectContaining({ signal: expectedSignal, acceptEncoding: "identity", ...(fixture.range === undefined ? {} : { range: fixture.range }) }));
      }
    }
  });

  it("validates suffix, open-ended, clamped, ignored multipart, and empty representation responses", async () => {
    const url = await remotePreviewUrl();
    const fixtures = [
      { range: "bytes=-3", statusCode: 206, body: "789", contentRange: "bytes 7-9/10" },
      { range: "bytes=6-", statusCode: 206, body: "6789", contentRange: "bytes 6-9/10" },
      { range: "bytes=8-99", statusCode: 206, body: "89", contentRange: "bytes 8-9/10" },
      { range: "bytes=0-1,4-5", statusCode: 200, body: "0123456789", contentRange: undefined },
      { range: "bytes=-1", statusCode: 416, body: "", contentRange: "bytes */0" },
      { range: undefined, statusCode: 200, body: "", contentRange: undefined },
    ];
    const request = vi.fn<MachineClient["request"]>();
    appTestContext.remoteClient = fakeRemoteClient({ request });
    for (const method of ["GET", "HEAD"] as const) {
      for (const fixture of fixtures) {
        request.mockResolvedValueOnce({
          statusCode: fixture.statusCode,
          headers: {
            "content-length": String(fixture.body.length),
            "accept-ranges": "bytes",
            ...(fixture.contentRange === undefined ? {} : { "content-range": fixture.contentRange }),
          },
          ...(method === "HEAD" ? {} : { body: Readable.from([fixture.body]) }),
        });
        const response = await appTestContext.app.inject({ method, url, ...(fixture.range === undefined ? {} : { headers: { range: fixture.range } }) });
        expect(response.statusCode).toBe(fixture.statusCode);
        expect(response.body).toBe(method === "HEAD" ? "" : fixture.body);
        expect(response.headers["content-length"]).toBe(String(fixture.body.length));
        expect(response.headers["content-range"]).toBe(fixture.contentRange);
      }
    }
  });

  it("keeps audio above 10 MB working but bounds remote audio at 50 MB", async () => {
    const url = await remotePreviewUrl();
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    const body = (size: number): Readable => Readable.from((function* () {
      for (let offset = 0; offset < size; offset += chunk.byteLength) yield chunk.subarray(0, Math.min(chunk.byteLength, size - offset));
    })());
    const request = vi.fn<MachineClient["request"]>()
      .mockResolvedValueOnce({ statusCode: 200, headers: { "content-length": "1" }, body: body(MAX_INLINE_PREVIEW_BYTES + 1) })
      .mockResolvedValueOnce({ statusCode: 200, headers: { "content-length": "1" }, body: body(MAX_AUDIO_PREVIEW_BYTES + 1) });
    appTestContext.remoteClient = fakeRemoteClient({ request });
    const allowed = await appTestContext.app.inject({ url });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.rawPayload.byteLength).toBe(MAX_INLINE_PREVIEW_BYTES + 1);
    expect(allowed.headers["content-length"]).toBe(String(MAX_INLINE_PREVIEW_BYTES + 1));
    const rejected = await appTestContext.app.inject({ url });
    expect(rejected.statusCode).toBe(502);
    expect(rejected.json<{ detail: string }>().detail).toContain(`${String(MAX_AUDIO_PREVIEW_BYTES)} byte limit`);
    expect(rejected.headers["content-security-policy"]).toBe(workspaceFilePreviewErrorResponsePolicy().contentSecurityPolicy);
    expect(rejected.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("rejects invalid partial-response framing and oversized range totals", async () => {
    const url = await remotePreviewUrl();
    const request = vi.fn<MachineClient["request"]>();
    appTestContext.remoteClient = fakeRemoteClient({ request });
    for (const contentRange of [undefined, "bytes 2-5/10", "bytes 5-2/10", `bytes 0-1/${String(MAX_AUDIO_PREVIEW_BYTES + 1)}`]) {
      request.mockResolvedValueOnce({ statusCode: 206, headers: { ...(contentRange === undefined ? {} : { "content-range": contentRange }) }, body: Readable.from(["12"]) });
      const response = await appTestContext.app.inject({ url, headers: { range: "bytes=2-5" } });
      expect(response.statusCode).toBe(502);
      expect(response.json<{ detail: string }>().detail).toContain("invalid audio byte range");
      expect(response.headers["content-range"]).toBeUndefined();
    }
  });

  it("rejects unsolicited or mismatched 206 responses and false or nonempty 416 responses", async () => {
    const url = await remotePreviewUrl();
    const request = vi.fn<MachineClient["request"]>();
    appTestContext.remoteClient = fakeRemoteClient({ request });
    for (const fixture of [
      { range: undefined, statusCode: 206, contentRange: "bytes 2-5/10", body: "2345" },
      { range: "bytes=0-1,4-5", statusCode: 206, contentRange: "bytes 2-5/10", body: "2345" },
      { range: "bytes=2-5", statusCode: 206, contentRange: "bytes 3-6/10", body: "3456" },
      { range: "bytes=-3", statusCode: 206, contentRange: "bytes 6-9/10", body: "6789" },
      { range: "bytes=0-1,4-5", statusCode: 416, contentRange: "bytes */10", body: "" },
      { range: "bytes=2-5", statusCode: 416, contentRange: "bytes */10", body: "" },
      { range: "bytes=99-", statusCode: 416, contentRange: "bytes */10", body: "unexpected" },
    ]) {
      request.mockResolvedValueOnce({ statusCode: fixture.statusCode, headers: { "content-range": fixture.contentRange, "content-length": String(fixture.body.length) }, body: Readable.from([fixture.body]) });
      const response = await appTestContext.app.inject({ url, ...(fixture.range === undefined ? {} : { headers: { range: fixture.range } }) });
      expect(response.statusCode).toBe(502);
      expect(response.headers["content-range"]).toBeUndefined();
      expect(response.headers["content-security-policy"]).toBe(workspaceFilePreviewErrorResponsePolicy().contentSecurityPolicy);
    }
  });

  it("validates remote HEAD lengths and unsatisfiable-range totals without fetching bytes", async () => {
    const url = await remotePreviewUrl();
    const request = vi.fn<MachineClient["request"]>();
    appTestContext.remoteClient = fakeRemoteClient({ request });
    for (const headers of [{}, { "content-length": "-1" }, { "content-length": String(MAX_AUDIO_PREVIEW_BYTES + 1) }]) {
      request.mockResolvedValueOnce({ statusCode: 200, headers });
      const response = await appTestContext.app.inject({ method: "HEAD", url });
      expect(response.statusCode).toBe(502);
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
    }
    for (const headers of [{ "content-range": "bytes 2-5/10", "content-length": "3" }, { "content-range": "bytes 0-3/10", "content-length": "4" }]) {
      request.mockResolvedValueOnce({ statusCode: 206, headers });
      const response = await appTestContext.app.inject({ method: "HEAD", url, headers: { range: "bytes=2-5" } });
      expect(response.statusCode).toBe(502);
      expect(response.headers["content-range"]).toBeUndefined();
    }
    for (const contentRange of ["bytes */unknown", `bytes */${String(MAX_AUDIO_PREVIEW_BYTES + 1)}`]) {
      request.mockResolvedValueOnce({ statusCode: 416, headers: { "content-range": contentRange } });
      const response = await appTestContext.app.inject({ url, headers: { range: "bytes=99-" } });
      expect(response.statusCode).toBe(502);
      expect(response.headers["content-range"]).toBeUndefined();
    }
  });

  it("supplies zero-length framing for a validated 416 when upstream omits Content-Length", async () => {
    const url = await remotePreviewUrl();
    const request = vi.fn<MachineClient["request"]>(() => Promise.resolve({ statusCode: 416, headers: { "content-range": "bytes */10" } }));
    appTestContext.remoteClient = fakeRemoteClient({ request });
    for (const method of ["GET", "HEAD"] as const) {
      const response = await appTestContext.app.inject({ method, url, headers: { range: "bytes=99-" } });
      expect(response.statusCode).toBe(416);
      expect(response.headers["content-range"]).toBe("bytes */10");
      expect(response.headers["content-length"]).toBe("0");
      expect(response.body).toBe("");
    }
  });

  it("disposes an unexpected HEAD body without reading it or replacing the representation length", async () => {
    const url = await remotePreviewUrl();
    const read = vi.fn();
    const upstream = new Readable({ read });
    appTestContext.remoteClient = fakeRemoteClient({ request: vi.fn<MachineClient["request"]>(() => Promise.resolve({ statusCode: 200, headers: { "content-length": "10" }, body: upstream })) });
    const response = await appTestContext.app.inject({ method: "HEAD", url });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("");
    expect(response.headers["content-length"]).toBe("10");
    expect(upstream.destroyed).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  it("strips unvalidated range metadata from full audio, errors, and non-audio previews", async () => {
    const url = await remotePreviewUrl();
    const request = vi.fn<MachineClient["request"]>();
    appTestContext.remoteClient = fakeRemoteClient({ request });
    for (const fixture of [
      { url, statusCode: 200, acceptRanges: "items" },
      { url, statusCode: 404, acceptRanges: "bytes" },
      { url: url.replace("clip.mp3", "diagram.svg"), statusCode: 200, acceptRanges: "bytes" },
    ]) {
      request.mockResolvedValueOnce({ statusCode: fixture.statusCode, headers: { "content-range": "bytes 0-1/10", "accept-ranges": fixture.acceptRanges }, body: Readable.from(["payload"]) });
      const response = await appTestContext.app.inject({ url: fixture.url });
      expect(response.statusCode).toBe(fixture.statusCode);
      expect(response.headers["content-range"]).toBeUndefined();
      expect(response.headers["accept-ranges"]).toBeUndefined();
    }
  });

  it("keeps exact preview GET and HEAD framing under browser compression negotiation", async () => {
    const url = (await remotePreviewUrl()).replace("clip.mp3", "diagram.svg");
    const bytes = Buffer.from(`<svg>${"x".repeat(4096)}</svg>`);
    const request = vi.fn<MachineClient["request"]>((method) => Promise.resolve({ statusCode: 200, headers: { "content-type": "image/svg+xml", "content-length": String(bytes.byteLength) }, ...(method === "HEAD" ? {} : { body: Readable.from([bytes]) }) }));
    appTestContext.remoteClient = fakeRemoteClient({ request });
    for (const method of ["GET", "HEAD"] as const) {
      const response = await appTestContext.app.inject({ method, url, headers: { "accept-encoding": "gzip" } });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-encoding"]).toBeUndefined();
      expect(response.headers["content-length"]).toBe(String(bytes.byteLength));
      expect(response.rawPayload).toEqual(method === "HEAD" ? Buffer.alloc(0) : bytes);
      expect(request.mock.lastCall?.[3]?.acceptEncoding).toBe("identity");
    }
  });

  it("does not grant image consent, range forwarding, or inline treatment to audio downloads", async () => {
    const url = await remotePreviewUrl();
    const request = vi.fn<MachineClient["request"]>(() => Promise.resolve({ statusCode: 200, headers: { "accept-ranges": "bytes", "content-range": "bytes 0-1/10" }, body: Readable.from(["0123456789"]) }));
    appTestContext.remoteClient = fakeRemoteClient({ request });
    for (const suffix of ["&showImage=1", "&showImage=1&download=1"]) {
      const denied = await appTestContext.app.inject({ url: url + suffix });
      expect(denied.statusCode).toBe(400);
    }
    expect(request).not.toHaveBeenCalled();
    const downloaded = await appTestContext.app.inject({ url: `${url}&download=1`, headers: { range: "bytes=0-1" } });
    const policy = workspaceFilePreviewResponsePolicy("clip.mp3", { download: true });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.body).toBe("0123456789");
    expect(downloaded.headers["content-type"]).toBe(policy.contentType);
    expect(downloaded.headers["content-disposition"]).toBe(policy.contentDisposition);
    expect(downloaded.headers["content-security-policy"]).toBe(policy.contentSecurityPolicy);
    expect(downloaded.headers["accept-ranges"]).toBeUndefined();
    expect(downloaded.headers["content-range"]).toBeUndefined();
    expect(request.mock.calls[0]?.[3]?.range).toBeUndefined();
  });

  it("releases a remote audio response when the browser disconnects", async () => {
    const url = await remotePreviewUrl();
    const upstream = new Readable({ read() { /* waits for cancellation */ } });
    upstream.push(Buffer.from("audio"));
    const request = vi.fn<MachineClient["request"]>(() => Promise.resolve({ statusCode: 200, headers: {}, body: upstream }));
    appTestContext.remoteClient = fakeRemoteClient({ request });
    const address = await appTestContext.app.listen({ port: 0, host: "127.0.0.1" });
    const controller = new AbortController();
    const pending = fetch(`${address}${url}`, { signal: controller.signal });
    await vi.waitFor(() => { expect(request).toHaveBeenCalled(); });
    controller.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => { expect(upstream.destroyed).toBe(true); });
  });

  it("hardens remote audio transport errors too", async () => {
    const url = await remotePreviewUrl();
    appTestContext.remoteClient = fakeRemoteClient({ request: vi.fn<MachineClient["request"]>(() => Promise.reject(new RemoteMachineRequestError("offline", 502))) });
    const response = await appTestContext.app.inject({ url });
    expect(response.statusCode).toBe(502);
    expect(response.headers["content-security-policy"]).toBe(workspaceFilePreviewErrorResponsePolicy().contentSecurityPolicy);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });
});
