// 评审直连请求的进程级速率硬上限（生产侧单一真源 = yaml judge.rate_limits，按桶划分；
// 开源侧由调用方把桶清单作为参数传入，本模块不读任何配置）。
// 背景：RequestSemaphore 是 per-run per-model 的——同时开 N 条 run 就叠加出 N 倍速率
// （2026-12-22 实测 wand 三条 run 合计 900 在飞，出限流类失败票）。本模块把
// 「同一桶内相邻两次请求发起至少间隔 60000 / rpm 毫秒」做成 module 单例：闸门状态挂模块级，
// 跨 run、跨作业共享。写法对齐 RequestSemaphore：同步占位 nextStartAt + await sleep，
// 不用 setTimeout 轮询。桶划分与 rpm 只来自入参（JudgeRateLimitBucket），本模块零模型名字面量。
//
// 源：batch-runner/src/jobs/judging/judgeRateLimit.ts 照抄；JudgeRateLimitBucket 原定义于
// batch-runner/src/config.ts:136-145（随本模块就近照抄，开源侧无 yaml config 层）；
// sleep 原定义于 batch-runner/src/jobs/judging/judgeSupport.ts。

/**
 * 评审直连请求速率硬上限桶（生产 yaml judge.rate_limits）：桶内 models 共享一个 rpm 上限。
 * 闸门进程级共享（跨 run 生效），同一桶内相邻请求发起最小间隔 = 60000 / rpm 毫秒。
 */
export interface JudgeRateLimitBucket {
  /** 桶内直连评审模型清单（每个 judge.models 模型必须恰好落在一个桶里） */
  models: string[];
  /** 每分钟请求上限（正整数） */
  rpm: number;
}

function bucketIntervalMs(bucket: JudgeRateLimitBucket): number {
  // 向上取整：保证实际发起间隔 ≥ 60000 / rpm（截断会放行略快于上限的节奏）
  return Math.ceil(60_000 / bucket.rpm);
}

function sleep(ms: number): Promise<void> {
  // 生产版用 Promise.withResolvers()（batch-runner lib 含 esnext）；open-pipeline lib 只到 ES2022，
  // 这里等价改写为 Promise 构造器包装，语义（setTimeout 到点 resolve）不变。
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 模型所在桶的相邻请求发起最小间隔（毫秒）；不在任何桶 → undefined（等待函数会拒发）。 */
export function judgeRateLimitIntervalMs(buckets: readonly JudgeRateLimitBucket[], model: string): number | undefined {
  const bucket = buckets.find((entry) => entry.models.includes(model));
  return bucket === undefined ? undefined : bucketIntervalMs(bucket);
}

/** 桶闸门：同桶所有模型共享的下一个可发起时刻（同步占位语义同 RequestSemaphore.nextStartAt） */
interface JudgeRateLimitGate {
  nextStartAt: number;
}

/** 进程级共享（module 单例）：模型 → 所在桶的闸门；同桶模型映射到同一对象（跨 run 生效） */
const modelGates = new Map<string, JudgeRateLimitGate>();

function gateFor(bucket: JudgeRateLimitBucket): JudgeRateLimitGate {
  for (const model of bucket.models) {
    const gate = modelGates.get(model);
    if (gate !== undefined) return gate;
  }
  const gate: JudgeRateLimitGate = { nextStartAt: 0 };
  for (const model of bucket.models) modelGates.set(model, gate);
  return gate;
}

/** 测试专用：清空进程级闸门占位状态（vitest 用例间隔离）；生产代码不得调用 */
export function resetJudgeRateLimitGatesForTest(): void {
  modelGates.clear();
}

/**
 * 直连评审请求发起闸门（directJudgeTextClient 唯一 HTTP 收口调用）：同一桶内相邻两次发起
 * 至少间隔 60000 / rpm 毫秒。无旁路——模型不在任何桶直接抛错（boot 校验本不该放行这种配置）。
 * abort 语义同 RequestSemaphore：发起前/占位后已取消即抛 signal.reason。
 */
export async function waitForJudgeRateLimit(
  buckets: readonly JudgeRateLimitBucket[],
  model: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error("作业已取消");
  const bucket = buckets.find((entry) => entry.models.includes(model));
  if (bucket === undefined) throw new Error(`评审模型 ${model} 未落在任何 judge.rate_limits 速率桶（无旁路直连）`);
  const gate = gateFor(bucket);
  const intervalMs = bucketIntervalMs(bucket);
  // 同步占位（两次 await 之间不会被插队）：按间隔依次排定发起时刻
  const startAt = Math.max(gate.nextStartAt, Date.now());
  gate.nextStartAt = startAt + intervalMs;
  if (startAt > Date.now()) await sleep(startAt - Date.now());
  if (signal?.aborted) throw signal.reason ?? new Error("作业已取消");
}
