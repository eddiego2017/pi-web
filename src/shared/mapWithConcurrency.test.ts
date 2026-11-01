import { describe, expect, it } from "vitest";
import { mapWithConcurrency } from "./mapWithConcurrency.js";

function deferred() {
  let resolvePromise: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: () => { resolvePromise(); } };
}

describe("mapWithConcurrency", () => {
  it("bounds in-flight work and preserves input order despite completion order", async () => {
    const gates = [deferred(), deferred(), deferred()];
    const thirdStarted = deferred();
    const started: number[] = [];
    const work = mapWithConcurrency([0, 1, 2], 2, async (index) => {
      started.push(index);
      if (index === 2) thirdStarted.resolve();
      await gates[index]?.promise;
      return index * 10;
    });
    expect(started).toEqual([0, 1]);
    gates[1]?.resolve();
    await thirdStarted.promise;
    expect(started).toEqual([0, 1, 2]);
    gates[2]?.resolve();
    gates[0]?.resolve();
    await expect(work).resolves.toEqual([0, 10, 20]);
  });

  it("does not start queued work after cancellation", async () => {
    const gate = deferred();
    const controller = new AbortController();
    const started: number[] = [];
    const work = mapWithConcurrency([0, 1, 2], 1, async (index) => {
      started.push(index);
      await gate.promise;
      return index;
    }, controller.signal);
    controller.abort();
    gate.resolve();
    await expect(work).rejects.toMatchObject({ name: "AbortError" });
    expect(started).toEqual([0]);
  });
});
