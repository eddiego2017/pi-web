import { describe, expect, it, vi } from "vitest";
import { scrollSessionTabsWithWheel, sessionTabScrollState } from "./SessionTabBar";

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
