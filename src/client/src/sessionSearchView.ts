import type { SessionSearchResult } from "./api";

/**
 * Pure keyboard-navigation helpers for the session search dialog. Results are
 * selected per session (v1 opens the session; match rows are informational).
 */

export function defaultSelectedSessionKey(results: readonly SessionSearchResult[]): string | undefined {
  const first = results[0];
  return first === undefined ? undefined : sessionResultKey(first);
}

export function nextSelectedSessionKey(results: readonly SessionSearchResult[], selectedKey: string | undefined, direction: "up" | "down"): string | undefined {
  if (results.length === 0) return undefined;
  const index = results.findIndex((result) => sessionResultKey(result) === selectedKey);
  const nextIndex = index === -1
    ? (direction === "down" ? 0 : results.length - 1)
    : direction === "down"
      ? (index + 1) % results.length
      : (index - 1 + results.length) % results.length;
  const next = results[nextIndex];
  return next === undefined ? undefined : sessionResultKey(next);
}

/** Sessions from different projects can share ids only by collision; cwd disambiguates. */
export function sessionResultKey(result: SessionSearchResult): string {
  return `${result.session.cwd}\u0000${result.session.id}`;
}

export function selectedSessionResult(results: readonly SessionSearchResult[], selectedKey: string | undefined): SessionSearchResult | undefined {
  return results.find((result) => sessionResultKey(result) === selectedKey);
}
