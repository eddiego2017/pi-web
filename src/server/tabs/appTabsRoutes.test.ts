import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppTabDto, AppTabsReplaceResponse, AppTabsSnapshot, AppTabsUpdatedEvent } from "../../shared/apiTypes.js";
import { registerAppTabsRoutes, type AppTabsEventPublisher } from "./appTabsRoutes.js";
import { AppTabsStore } from "./appTabsStore.js";

let app: FastifyInstance;
let publisher: AppTabsEventPublisher;
let publishRealtime: ReturnType<typeof vi.fn<(event: AppTabsUpdatedEvent) => void>>;

beforeEach(async () => {
  app = Fastify({ logger: false });
  publishRealtime = vi.fn<(event: AppTabsUpdatedEvent) => void>();
  publisher = { publishRealtime };
  registerAppTabsRoutes(app, new AppTabsStore("daemon-a"), publisher, "/api");
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

describe("app tabs routes", () => {
  it("returns the current snapshot", async () => {
    const response = await app.inject({ method: "GET", url: "/api/tabs" });

    expect(response.statusCode).toBe(200);
    expect(response.json<AppTabsSnapshot>()).toEqual({ epoch: "daemon-a", revision: 0, tabs: [] });
  });

  it("replaces tabs and publishes the accepted revision", async () => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/tabs",
      payload: { baseEpoch: "daemon-a", baseRevision: 0, tabs: [appTab("tab-1")] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<AppTabsReplaceResponse>()).toEqual({
      accepted: true,
      epoch: "daemon-a",
      revision: 1,
      tabs: [appTab("tab-1")],
    });
    expect(publishRealtime).toHaveBeenCalledOnce();
    expect(publishRealtime.mock.calls).toEqual<[[AppTabsUpdatedEvent]]>([[{
      type: "tabs.updated",
      revision: 1,
    }]]);

    const snapshotResponse = await app.inject({ method: "GET", url: "/api/tabs" });
    expect(snapshotResponse.json<AppTabsSnapshot>()).toEqual({ epoch: "daemon-a", revision: 1, tabs: [appTab("tab-1")] });
  });

  it.each([
    { baseEpoch: "daemon-a", baseRevision: 0 },
    { baseEpoch: "retired-daemon", baseRevision: 1 },
  ])("returns the authoritative snapshot on conflict without publishing ($baseEpoch:$baseRevision)", async (base) => {
    await app.inject({
      method: "PUT",
      url: "/api/tabs",
      payload: { baseEpoch: "daemon-a", baseRevision: 0, tabs: [appTab("tab-1")] },
    });
    publishRealtime.mockClear();

    const response = await app.inject({
      method: "PUT",
      url: "/api/tabs",
      payload: { ...base, tabs: [appTab("stale-tab")] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<AppTabsReplaceResponse>()).toEqual({
      accepted: false,
      epoch: "daemon-a",
      revision: 1,
      tabs: [appTab("tab-1")],
    });
    expect(publishRealtime).not.toHaveBeenCalled();
  });

  it("rejects legacy epoch-less writes instead of accepting a coincidentally matching revision", async () => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/tabs",
      payload: { baseRevision: 0, tabs: [appTab("legacy")] },
    });

    expect(response.statusCode).toBe(400);
    expect(publishRealtime).not.toHaveBeenCalled();
    const snapshotResponse = await app.inject({ method: "GET", url: "/api/tabs" });
    expect(snapshotResponse.json<AppTabsSnapshot>()).toEqual({ epoch: "daemon-a", revision: 0, tabs: [] });
  });

  it("rejects malformed replacements without changing or publishing state", async () => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/tabs",
      payload: { baseEpoch: "daemon-a", baseRevision: 0, tabs: [{ ...appTab("tab-1"), navigation: null }] },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "Tab navigation must be an object" });
    expect(publishRealtime).not.toHaveBeenCalled();

    const snapshotResponse = await app.inject({ method: "GET", url: "/api/tabs" });
    expect(snapshotResponse.json<AppTabsSnapshot>()).toEqual({ epoch: "daemon-a", revision: 0, tabs: [] });
  });
});

function appTab(id: string): AppTabDto {
  return {
    id,
    machineId: "local",
    machineName: "Local machine",
    projectId: "project-1",
    projectName: "Project One",
    workspaceId: "workspace-1",
    workspaceLabel: "Main",
    workspacePath: "/repo",
    sessionId: "session-1",
    sessionName: "Shared tabs",
    navigation: {
      machineId: "local",
      projectId: "project-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      tool: "pi-web.files:workspace.files",
      view: "chat",
      surface: { contributionQuery: { "pi-web.files.workspace.files--file": "src/index.ts", "pi-web.terminal.workspace.terminal--terminal": "terminal-1" } },
    },
  };
}
