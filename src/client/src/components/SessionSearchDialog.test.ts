// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { installNativeDialogFake } from "./nativeDialog.testSupport";
import { settleRenderedDialog } from "./modalSurfaceTestSupport";
import type { SessionSearchResponse } from "../api";
installNativeDialogFake();
import type { SessionSearchMatch, SessionSearchResult } from "../api";
import { clearedSessionSearchState, highlightedSnippet, highlightedText, nextTitleResultsLimit, projectLabel, relativeTime, SessionSearchDialog, sessionTitle, TITLE_RESULTS_PAGE_SIZE, visibleSessionSearchResults } from "./SessionSearchDialog";
import type { ModalSurface } from "./ModalSurface";
import { hasRenderedModal } from "./modalLayerRegistry";

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
});

function match(overrides: Partial<SessionSearchMatch> = {}): Pick<SessionSearchMatch, "snippet" | "ranges"> {
  return { snippet: "deploy nginx now", ranges: [{ start: 7, end: 12 }], ...overrides };
}

function result(overrides: Partial<SessionSearchResult["session"]> = {}): SessionSearchResult {
  return {
    session: {
      id: "s1",
      path: "/sessions/s1.jsonl",
      cwd: "/home/user/projects/repo",
      created: "2026-07-01T00:00:00.000Z",
      modified: "2026-07-02T00:00:00.000Z",
      messageCount: 3,
      firstMessage: "  first   message text ",
      ...overrides,
    },
    matches: [],
    totalMatches: 0,
  };
}

describe("SessionSearchDialog modal boundary", () => {
  it("uses the shared modal surface and registers only while rendered", async () => {
    const dialog = new SessionSearchDialog();
    dialog.canScopeToWorkspace = true;
    dialog.performTitleSearch = () => ({ promise: Promise.resolve(), abort: () => undefined });
    document.body.append(dialog);
    await settleRenderedDialog(dialog);

    const surface = dialog.shadowRoot?.querySelector<ModalSurface>("modal-surface");
    expect(surface?.label).toBe("Find session");
    expect(hasRenderedModal(document)).toBe(true);
    expect(dialog.shadowRoot?.querySelector(".backdrop")).toBeNull();

    dialog.remove();
    expect(hasRenderedModal(document)).toBe(false);
  });
});

describe("SessionSearchDialog interactions", () => {
  it("ignores a cancelled query's late update and paginates using the native button", async () => {
    vi.useFakeTimers();
    const updates: ((response: SessionSearchResponse, count: number) => void)[] = [];
    const abort = vi.fn();
    const open = vi.fn();
    const dialog = new SessionSearchDialog();
    dialog.onOpenSession = open;
    dialog.performTitleSearch = (_query, _scope, onUpdate) => {
      updates.push(onUpdate);
      return { promise: Promise.resolve(), abort };
    };
    document.body.append(dialog);
    await settleRenderedDialog(dialog);
    updates[0]?.({ results: [result({ id: "old" })], truncated: false }, 1);
    await dialog.updateComplete;
    const input = dialog.shadowRoot?.querySelector<HTMLInputElement>("input.search");
    if (input === null || input === undefined) throw new Error("Missing search input");
    input.value = "new";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    updates[0]?.({ results: [result({ id: "late" })], truncated: false }, 1);
    await dialog.updateComplete;
    expect(dialog.shadowRoot?.querySelectorAll(".result")).toHaveLength(0);
    expect(abort).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    updates[1]?.({ results: Array.from({ length: 51 }, (_, index) => result({ id: `new-${String(index)}` })), truncated: false }, 51);
    await dialog.updateComplete;
    expect(dialog.shadowRoot?.querySelectorAll(".result")).toHaveLength(50);
    const more = dialog.shadowRoot?.querySelector<HTMLButtonElement>("button.load-more");
    if (more === null || more === undefined) throw new Error("Missing pagination button");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true });
    more.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
    more.click();
    await dialog.updateComplete;
    expect(dialog.shadowRoot?.querySelectorAll(".result")).toHaveLength(51);
  });
});

