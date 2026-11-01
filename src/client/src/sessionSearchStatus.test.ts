import { describe, expect, it } from "vitest";
import { titleSearchStatusText } from "./sessionSearchStatus";

describe("titleSearchStatusText", () => {
  it("reports scanned session files during title searches", () => {
    expect(titleSearchStatusText("search", 0)).toBe("Searching titles…");
    expect(titleSearchStatusText("search", 1234)).toBe("Searching titles… scanned 1,234 session files");
  });

  it("uses the recent-session label for a blank query", () => {
    expect(titleSearchStatusText("", 42)).toBe("Loading recent sessions… scanned 42 session files");
  });
});
