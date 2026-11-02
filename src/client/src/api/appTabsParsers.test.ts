import { describe, expect, it } from "vitest";
import { parseAppTabsReplaceResponse, parseAppTabsSnapshot } from "./parsers";

describe("app tabs parsers", () => {
  it("preserves the epoch of snapshots and CAS conflicts", () => {
    const snapshot = { epoch: "restarted-daemon", revision: 0, tabs: [] };
    expect(parseAppTabsSnapshot(snapshot)).toEqual(snapshot);
    expect(parseAppTabsReplaceResponse({ ...snapshot, accepted: false })).toEqual({ ...snapshot, accepted: false });
  });

  it.each([undefined, null, "", 42])("rejects snapshots and replacement responses without a valid epoch: %j", (epoch) => {
    const snapshot = { epoch, revision: 0, tabs: [] };
    expect(() => parseAppTabsSnapshot(snapshot)).toThrow("epoch");
    expect(() => parseAppTabsReplaceResponse({ ...snapshot, accepted: true })).toThrow("epoch");
  });
});
