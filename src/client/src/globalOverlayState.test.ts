import { describe, expect, it } from "vitest";
import { openActionPaletteState, openSessionFinderState } from "./globalOverlayState";

describe("global overlay state", () => {
  it("dismisses the session finder when opening the action palette", () => {
    expect(openActionPaletteState()).toEqual({ actionPaletteOpen: true, sessionSearchDialogOpen: false });
  });

  it("dismisses the action palette when opening the session finder", () => {
    expect(openSessionFinderState()).toEqual({ actionPaletteOpen: false, sessionSearchDialogOpen: true });
  });
});
