import { describe, expect, it } from "vitest";
import { initialAppState } from "../appState";
import { SessionController } from "./sessionController";
import { defaultApi, EmitSocket, emptyPage, FakeSocket, oldSession, runPendingAnimationFrames, status, workspace, type AppState, type SessionActivity, type SessionInfo, type SessionStatus } from "./sessionController.testSupport";

describe("SessionController live events", () => {
  it("notifies the host when the daemon scope revision changes", () => {
    const revisions: number[] = [];
    const controller = new SessionController(
      () => ({ ...initialAppState(), selectedSession: oldSession, sessions: [oldSession] }),
      () => undefined,
      () => undefined,
      undefined,
      { socket: new FakeSocket(), onModelScopeChanged: (revision) => { revisions.push(revision); } },
    );

    controller.applyGlobalEvent({ type: "models.changed", revision: 4 });

    expect(revisions).toEqual([4]);
  });

  it("coalesces rapid status updates into a single state write per frame", () => {
    const setStateCalls: Partial<AppState>[] = [];
    let state: AppState = { ...initialAppState(), selectedSession: oldSession, sessions: [oldSession] };
    const controller = new SessionController(
      () => state,
      (patch) => { setStateCalls.push(patch); state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { socket: new FakeSocket() },
    );

    controller.applyGlobalEvent({ type: "status.update", status: { ...status(oldSession.id), isStreaming: true, messageCount: 1 } });
    controller.applyGlobalEvent({ type: "status.update", status: { ...status(oldSession.id), isStreaming: true, messageCount: 2 } });
    controller.applyGlobalEvent({ type: "status.update", status: { ...status(oldSession.id), isStreaming: true, messageCount: 3 } });

    // Nothing applies until the frame is flushed; last-write-wins per session.
    expect(setStateCalls).toHaveLength(0);
    expect(state.sessionStatuses[oldSession.id]).toBeUndefined();

    runPendingAnimationFrames();

    expect(setStateCalls).toHaveLength(1);
    expect(state.sessionStatuses[oldSession.id]).toMatchObject({ sessionId: oldSession.id, messageCount: 3 });
    expect(state.status?.messageCount).toBe(3);
  });

  it("ignores repeated status and timestamp-only activity updates after they are applied", () => {
    const setStateCalls: Partial<AppState>[] = [];
    const firstStatus = { ...status(oldSession.id), isStreaming: true };
    const firstActivity: SessionActivity = {
      sessionId: oldSession.id, phase: "active", label: "receiving response", at: "t1",
      runtimePresentation: { kind: "receivingResponse" },
      startupPresentation: { intent: "open", stage: "runtime", catalogRefreshing: false },
    };
    let state: AppState = { ...initialAppState(), selectedSession: oldSession, sessions: [oldSession] };
    const controller = new SessionController(
      () => state,
      (patch) => { setStateCalls.push(patch); state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { socket: new FakeSocket() },
    );

    controller.applyGlobalEvent({ type: "activity.update", activity: firstActivity });
    controller.applyGlobalEvent({ type: "status.update", status: firstStatus });
    controller.flushPendingUpdates();
    setStateCalls.length = 0;

    controller.applyGlobalEvent({ type: "activity.update", activity: {
      ...firstActivity, at: "t2", runtimePresentation: { kind: "receivingResponse" },
      startupPresentation: { intent: "open", stage: "runtime", catalogRefreshing: false },
    } });
    controller.applyGlobalEvent({ type: "status.update", status: { ...firstStatus, queuedMessages: [], tokens: { ...firstStatus.tokens } } });
    runPendingAnimationFrames();

    expect(setStateCalls).toHaveLength(0);
    expect(state.sessionActivities[oldSession.id]).toBe(firstActivity);
    expect(state.sessionStatuses[oldSession.id]).toBe(firstStatus);
  });

  it.each<Partial<SessionStatus>>([
    { recentlyActiveElsewhere: true },
    { queueMessageActionsUnavailable: "queue unavailable" },
    { suggestedInput: "tree draft" },
    { queuedMessages: [{ kind: "followUp", text: "same text", hasAttachments: false, attachmentCount: 1 }] },
    { queuedMessages: [{ kind: "followUp", text: "same text", hasAttachments: true, attachmentCount: 2 }] },
  ])("retains changes to current status metadata: %j", (change) => {
    const firstStatus: SessionStatus = {
      ...status(oldSession.id), isStreaming: true,
      queuedMessages: [{ kind: "followUp", text: "same text", hasAttachments: true, attachmentCount: 1 }],
    };
    let state: AppState = {
      ...initialAppState(), selectedSession: oldSession, sessions: [oldSession],
      status: firstStatus, sessionStatuses: { [oldSession.id]: firstStatus },
    };
    const controller = new SessionController(
      () => state, (patch) => { state = { ...state, ...patch }; }, () => undefined,
      undefined, { socket: new FakeSocket() },
    );
    const next = { ...firstStatus, ...change };

    controller.applyGlobalEvent({ type: "status.update", status: next });
    controller.flushPendingUpdates();

    expect(state.status).toBe(next);
    expect(state.sessionStatuses[oldSession.id]).toBe(next);
  });

  it.each<Partial<SessionActivity>>([
    { startup: true },
    { runtimePresentation: { kind: "model", value: "model-2" } },
    { startupPresentation: { intent: "open", stage: "extensions", catalogRefreshing: false } },
    { startupPresentation: { intent: "open", stage: "runtime", catalogRefreshing: true } },
  ])("retains structured activity changes with the same raw label: %j", (change) => {
    const firstActivity: SessionActivity = {
      sessionId: oldSession.id, phase: "active", label: "same fallback", at: "t1",
      runtimePresentation: { kind: "model", value: "model-1" },
      startupPresentation: { intent: "open", stage: "runtime", catalogRefreshing: false },
    };
    let state: AppState = {
      ...initialAppState(), selectedSession: oldSession, sessions: [oldSession],
      activity: firstActivity, sessionActivities: { [oldSession.id]: firstActivity },
    };
    const controller = new SessionController(
      () => state, (patch) => { state = { ...state, ...patch }; }, () => undefined,
      undefined, { socket: new FakeSocket() },
    );
    const next = { ...firstActivity, ...change, at: "t2" };

    controller.applyGlobalEvent({ type: "activity.update", activity: next });
    controller.flushPendingUpdates();

    expect(state.activity).toBe(next);
    expect(state.sessionActivities[oldSession.id]).toBe(next);
  });

  it("restores selected activity even when its cached per-session value is unchanged", () => {
    const activity: SessionActivity = { sessionId: oldSession.id, phase: "active", label: "running tool", at: "t1" };
    let state: AppState = {
      ...initialAppState(), selectedSession: oldSession, sessions: [oldSession],
      sessionActivities: { [oldSession.id]: activity },
    };
    const cachedActivities = state.sessionActivities;
    const controller = new SessionController(
      () => state, (patch) => { state = { ...state, ...patch }; }, () => undefined,
      undefined, { socket: new FakeSocket() },
    );

    controller.applyGlobalEvent({ type: "activity.update", activity });
    controller.flushPendingUpdates();

    expect(state.activity).toBe(activity);
    expect(state.sessionActivities).toBe(cachedActivities);
  });

  it("reconciles selected status, dialogs and message counts even when the cached status is unchanged", () => {
    const cached = { ...status(oldSession.id), messageCount: 3 };
    let state: AppState = {
      ...initialAppState(), selectedSession: oldSession, sessions: [oldSession],
      sessionStatuses: { [oldSession.id]: cached },
      pendingDialogs: [{ dialogId: "stale", kind: "confirm", title: "Confirm", askedAt: "t1", runScoped: true }],
    };
    const cachedStatuses = state.sessionStatuses;
    const controller = new SessionController(
      () => state, (patch) => { state = { ...state, ...patch }; }, () => undefined,
      undefined, { socket: new FakeSocket() },
    );

    controller.applyGlobalEvent({ type: "status.update", status: { ...cached } });
    controller.flushPendingUpdates();

    expect(state.status).toEqual(cached);
    expect(state.sessionStatuses).toBe(cachedStatuses);
    expect(state.pendingDialogs).toEqual([]);
    expect(state.selectedSession?.messageCount).toBe(3);
    expect(state.sessions[0]?.messageCount).toBe(3);
  });

  it("lets a repeated idle status clear activity queued in the same frame", () => {
    const idle = status(oldSession.id);
    let state: AppState = {
      ...initialAppState(), selectedSession: oldSession, sessions: [oldSession],
      status: idle, sessionStatuses: { [oldSession.id]: idle },
    };
    const controller = new SessionController(
      () => state, (patch) => { state = { ...state, ...patch }; }, () => undefined,
      undefined, { socket: new FakeSocket() },
    );

    controller.applyGlobalEvent({ type: "activity.update", activity: { sessionId: oldSession.id, phase: "active", label: "running tool", at: "t1" } });
    controller.applyGlobalEvent({ type: "status.update", status: { ...idle } });
    controller.flushPendingUpdates();

    expect(state.activity).toBeUndefined();
    expect(state.sessionActivities[oldSession.id]).toBeUndefined();
  });

  it("keeps the last buffered value even when it returns to the committed status and activity", () => {
    const committedStatus = { ...status(oldSession.id), isStreaming: true };
    const committedActivity: SessionActivity = { sessionId: oldSession.id, phase: "active", label: "receiving response", at: "t1" };
    const committed: AppState = {
      ...initialAppState(), selectedSession: oldSession, sessions: [oldSession],
      status: committedStatus, sessionStatuses: { [oldSession.id]: committedStatus },
      activity: committedActivity, sessionActivities: { [oldSession.id]: committedActivity },
    };
    let state = committed;
    const controller = new SessionController(
      () => state, (patch) => { state = { ...state, ...patch }; }, () => undefined,
      undefined, { socket: new FakeSocket() },
    );

    controller.applyGlobalEvent({ type: "status.update", status: { ...committedStatus, cost: 1 } });
    controller.applyGlobalEvent({ type: "status.update", status: { ...committedStatus } });
    controller.applyGlobalEvent({ type: "activity.update", activity: { ...committedActivity, label: "running tool" } });
    controller.applyGlobalEvent({ type: "activity.update", activity: { ...committedActivity, at: "t2" } });
    runPendingAnimationFrames();

    expect(state).toBe(committed);
  });

  it("applies activity changes that affect the UI", () => {
    const setStateCalls: Partial<AppState>[] = [];
    const firstActivity: SessionActivity = { sessionId: oldSession.id, phase: "active", label: "receiving response", at: "t1" };
    let state: AppState = {
      ...initialAppState(),
      selectedSession: oldSession,
      sessions: [oldSession],
      activity: firstActivity,
      sessionActivities: { [oldSession.id]: firstActivity },
    };
    const controller = new SessionController(
      () => state,
      (patch) => { setStateCalls.push(patch); state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { socket: new FakeSocket() },
    );

    controller.applyGlobalEvent({ type: "activity.update", activity: { ...firstActivity, label: "running tool", detail: "read", at: "t2" } });
    controller.flushPendingUpdates();

    expect(setStateCalls).toHaveLength(1);
    expect(state.activity).toMatchObject({ label: "running tool", detail: "read", at: "t2" });
  });

  it("applies the latest activity per session on flush", () => {
    const setStateCalls: Partial<AppState>[] = [];
    let state: AppState = { ...initialAppState(), selectedSession: oldSession, sessions: [oldSession] };
    const controller = new SessionController(
      () => state,
      (patch) => { setStateCalls.push(patch); state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { socket: new FakeSocket() },
    );

    controller.applyGlobalEvent({ type: "activity.update", activity: { sessionId: oldSession.id, phase: "active", label: "running tool", at: "t1" } });
    controller.applyGlobalEvent({ type: "activity.update", activity: { sessionId: oldSession.id, phase: "idle", label: "idle", at: "t2" } });

    expect(setStateCalls).toHaveLength(0);

    controller.flushPendingUpdates();

    expect(state.sessionActivities[oldSession.id]).toMatchObject({ phase: "idle", label: "idle" });
    expect(state.activity?.phase).toBe("idle");
  });

  it("coalesces status updates delivered over the per-session socket until the frame is flushed", async () => {
    const socket = new EmitSocket();
    let state: AppState = { ...initialAppState(), selectedWorkspace: workspace, selectedSession: oldSession, sessions: [oldSession] };
    const api: typeof defaultApi = {
      ...defaultApi,
      transcriptSnapshot: () => Promise.resolve({ page: emptyPage, status: status(oldSession.id), seq: 0, tools: [], partial: null }),
    };
    const controller = new SessionController(
      () => state,
      (patch) => { state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { api, socket },
    );
    await controller.selectSession(oldSession, { updateUrl: false });

    socket.emit({ type: "status.update", status: { ...status(oldSession.id), isStreaming: true, messageCount: 7 } });
    socket.emit({ type: "status.update", status: { ...status(oldSession.id), isStreaming: true, messageCount: 8 } });

    // Buffered, not applied synchronously.
    expect(state.sessionStatuses[oldSession.id]?.messageCount).toBeUndefined();

    controller.flushPendingUpdates();

    expect(state.sessionStatuses[oldSession.id]?.messageCount).toBe(8);
    expect(state.status?.messageCount).toBe(8);
  });

  it("clears stale active activity when an idle status arrives", () => {
    const activeActivity: SessionActivity = { sessionId: oldSession.id, phase: "active", label: "running tool", at: "2026-05-15T00:00:00.000Z" };
    let state: AppState = {
      ...initialAppState(),
      selectedSession: oldSession,
      sessions: [oldSession],
      activity: activeActivity,
      sessionActivities: { [oldSession.id]: activeActivity },
    };
    const controller = new SessionController(
      () => state,
      (patch) => { state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { socket: new FakeSocket() },
    );

    controller.applyGlobalEvent({ type: "status.update", status: status(oldSession.id) });
    controller.flushPendingUpdates();

    expect(state.activity).toBeUndefined();
    expect(state.sessionActivities[oldSession.id]).toBeUndefined();
    expect(state.sessionStatuses[oldSession.id]).toMatchObject({ sessionId: oldSession.id, isStreaming: false });
  });

  it("updates visible session message counts from live status events", () => {
    let state: AppState = {
      ...initialAppState(),
      selectedSession: oldSession,
      sessions: [oldSession],
    };
    const controller = new SessionController(
      () => state,
      (patch) => { state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { socket: new FakeSocket() },
    );

    controller.applyGlobalEvent({ type: "status.update", status: { ...status(oldSession.id), messageCount: 3 } });
    controller.flushPendingUpdates();

    expect(state.sessions[0]?.messageCount).toBe(3);
    expect(state.selectedSession?.messageCount).toBe(3);
  });

  it("adds a newly created session to the list when it belongs to the selected workspace", () => {
    let state: AppState = { ...initialAppState(), selectedWorkspace: workspace, sessions: [oldSession] };
    const controller = new SessionController(
      () => state,
      (patch) => { state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { socket: new FakeSocket() },
    );
    const spawned: SessionInfo = { ...oldSession, id: "spawned-session", path: "/tmp/spawned-session.jsonl" };

    controller.applyGlobalEvent({ type: "session.created", session: spawned });

    expect(state.sessions.map((session) => session.id)).toEqual(["spawned-session", "old-session"]);
  });

  it("ignores a created session for a different workspace or a duplicate id", () => {
    let state: AppState = { ...initialAppState(), selectedWorkspace: workspace, sessions: [oldSession] };
    const controller = new SessionController(
      () => state,
      (patch) => { state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { socket: new FakeSocket() },
    );

    controller.applyGlobalEvent({ type: "session.created", session: { ...oldSession, id: "other", cwd: "/other-repo" } });
    controller.applyGlobalEvent({ type: "session.created", session: { ...oldSession } });

    expect(state.sessions.map((session) => session.id)).toEqual(["old-session"]);
  });
});
