import { describe, expect, it, vi } from "vitest";
import { scrollSessionTabsWithWheel, SessionTabBar, sessionTabScrollState } from "./SessionTabBar";
import { templateEventHandlerAfterMarker } from "../templateInspection.testSupport";

describe("session tab actions", () => {
  it("uses the plus button to create a tab instead of starting a session", () => {
    const bar = new SessionTabBar();
    const onNewTab = vi.fn();
    bar.onNewTab = onNewTab;

    // Direct handler extraction is proportionate in this Node-only Lit test;
    // the lookup is anchored to the stable accessible New tab label.
    const handler = templateEventHandlerAfterMarker(bar.render(), 'aria-label="New tab"');
    handler(new Event("click"));

    expect(onNewTab).toHaveBeenCalledOnce();
  });
});

describe("session tab scrolling", () => {
  it("reports which overflow directions are available", () => {
    expect(sessionTabScrollState({ scrollLeft: 0, scrollWidth: 900, clientWidth: 300 })).toEqual({
      canScrollLeft: false,
      canScrollRight: true,
    });
    expect(sessionTabScrollState({ scrollLeft: 300, scrollWidth: 900, clientWidth: 300 })).toEqual({
      canScrollLeft: true,
      canScrollRight: true,
    });
    expect(sessionTabScrollState({ scrollLeft: 600, scrollWidth: 900, clientWidth: 300 })).toEqual({
      canScrollLeft: true,
      canScrollRight: false,
    });
    expect(sessionTabScrollState({ scrollLeft: 0, scrollWidth: 300, clientWidth: 300 })).toEqual({
      canScrollLeft: false,
      canScrollRight: false,
    });
  });

  it("turns a vertical mouse-wheel gesture into horizontal tab scrolling", () => {
    const scrollBy = vi.fn();
    const preventDefault = vi.fn();

    const handled = scrollSessionTabsWithWheel(
      { scrollLeft: 100, scrollWidth: 900, clientWidth: 300, scrollBy },
      { deltaMode: 0, deltaX: 0, deltaY: 80, preventDefault },
    );

    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(scrollBy).toHaveBeenCalledWith({ left: 80, behavior: "auto" });
  });

  it("uses horizontal trackpad deltas and preserves page scrolling at tab-strip boundaries", () => {
    const scrollBy = vi.fn();
    const preventDefault = vi.fn();

    expect(scrollSessionTabsWithWheel(
      { scrollLeft: 200, scrollWidth: 900, clientWidth: 300, scrollBy },
      { deltaMode: 0, deltaX: -60, deltaY: 10, preventDefault },
    )).toBe(true);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -60, behavior: "auto" });

    scrollBy.mockClear();
    preventDefault.mockClear();
    expect(scrollSessionTabsWithWheel(
      { scrollLeft: 0, scrollWidth: 900, clientWidth: 300, scrollBy },
      { deltaMode: 0, deltaX: 0, deltaY: -60, preventDefault },
    )).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(scrollBy).not.toHaveBeenCalled();
  });
});
