import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createJBCenterLimiter,
  createJBCenterRpcProvider,
  createPacedJBCenterLimiter,
} from "../jbcenter.js";

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("RPC request admission pacing", () => {
  it("starts a page load's reads at once, every chain's together", async () => {
    const releases: ((value: string) => void)[] = [];
    const starts: number[] = [];
    const limiter = createPacedJBCenterLimiter();
    const requests = [1, 10, 8453, 42161].map(() =>
      limiter.run(() => {
        starts.push(Date.now());
        return new Promise<string>((resolve) => releases.push(resolve));
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toEqual([0, 0, 0, 0]);
    releases.reverse().forEach((release) => release("ok"));
    await expect(Promise.all(requests)).resolves.toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
    ]);
  });

  it("removes aborted queued requests without sending them or delaying followers", async () => {
    const releases: (() => void)[] = [];
    const busy = () => new Promise<void>((resolve) => releases.push(resolve));
    const send = vi.fn(async () => "ok");
    const limiter = createPacedJBCenterLimiter();
    const held = Array.from({ length: 16 }, () => limiter.run(busy));
    const controller = new AbortController();
    const aborted = limiter.run(send, { signal: controller.signal });
    const assertion = expect(aborted).rejects.toThrow("Cancelled");
    const last = limiter.run(send);
    controller.abort(new Error("Cancelled"));
    await assertion;
    await vi.advanceTimersByTimeAsync(0);
    releases[0]!();
    await last;
    expect(send).toHaveBeenCalledTimes(1);
    releases.slice(1).forEach((release) => release());
    await Promise.all(held);
  });

  it("keeps at most 16 in flight and starts the next as one ends", async () => {
    const releases: (() => void)[] = [];
    const send = vi.fn(
      () => new Promise<void>((resolve) => releases.push(resolve)),
    );
    const limiter = createPacedJBCenterLimiter();
    const requests = Array.from({ length: 17 }, () => limiter.run(send));
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(16);
    releases[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(17);
    releases.slice(1).forEach((release) => release());
    await Promise.all(requests);
  });

  it("starts at most 432 background reads in any 60 seconds, refilling as each ages out", async () => {
    const starts: number[] = [];
    const limiter = createPacedJBCenterLimiter();
    const send = async () => {
      starts.push(performance.now());
    };
    await Promise.all(Array.from({ length: 216 }, () => limiter.run(send)));
    await vi.advanceTimersByTimeAsync(30_000);
    const later = Array.from({ length: 433 }, () => limiter.run(send));
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toHaveLength(432);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(starts).toHaveLength(432);
    await vi.advanceTimersByTimeAsync(1);
    expect(starts).toHaveLength(648);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(starts).toHaveLength(648);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(later);
    expect(starts).toHaveLength(649);
    expect(starts[starts.length - 1]).toBe(90_000);
  });

  it("keeps a tenth of the minute for priority reads", async () => {
    const limiter = createPacedJBCenterLimiter();
    const send = vi.fn(async () => "ok");
    await Promise.all(Array.from({ length: 432 }, () => limiter.run(send)));
    const background = limiter.run(send);
    const payer = limiter.run(send, { priority: true });
    await expect(payer).resolves.toBe("ok");
    expect(send).toHaveBeenCalledTimes(433);
    await Promise.all(
      Array.from({ length: 47 }, () => limiter.run(send, { priority: true })),
    );
    expect(send).toHaveBeenCalledTimes(480);
    const blocked = vi.fn(async () => "late");
    const lastPayer = limiter.run(blocked, { priority: true });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(blocked).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(Promise.all([background, lastPayer])).resolves.toEqual([
      "ok",
      "late",
    ]);
  });

  it("starts a priority read past 16 busy slots and a waiting background read", async () => {
    const releases: (() => void)[] = [];
    const busy = () => new Promise<void>((resolve) => releases.push(resolve));
    const limiter = createPacedJBCenterLimiter();
    const held = Array.from({ length: 16 }, () => limiter.run(busy));
    const background = vi.fn(async () => "background");
    const waiting = limiter.run(background);
    const payer = vi.fn(async () => "payer");
    await expect(limiter.run(payer, { priority: true })).resolves.toBe("payer");
    expect(background).not.toHaveBeenCalled();
    releases.forEach((release) => release());
    await Promise.all(held);
    await expect(waiting).resolves.toBe("background");
  });

  it("leaves no timer behind once nothing waits for the budget", async () => {
    const limiter = createJBCenterLimiter({ slots: 1, perMinute: 1 });
    await limiter.run(async () => "first");
    const controller = new AbortController();
    const waiting = limiter.run(async () => "never", {
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort(new Error("Cancelled"));
    await expect(waiting).rejects.toThrow("Cancelled");
    expect(vi.getTimerCount()).toBe(0);
    const next = vi.fn(async () => "next");
    const later = limiter.run(next);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(next).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(later).resolves.toBe("next");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets priority reads use only 4 slots past the cap", async () => {
    const releases: (() => void)[] = [];
    const busy = () => new Promise<void>((resolve) => releases.push(resolve));
    const limiter = createPacedJBCenterLimiter();
    const held = Array.from({ length: 16 }, () => limiter.run(busy));
    const payers = Array.from({ length: 5 }, () =>
      limiter.run(busy, { priority: true }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(releases).toHaveLength(20);
    releases[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(releases).toHaveLength(21);
    releases.slice(1).forEach((release) => release());
    await Promise.all([...held, ...payers]);
  });

  it("sends a provider's priority reads ahead of a full page of background reads", async () => {
    const releases: (() => void)[] = [];
    const limiter = createPacedJBCenterLimiter();
    const held = Array.from({ length: 16 }, () =>
      limiter.run(() => new Promise<void>((resolve) => releases.push(resolve))),
    );
    const send: typeof fetch = async (_input, init) => {
      const { id } = JSON.parse(String(init?.body)) as { id: number };
      return Response.json({ jsonrpc: "2.0", id, result: "0x2a" });
    };
    const payer = createJBCenterRpcProvider(8453, {
      fetch: send,
      limiter,
      priority: true,
      timeoutMs: 15_000,
    });
    await expect(payer.request({ method: "eth_blockNumber" })).resolves.toBe(
      "0x2a",
    );
    releases.forEach((release) => release());
    await Promise.all(held);
  });

  it("never lets a background read take budget a waiting priority read was refused", async () => {
    const limiter = createJBCenterLimiter({ slots: 2, perMinute: 10 });
    const send = vi.fn(async () => "ok");
    await Promise.all(
      Array.from({ length: 10 }, () => limiter.run(send, { priority: true })),
    );
    const order: string[] = [];
    const waitingPayer = limiter.run(
      async () => {
        order.push("payer");
      },
      { priority: true },
    );
    const waitingBackground = limiter.run(async () => {
      order.push("background");
    });
    // When the refill wakes the line, the clock crosses the boundary between the priority check and the background check.
    const real = performance.now.bind(performance);
    let calls = 0;
    const spy = vi
      .spyOn(performance, "now")
      .mockImplementation(() => (calls++ % 2 === 0 ? 59_999 : 60_000));
    await vi.advanceTimersByTimeAsync(60_000);
    spy.mockImplementation(real);
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all([waitingPayer, waitingBackground]);
    expect(order).toEqual(["payer", "background"]);
  });

  it("counts the minute in elapsed time, whatever the wall clock does", async () => {
    const limiter = createPacedJBCenterLimiter();
    const send = vi.fn(async () => "ok");
    await Promise.all(Array.from({ length: 432 }, () => limiter.run(send)));
    vi.setSystemTime(Date.now() + 3_600_000);
    const forward = limiter.run(send);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(432);
    vi.setSystemTime(Date.now() - 7_200_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(forward).resolves.toBe("ok");
  });

  it("does not spend the RPC network timeout waiting for the shared cooldown", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_input, init) => {
        if (send.mock.calls.length === 1)
          return Response.json(
            {},
            { status: 429, headers: { "Retry-After": "60" } },
          );
        const { id } = JSON.parse(String(init?.body)) as { id: number };
        return Response.json({ jsonrpc: "2.0", id, result: "0x2a" });
      });
    const provider = createJBCenterRpcProvider(8453, {
      fetch: send,
      limiter: createPacedJBCenterLimiter(),
      timeoutMs: 15_000,
    });
    await expect(
      provider.request({ method: "eth_blockNumber" }),
    ).rejects.toHaveProperty("status", 429);
    const next = provider.request({ method: "eth_blockNumber" });
    let failure: unknown;
    void next.catch((error) => {
      failure = error;
    });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(send).toHaveBeenCalledTimes(1);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toBe("0x2a");
  });

  it("still times out an admitted request and lets later chains progress", async () => {
    const starts: number[] = [];
    const send: typeof fetch = async (_input, init) => {
      starts.push(Date.now());
      return new Promise((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () =>
          reject(init!.signal!.reason),
        );
      });
    };
    const limiter = createPacedJBCenterLimiter();
    const results = [1, 8453].map((chainId) =>
      createJBCenterRpcProvider(chainId, {
        fetch: send,
        limiter,
        timeoutMs: 15_000,
      })
        .request({ method: "eth_blockNumber" })
        .catch((error: unknown) => error),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toEqual([0, 0]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await Promise.all(results)).toMatchObject([
      { name: "JBCenterTimeoutError" },
      { name: "JBCenterTimeoutError" },
    ]);
  });

  it("combines finite concurrency and spacing without losing either constraint", async () => {
    const limiter = createJBCenterLimiter({ slots: 1, startIntervalMs: 125 });
    let release!: (value: string) => void;
    const first = limiter.run(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const next = vi.fn(async () => "next");
    const second = limiter.run(next);
    await vi.advanceTimersByTimeAsync(1000);
    expect(next).not.toHaveBeenCalled();
    release("first");
    await expect(Promise.all([first, second])).resolves.toEqual([
      "first",
      "next",
    ]);
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity, "480"])(
    "rejects invalid per-minute budget %s",
    (perMinute) => {
      expect(() =>
        createJBCenterLimiter({ slots: 1, perMinute: perMinute as number }),
      ).toThrow("perMinute must be a positive safe integer");
    },
  );

  it.each([-1, 1.5, Number.NaN, Infinity, 2 ** 31, "125"])(
    "rejects invalid start interval %s",
    (startIntervalMs) => {
      expect(() =>
        createJBCenterLimiter({
          slots: 1,
          startIntervalMs: startIntervalMs as number,
        }),
      ).toThrow("startIntervalMs must be a whole number from 0 to 2147483647");
    },
  );
});
