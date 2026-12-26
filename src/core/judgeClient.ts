/**
 * Direct judge API only. Missing route and upstream failure never fall back to biz.
 *
 * 源：batch-runner/src/vendor/directJudgeTextClient.ts 照抄请求 / 响应 / SSE / 超时逻辑。
 * 唯一结构性改动：配置从 `config: PipelineConfig`（读 yaml：judgeRoutes / judgeRateLimits）
 * 改为函数入参 `config: DirectJudgeClientConfig`（baseUrl / apiKey / 速率桶清单），不读 yaml、不读 env。
 * 其依赖的 ReelgenBizTextError / OpenAIChatResponse 原定义于
 * batch-runner/src/vendor/reelgenBizTextClient.ts:50-58，随本文件照抄（错误类名保留，保证
 * 上层重试分类逻辑与生产同源）。
 */

import { waitForJudgeRateLimit, type JudgeRateLimitBucket } from "./judgeRateLimit.ts";

export interface OpenAIChatResponse {
  choices: Array<{ message: { content: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export class ReelgenBizTextError extends Error {
  constructor(message: string, public readonly retryable: boolean) {
    super(message);
    this.name = "ReelgenBizTextError";
  }
}

/** 直连评审请求配置（= 生产 config.judgeRoutes[model] + config.judgeRateLimits 的等价入参） */
export interface DirectJudgeClientConfig {
  /** 单模型直连路由：baseUrl（可带 /chat/completions 尾缀，会归一）+ apiKey */
  route: { baseUrl: string; apiKey: string };
  /** 速率硬上限桶（生产 yaml judge.rate_limits；无旁路，模型必须落在某个桶里） */
  rateLimits: readonly JudgeRateLimitBucket[];
}

export async function generateDirectJudgeText(
  config: DirectJudgeClientConfig,
  model: string,
  body: Record<string, unknown>,
  onCall?: () => void,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<OpenAIChatResponse> {
  const route = config.route;
  if (!route?.baseUrl || !route.apiKey) throw new Error(`评审模型 ${model} 缺 judge.models 直连配置`);
  const url = `${route.baseUrl.replace(/\/$/, "").replace(/\/chat\/completions$/, "")}/chat/completions`;
  // timeoutMs=0 关闭超时（大批次长生成，由作业层自担挂死风险）；缺省 10 分钟守卫不变
  const timeoutMs_ = timeoutMs === undefined ? 10 * 60 * 1000 : timeoutMs;
  // 速率硬上限收口（judge.rate_limits 按桶、进程级跨 run）：runner / 打标 / 意图挖掘三条直连路径
  // 都过这一处。闸门先于 onCall 计数与 fetch；传作业 signal（非含超时的 requestSignal）——
  // 取消即中止排队等待。超时守卫在闸门放行之后才构造，只罩住 fetch 本身：
  // 排队等待不占超时预算（此前守卫先于闸门构造，队列等待会被算进超时）
  await waitForJudgeRateLimit(config.rateLimits, model, signal);
  const timeout = timeoutMs_ > 0 ? AbortSignal.timeout(timeoutMs_) : null;
  const requestSignal = timeout ? (signal ? AbortSignal.any([signal, timeout]) : timeout) : signal;
  onCall?.();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream", Authorization: `Bearer ${route.apiKey}` },
      body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
      signal: requestSignal ?? null,
    });
    if (!response.ok) {
      const detail = (await response.text()).replace(/\b(?:sk|rk|ak)-[A-Za-z0-9._-]{8,}\b/gi, "[REDACTED]").slice(0, 240);
      throw new ReelgenBizTextError(`直连 ${model} HTTP ${response.status}: ${detail}`, response.status === 429 || response.status >= 500);
    }
    const content: string[] = [];
    let finishReason: string | null = null;
    let usage: OpenAIChatResponse["usage"];
    if (!response.body) throw new ReelgenBizTextError(`直连 ${model} 响应无 body`, true);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let remainder = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        remainder += decoder.decode(value, { stream: !done });
        const lines = remainder.split(/\r?\n/);
        remainder = done ? "" : lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          const chunk = JSON.parse(data) as { error?: unknown; choices?: Array<{ delta?: { content?: unknown }; finish_reason?: unknown }>; usage?: OpenAIChatResponse["usage"] };
          if (chunk.error)
            throw new ReelgenBizTextError(
              `直连 ${model} SSE 错误: ${JSON.stringify(chunk.error).replace(/\b(?:sk|rk|ak)-[A-Za-z0-9._-]{8,}\b/gi, "[REDACTED]").slice(0, 200)}`,
              false,
            );
          if (chunk.usage) usage = chunk.usage;
          for (const choice of chunk.choices ?? []) {
            if (typeof choice.delta?.content === "string") content.push(choice.delta.content);
            if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
          }
        }
        if (done) break;
      }
    } finally {
      reader.releaseLock();
    }
    if (finishReason !== "stop" || !Number.isFinite(usage?.prompt_tokens))
      throw new ReelgenBizTextError(`直连 ${model} 流不完整: finish_reason=${finishReason ?? "missing"}`, true);
    return { choices: [{ message: { content: content.join("") } }], ...(usage !== undefined ? { usage } : {}) };
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    if (error instanceof ReelgenBizTextError) throw error;
    if (timeout?.aborted) throw new ReelgenBizTextError(`直连 ${model} 请求超时 ${Math.round((timeoutMs_ ?? 0) / 60000)} 分钟`, true);
    throw new ReelgenBizTextError(`直连 ${model} 请求失败: ${error instanceof Error ? error.name : String(error)}`, true);
  }
}
