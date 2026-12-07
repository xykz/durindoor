import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAutoRefreshScheduler,
  getConnectionLabel,
  getRefreshConnections,
  getRefreshCountdown,
  refreshProviderQuotas,
} from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

describe("quota auto-refresh scheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("derives countdown from an absolute deadline", () => {
    const now = Date.now();
    expect(getRefreshCountdown(now + 60_000, now)).toBe(60);
    expect(getRefreshCountdown(now + 1, now)).toBe(1);
    expect(getRefreshCountdown(now - 1, now)).toBe(0);
  });

  it("marks only connections selected for a throttled refresh as loading", () => {
    const visibleConnections = [
      { id: "openai-1", provider: "openai" },
      { id: "claude-1", provider: "claude" },
    ];

    expect(getRefreshConnections(visibleConnections, false, 1, 3)).toEqual([
      visibleConnections[0],
    ]);
  });

  it("passes force to every manual Refresh All quota fetch, including Claude", async () => {
    const fetchQuota = vi.fn().mockResolvedValue(undefined);
    const connections = [
      { id: "openai-1", provider: "openai" },
      { id: "claude-1", provider: "claude" },
    ];

    await refreshProviderQuotas(connections, true, fetchQuota);

    expect(fetchQuota).toHaveBeenNthCalledWith(1, "openai-1", "openai", { force: true });
    expect(fetchQuota).toHaveBeenNthCalledWith(2, "claude-1", "claude", { force: true });
  });

  it("keeps automatic quota fetches non-forced", async () => {
    const fetchQuota = vi.fn().mockResolvedValue(undefined);

    await refreshProviderQuotas([{ id: "claude-1", provider: "claude" }], false, fetchQuota);

    expect(fetchQuota).toHaveBeenCalledWith("claude-1", "claude", { force: false });
  });

  it("bounds concurrency so sibling grants are never refreshed in the same tick", async () => {
    // Context: a `Promise.all` fan-out rotated every CodeBuddy CN grant at once,
    // and rotation-group providers mint a single-use refresh token per rotation.
    let inflight = 0;
    let peak = 0;
    const fetchQuota = vi.fn(async () => {
      inflight += 1;
      peak = Math.max(peak, inflight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inflight -= 1;
    });
    const connections = Array.from({ length: 7 }, (_, index) => ({
      id: `cbcn-${index}`,
      provider: "codebuddy-cn",
    }));

    const results = await refreshProviderQuotas(connections, false, fetchQuota, {
      concurrency: 2,
      staggerMs: 0,
    });

    expect(fetchQuota).toHaveBeenCalledTimes(7);
    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toHaveLength(7);
  });

  it("staggers fetch starts by the configured delay", async () => {
    const startedAt = [];
    const fetchQuota = vi.fn(async (id) => {
      startedAt.push({ id, at: Date.now() });
    });

    await refreshProviderQuotas(
      [{ id: "a", provider: "openai" }, { id: "b", provider: "openai" }],
      false,
      fetchQuota,
      { concurrency: 1, staggerMs: 250 }
    );

    expect(startedAt[1].at - startedAt[0].at).toBeGreaterThanOrEqual(250);
  });

  it("isolates a failed fetch instead of rejecting the whole batch", async () => {
    const fetchQuota = vi.fn(async (id) => {
      if (id === "dead") throw new Error("expired");
      return `${id}-ok`;
    });

    const results = await refreshProviderQuotas(
      [{ id: "dead", provider: "codebuddy-cn" }, { id: "alive", provider: "codebuddy-cn" }],
      true,
      fetchQuota,
      { staggerMs: 0 }
    );

    expect(results[1]).toBe("alive-ok");
    expect(results[0].error).toBeInstanceOf(Error);
    expect(fetchQuota).toHaveBeenCalledWith("alive", "codebuddy-cn", { force: true });
  });

  it("returns an empty result without touching the network for an empty selection", async () => {
    const fetchQuota = vi.fn();
    expect(await refreshProviderQuotas([], true, fetchQuota)).toEqual([]);
    expect(fetchQuota).not.toHaveBeenCalled();
  });

  it("prefers canonical provider names over stale stored labels", () => {
    expect(getConnectionLabel({ provider: "ollama", name: "Ollama Production" })).toBe("Ollama Cloud");
    expect(getConnectionLabel({ provider: "custom-provider", name: "My Gateway" })).toBe("My Gateway");
  });

  it("keeps one refresh timer and one countdown timer", async () => {
    const onRefresh = vi.fn();
    const scheduler = createAutoRefreshScheduler({
      intervalMs: 60_000,
      onRefresh,
      onCountdown: vi.fn(),
      isHidden: () => false,
    });

    scheduler.start();
    expect(vi.getTimerCount()).toBe(2);

    scheduler.pause();
    expect(vi.getTimerCount()).toBe(0);

    await scheduler.resume();
    await scheduler.resume();
    expect(vi.getTimerCount()).toBe(2);
    expect(onRefresh).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("refreshes once when visibility resumes after deadline", async () => {
    let hidden = false;
    const onRefresh = vi.fn();
    const scheduler = createAutoRefreshScheduler({
      intervalMs: 60_000,
      onRefresh,
      onCountdown: vi.fn(),
      isHidden: () => hidden,
    });

    scheduler.start();
    hidden = true;
    scheduler.pause();
    vi.setSystemTime(new Date("2026-07-11T12:01:01Z"));
    hidden = false;

    await scheduler.resume();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(2);
    scheduler.stop();
  });

  it("does not overlap a slow refresh", async () => {
    let finishRefresh;
    const onRefresh = vi.fn(() => new Promise((resolve) => {
      finishRefresh = resolve;
    }));
    const scheduler = createAutoRefreshScheduler({
      intervalMs: 60_000,
      onRefresh,
      onCountdown: vi.fn(),
      isHidden: () => false,
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    const second = scheduler.refreshNow();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    finishRefresh();
    await second;

    expect(vi.getTimerCount()).toBe(2);
    scheduler.stop();
  });

  it("manual refresh resets deadline after completion", async () => {
    const onCountdown = vi.fn();
    const scheduler = createAutoRefreshScheduler({
      intervalMs: 60_000,
      onRefresh: vi.fn(),
      onCountdown,
      isHidden: () => false,
    });

    scheduler.start();
    vi.setSystemTime(new Date("2026-07-11T12:00:30Z"));
    await scheduler.refreshNow();

    expect(scheduler.getNextRefreshAt()).toBe(Date.now() + 60_000);
    expect(onCountdown).toHaveBeenLastCalledWith(60);
    scheduler.stop();
  });
});
