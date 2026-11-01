import type { AppState } from "./appState";

export function openActionPaletteState(): Pick<AppState, "actionPaletteOpen" | "sessionSearchDialogOpen"> {
  return { actionPaletteOpen: true, sessionSearchDialogOpen: false };
}

export function openSessionFinderState(): Pick<AppState, "actionPaletteOpen" | "sessionSearchDialogOpen"> {
  return { actionPaletteOpen: false, sessionSearchDialogOpen: true };
}