describe("highlightedSnippet", () => {
  it("splits the snippet into plain and marked parts", () => {
    const parts = highlightedSnippet(match());
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe("deploy ");
    expect(parts[2]).toBe(" now");
  });

  it("returns the whole snippet when there are no ranges", () => {
    expect(highlightedSnippet(match({ ranges: [] }))).toEqual(["deploy nginx now"]);
  });

  it("ignores malformed or overlapping ranges instead of corrupting output", () => {
    const parts = highlightedSnippet(match({ ranges: [{ start: 7, end: 12 }, { start: 10, end: 14 }, { start: 20, end: 30 }, { start: 5, end: 5 }] }));
    expect(parts.filter((part) => typeof part !== "string")).toHaveLength(1);
  });
});

describe("search result state", () => {
  it("clears results and pagination immediately when the query changes", () => {
    expect(clearedSessionSearchState()).toEqual({
      response: undefined,
      searching: false,
      error: "",
      selectedKey: undefined,
      scannedCount: 0,
      visibleTitleResults: 50,
    });
  });
});

describe("title result pagination", () => {
  const results = Array.from({ length: 125 }, (_, index) => result({ id: `s${String(index)}` }));

  it("shows title results in pages of 50 without limiting full-text results", () => {
    expect(TITLE_RESULTS_PAGE_SIZE).toBe(50);
    expect(visibleSessionSearchResults("title", results, 50)).toHaveLength(50);
    expect(visibleSessionSearchResults("title", results, 100)).toHaveLength(100);
    expect(visibleSessionSearchResults("fullText", results, 50)).toHaveLength(125);
  });

  it("loads 50 more at a time and stops at the total", () => {
    expect(nextTitleResultsLimit(50, 125)).toBe(100);
    expect(nextTitleResultsLimit(100, 125)).toBe(125);
    expect(nextTitleResultsLimit(125, 125)).toBe(125);
  });
});

describe("highlightedText", () => {
  it("highlights title ranges and preserves the remaining text", () => {
    const parts = highlightedText("Search UI", [{ start: 0, end: 3 }, { start: 7, end: 9 }]);
    expect(parts).toHaveLength(3);
    expect(parts[1]).toBe("rch ");
  });
});

describe("sessionTitle", () => {
  it("prefers the session name", () => {
    expect(sessionTitle(result({ name: "My session" }))).toBe("My session");
  });

  it("falls back to the whitespace-collapsed first message", () => {
    expect(sessionTitle(result())).toBe("first message text");
  });

  it("falls back to the id when there is no text at all", () => {
    expect(sessionTitle(result({ firstMessage: "  " }))).toBe("s1");
  });
});

describe("projectLabel", () => {
  it("uses the last path segment", () => {
    expect(projectLabel("/home/user/projects/repo")).toBe("repo");
    expect(projectLabel("C:\\work\\repo")).toBe("repo");
  });

  it("falls back to the raw value for degenerate paths", () => {
    expect(projectLabel("/")).toBe("/");
  });
});

describe("relativeTime", () => {
  const now = Date.parse("2026-07-04T12:00:00.000Z");

  it("formats recent and older times compactly", () => {
    expect(relativeTime("2026-07-04T11:59:30.000Z", now)).toBe("now");
    expect(relativeTime("2026-07-04T11:30:00.000Z", now)).toBe("30m");
    expect(relativeTime("2026-07-04T09:00:00.000Z", now)).toBe("3h");
    expect(relativeTime("2026-07-01T12:00:00.000Z", now)).toBe("3d");
    expect(relativeTime("2026-05-01T12:00:00.000Z", now)).toBe("2mo");
    expect(relativeTime("2024-07-01T12:00:00.000Z", now)).toBe("2y");
  });

  it("returns empty for invalid timestamps", () => {
    expect(relativeTime("not-a-date", now)).toBe("");
  });
});
