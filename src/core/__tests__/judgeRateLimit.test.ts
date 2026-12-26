// 进程级速率硬上限闸门（judgeRateLimit.ts，module 单例按桶共享）的黑盒行为：
// 同桶相邻发起间隔 ≥ 60000/rpm、不同桶互不影响、abort 不无限等待。
// 假时钟驱动（vi.useFakeTimers 同步 mock setTimeout + Date），零真 sleep、确定性。
//
// 源：batch-runner/src/jobs/judging/__tests__/judgeRateLimit.test.ts 搬运；
// 唯一改动 = JudgeRateLimitBucket 的 import 从 ../../../config.js 改为 ../judgeRateLimit.ts
// （开源侧该接口随本模块就近定义，形状照抄 config.ts:136-145）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JudgeRateLimitBucket } from "../judgeRateLimit.ts";
import {
  judgeRateLimitIntervalMs,
  resetJudgeRateLimitGatesForTest,
  waitForJudgeRateLimit,
} from "../judgeRateLimit.ts";

const buckets: readonly JudgeRateLimitBucket[] = [
  { models: ["alpha"], rpm: 600 }, // 间隔 100ms
  { models: ["beta-1", "beta-2"], rpm: 100 }, // 间隔 600ms，两模型共享同一桶闸门
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  resetJudgeRateLimitGatesForTest();
});

afterEach(() => {
  resetJudgeRateLimitGatesForTest();
  vi.useRealTimers();
});

describe("waitForJudgeRateLimit 的速率闸门", () => {
  it("同一桶内 N 个请求的发起时刻相邻间隔 ≥ 60000/rpm", async () => {
    const interval = judgeRateLimitIntervalMs(buckets, "alpha");
    expect(interval).toBe(100);
    const started: number[] = [];
    const begin = Date.now();
    const elapsed = () => Date.now() - begin;
    const all = Promise.all(
      Array.from({ length: 5 }, () => waitForJudgeRateLimit(buckets, "alpha").then(() => started.push(elapsed()))),
    );
    await vi.advanceTimersByTimeAsync(interval! * 10);
    await all;
    started.sort((left, right) => left - right);
    expect(started).toHaveLength(5);
    expect(started[0]).toBe(0); // 桶内首个请求立即发起
    for (let index = 1; index < started.length; index += 1) {
      expect(started[index]! - started[index - 1]!).toBeGreaterThanOrEqual(interval!);
    }
    expect(started[4]).toBeGreaterThanOrEqual(interval! * 4); // N 个请求摊开 (N-1) 个间隔
  });

  it("同桶不同模型共享闸门：beta-1 发起后 beta-2 至少等满一个间隔", async () => {
    const interval = judgeRateLimitIntervalMs(buckets, "beta-2")!;
    const started: number[] = [];
    const begin = Date.now();
    const elapsed = () => Date.now() - begin;
    const all = Promise.all([
      waitForJudgeRateLimit(buckets, "beta-1").then(() => started.push(elapsed())),
      waitForJudgeRateLimit(buckets, "beta-2").then(() => started.push(elapsed())),
    ]);
    await vi.advanceTimersByTimeAsync(interval * 3);
    await all;
    started.sort((left, right) => left - right);
    expect(started[0]).toBe(0);
    expect(started[1]! - started[0]!).toBeGreaterThanOrEqual(interval);
  });

  it("不同桶互不影响：alpha 桶排队不拖 beta 桶即时发起", async () => {
    const alphaStarted: number[] = [];
    const betaStarted: number[] = [];
    const begin = Date.now();
    const elapsed = () => Date.now() - begin;
    const all = Promise.all([
      waitForJudgeRateLimit(buckets, "alpha").then(() => alphaStarted.push(elapsed())),
      waitForJudgeRateLimit(buckets, "alpha").then(() => alphaStarted.push(elapsed())),
      waitForJudgeRateLimit(buckets, "beta-1").then(() => betaStarted.push(elapsed())),
    ]);
    await vi.advanceTimersByTimeAsync(2000);
    await all;
    expect(betaStarted).toEqual([0]); // 独立闸门：无需陪等 alpha 桶
    alphaStarted.sort((left, right) => left - right);
    expect(alphaStarted[1]! - alphaStarted[0]!).toBeGreaterThanOrEqual(100);
  });

  it("abort 时不无限等待：signal 已取消 → 立即抛错", async () => {
    const controller = new AbortController();
    controller.abort(new Error("作业已取消"));
    await expect(waitForJudgeRateLimit(buckets, "alpha", controller.signal)).rejects.toThrow("作业已取消");
  });

  it("abort 时不无限等待：排队期间取消 → 到点抛错而非挂死", async () => {
    const controller = new AbortController();
    const first = waitForJudgeRateLimit(buckets, "alpha");
    const secondRejected = expect(
      waitForJudgeRateLimit(buckets, "alpha", controller.signal),
    ).rejects.toThrow("作业已取消");
    controller.abort(new Error("作业已取消"));
    await vi.advanceTimersByTimeAsync(100); // 只放行一个间隔的时钟，第二个请求必须在此内抛错
    await secondRejected;
    await first; // 首个请求不受取消波及
  });

  it("模型不在任何桶：无旁路，直接拒发", async () => {
    expect(judgeRateLimitIntervalMs(buckets, "ghost")).toBeUndefined();
    await expect(waitForJudgeRateLimit(buckets, "ghost")).rejects.toThrow("ghost");
  });
});
