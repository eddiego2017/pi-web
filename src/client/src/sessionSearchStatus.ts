export function titleSearchStatusText(query: string, scannedCount: number): string {
  const label = query.trim() === "" ? "Loading recent sessions…" : "Searching titles…";
  return scannedCount > 0 ? `${label} scanned ${scannedCount.toLocaleString()} session files` : label;
}
