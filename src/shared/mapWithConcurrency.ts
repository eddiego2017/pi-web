/** Ordered results with bounded in-flight work; failure/cancellation stops queued work. */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Concurrency must be a positive integer");
  const results: R[] = [];
  const entries = items.entries();
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed) {
      signal?.throwIfAborted();
      const entry = entries.next();
      if (entry.done === true) return;
      const [index, item] = entry.value;
      try {
        results[index] = await map(item);
        signal?.throwIfAborted();
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }));
  signal?.throwIfAborted();
  return results;
}
