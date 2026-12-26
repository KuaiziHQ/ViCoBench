/**
 * VLM 作业规格接口：每种打分/打标作业实现这一个接口，不重写调度、并发、重试、落账。
 *
 * 类比：
 *   VlmJobSpec   = torch Dataset + forward()
 *   runVlmJob()  = DataLoader + Trainer（适配层，不在开源 core 内）
 *
 * 新增一种作业 = 新建一个 spec 文件实现 VlmJobSpec，在适配层注册。
 *
 * 契约边界：spec 拥有**完整的 VLM 请求内容与返回形状**，调度层只负责
 * model 选择 / 并发 / 重试 / 幂等 / 落账。调度层不拼任何业务文本。
 *
 * 源：batch-runner/src/jobs/vlm/types.ts 照抄；去掉 Mongo / 账本引用——
 * load 的 db: Db 参数换成 PipelineInput 快照；postRun（JobContext + 计数器落账）不搬。
 */

import type { PipelineInput } from "./input.ts";
import type { VoteKey, JudgeType } from "./voteCodec.ts";
import type { VideoScoreReference } from "./videoScoreInput.ts";

// ---- Dataset ----------------------------------------------------------------

/**
 * 一道题的完整定义。装载层把 questions 原样交给 spec.buildContent，
 * 由 spec 决定怎么拼进请求文本。
 */
export interface VlmQuestion {
  id: string;
  /** 人工固定题面 */
  text: string;
  /** 机器执行细化 */
  instruction: string;
  /** 用于稳定 run 身份的版本号；不进 VLM prompt */
  promptVersion: number;
}

/**
 * 一个评估单元：一条 case × 一个生成视频。
 * 调度层对每个 unit 展开 judgeModels 循环。
 */
export interface VlmUnit {
  caseId: string;
  /** judgment.gen_model */
  genModel: string;
  /** 生成视频 URL，undefined = 仅凭参考素材打分（如 editScreen） */
  videoUrl?: string;
  /** 原始 prompt。生产装载期不驻留内容（2026-11-24 根治）：spec.buildContent 经
   *  unitContentSource(input).getPrompt 按 case_id 惰性取；仅个别小规模作业或测试直接内联。 */
  prompt?: string;
  /** 参考素材，按原序排列。同上不驻留：buildContent 经 getRefs 惰性取。 */
  refs?: VideoScoreReference[];
  /** 本单元适用的题目子集（按适用性票多数决；undefined = 全部题目） */
  questionIds?: string[];
  /** 生成本视频的实测时长（秒）：generated_video.duration_seconds，由量时长回填写入；achievement-5 题面的 {DUR} 用 */
  durationSeconds?: number;
  /** 打标多数决判为“适用且核心”的题目（core-v6）；achievement-5 题面的 {CORE_DIMS} 用 */
  coreQuestionIds?: string[];
}

/** 加载结果：units 供调度层迭代，poolSize 供计数器 */
export interface VlmDataset {
  units: VlmUnit[];
  poolSize: number;
}

// ---- Forward fn -------------------------------------------------------------

/**
 * 可重试的判定结果错误（形状不符 / 视频未被读取）。
 * 生产源：batch-runner/src/jobs/judging/judgeSupport.ts RetryableJudgeResultError 逐字照抄
 * （开源侧无 judgeSupport 模块，随 spec 契约就近安放）。
 */
export class RetryableJudgeResultError extends Error {
  constructor(
    message: string,
    readonly promptTokens?: number | undefined,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "RetryableJudgeResultError";
  }
}

/**
 * 单 unit 的归一化答案：question_id → { result: 票值字符串; reason }。
 * result 由 spec 从各自的 wire 形状里摘出来，调度层不认识 wire 细节。
 */
export interface VlmAnswer {
  /** fields = 随票落库的协议专用附加字段（如证据）。不得覆盖票键字段，落票以票键为准 */
  answers: Record<string, { result: string; reason: string; fields?: Record<string, unknown> }>;
}

// ---- Spec 接口 --------------------------------------------------------------

export interface VlmJobSpec {
  /** judgment.judge_type */
  judgeType: JudgeType;

  /** judgment.scope */
  scope: "large" | "small";

  /**
   * Dataset：加载题目和评估单元。
   * 只做快照读取和数据组装，不调 VLM，不写任何东西。
   */
  load(input: PipelineInput, params: unknown): Promise<{ questions: VlmQuestion[]; dataset: VlmDataset }>;

  /**
   * Forward fn：组装**完整的** VLM 请求 content 数组（含媒体 + 文本）。
   * 调度层直接把它作为 messages[0].content 发出，不再追加任何内容。
   */
  buildContent(
    model: string,
    unit: VlmUnit,
    questions: VlmQuestion[],
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]>;

  /**
   * JSON schema，作为 response_format 传给模型。
   * 每种作业的 wire 形状由这里定义，调度层不干预。
   */
  responseSchema(questions: VlmQuestion[]): Record<string, unknown>;

  /**
   * 解码 VLM 返回的原始 JSON → 归一 VlmAnswer。
   * 形状不符抛 RetryableJudgeResultError，调度层会重试。
   * unit 可选：需要按单元上下文做校验的 spec（如 V7 备料的 span 子串校验）用它取
   * buildContent 阶段算好的原文；老 spec 不接第三参，行为不变。
   */
  decodeResponse(raw: unknown, questions: VlmQuestion[], unit?: VlmUnit): VlmAnswer;

  /**
   * 从归一答案取某题的票值字符串，供 encodeVote 使用。
   * 大多数 spec 就是 answers[questionId].result；有映射的 spec 可覆盖。
   */
  resultValue(answer: VlmAnswer, questionId: string): string;

  /**
   * encodeVote 需要的类别表（industry 用；其他作业返回 undefined）。
   * 来自 load() 解析出的题面，不是硬编码常量。
   */
  categories?(): readonly string[] | undefined;

  /**
   * 构建 VoteKey，不含 judge_model（调度层填）。
   */
  voteKey(unit: VlmUnit, questionId: string, attempt: number): Omit<VoteKey, "judge_model">;

  /**
   * 票值 → 票码的协议专用编码（可选）。缺省 = encodeVote(judgeType, value, categories)。
   */
  encodeResult?(value: string): number;

  /**
   * 并入 VLM 请求体的协议专用参数（可选），如输出上限、温度。缺省不加；与调度层固定字段冲突时以调度层为准。
   */
  requestParams?(): Record<string, unknown>;
}

// ---- runner params（与 spec 解耦，调度层直接读） ------------------------------

/** 调度层需要的调度级参数，从 job params 里提取，不进 spec */
export interface VlmRunnerParams {
  judgeModels: string[];
  /** 入参显式并发（未传 = undefined，由部署级并发兜底） */
  concurrency?: number;
  /** 部署级并发缺省（来自部署配置，requiredInt 保证显式） */
  configConcurrency: number;
  attempt: number;
  rejudge: boolean;
  /** 题组 release（dims-v2/dims-v3…）：随票行落 release_id，供多数决按版本隔离 */
  releaseId?: string;
  /** 同一评审相邻两次请求发起的最小间隔（毫秒），错峰启动；缺省 0 = 不限 */
  minRequestIntervalMs?: number;
}
