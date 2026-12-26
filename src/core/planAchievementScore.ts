/**
 * 打分（video_score / achievement-5）规划核心：题面装载、评估单元、适用性门控、
 * wire schema、解码、达成度题面模板与按题组协议选 spec。
 *
 * 源（两文件合一）：
 * - batch-runner/src/jobs/vlm/videoScore.ts：VIDEO_VERDICTS / loadQuestions / loadDataset /
 *   questionText / makeVideoScoreSpec —— Mongo 查询全部换成 core/input.ts 快照查找
 *   （票集合拆分 knownVoteCollections / unionWithCollections 与按案例分批读取是
 *   Mongo 侧内存优化，快照版对 votes 数组单遍归并，计数与判据逐字对应）；
 * - batch-runner/src/jobs/vlm/achievementScore.ts：ACHIEVEMENT_REQUEST_PARAMS / 题面模板 /
 *   buildAchievementPrompt / achievementResponseSchema / decodeAchievementResponse /
 *   attachCoreQuestionIds / makeAchievementScoreSpec / resolveVideoScoreSpec ——
 *   逐字照抄，仅 Mongo 点查换快照。
 *
 * wire 形状（与重构前 video_score 契约一致）：
 *   {
 *     "<question_id>": { "result": "pass" | "fail", "reason": "..." },
 *     ...
 *   }
 */

import type { VlmAnswer, VlmJobSpec, VlmQuestion, VlmUnit, VlmDataset } from "./types.ts";
import { RetryableJudgeResultError } from "./types.ts";
import type { PipelineInput } from "./input.ts";
import {
  releaseProtocol,
  unitContentSource,
  type CaseInputParams,
  type PromptVersionRow,
  type UnitContentSource,
} from "./input.ts";
import { decodeVote, type VoteKey } from "./voteCodec.ts";
import { isApplicableLabel } from "./scoreProtocols.ts";
import {
  ACHIEVEMENT_DIMENSIONS,
  ACHIEVEMENT_SCORES,
  ACHIEVEMENT_STATES,
  SCORE_PROTOCOL_ACHIEVEMENT_5,
  encodeAchievementResult,
  type AchievementDimension,
} from "./scoreProtocols.ts";
import { buildJudgeMediaParts, MEDIA_TYPE_BY_ROLE, type VideoScoreReference } from "./videoScoreInput.ts";
import { coreDimensionsFromVotes } from "./coreDimensions.ts";

/** video_score 票值枚举（与重构前 videoScoreJob 内联字面量一致，不依赖 voteCodec 导出） */
const VIDEO_VERDICTS = ["pass", "fail"] as const;

// ---- params -----------------------------------------------------------------

export interface VideoScoreParams {
  scope: "large" | "small";
  releaseId?: string;
  questionIds?: string[];
  questionVersions?: { question_id: string; prompt_version: number }[];
  caseIds?: string[];
  genModel?: string;
  /** 适用性门控专用 release：dim_applicability 票所在题组（如 dims-V4）。
   *  不传 = 门控读取跨全部适用票（历史行为）；传入 = 严格按该 release 读票，
   *  且任一案例在该 release 无适用票时硬失败（杜绝静默全量挂题的废票回归）。 */
  applicabilityReleaseId?: string;
  /** 分片单评审跑法：每个案例只由一个评审打标、打分。打开后核心维度旁路“至少两个评审”的多数决。
   *  缺省关闭 = 多评审多数决，原逻辑不变。 */
  singleJudge?: boolean;
}

type SelectedItem = { question_id: string; prompt_version: number };

// ---- Dataset：题目 ----------------------------------------------------------

/** 生产 loadQuestions（videoScore.ts:81-137）的快照版：题组 → active 题目 → 机器提示版，校验与错误消息逐字保留 */
export function loadQuestions(input: PipelineInput, p: VideoScoreParams): VlmQuestion[] {
  const release = p.releaseId
    ? input.questionBank.releases.find(
        (row) =>
          row.release_id === p.releaseId &&
          row.module === "video_score" &&
          (p.scope === "large" ? row.status === "approved" : true),
      ) ?? null
    : null;
  if (p.releaseId && !release)
    throw new Error(`评分题组 ${p.releaseId} 不存在或未获大库批准`);

  const items: SelectedItem[] | null = release
    ? release.items
      ? [...release.items]
      : null
    : (p.questionVersions ?? (p.questionIds ?? []).map((question_id) => ({ question_id, prompt_version: 0 })));

  if (
    release &&
    p.questionVersions &&
    (p.questionVersions.length !== (items?.length ?? 0) ||
      (items ?? []).some(
        (item, i) =>
          item.question_id !== p.questionVersions![i]?.question_id ||
          item.prompt_version !== p.questionVersions![i]?.prompt_version,
      ))
  )
    throw new Error("题组版本与预览快照不一致");

  if (!items || !items.length) throw new Error("评分题组未包含题目");

  const result: VlmQuestion[] = [];
  for (const item of items) {
    const q = input.questionBank.questions.find(
      (row) => row.question_id === item.question_id && row.module === "video_score" && row.status === "active",
    );
    const text = String(q?.human_definition?.question_text ?? "");
    if (!text) throw new Error(`题目 ${item.question_id} 未发布或缺人工固定题面`);

    // 生产 findOne(..., { sort: { prompt_version: -1 } })：指定版本精确匹配，未指定（0）取最新版
    const candidates = input.questionBank.prompt_versions.filter(
      (row) =>
        row.question_id === item.question_id &&
        (item.prompt_version ? row.prompt_version === item.prompt_version : true),
    );
    const pv = candidates.reduce<PromptVersionRow | null>(
      (best, row) => (best === null || row.prompt_version > best.prompt_version ? row : best),
      null,
    );
    const instruction = String(pv?.machine_instruction ?? "");
    if (!instruction) throw new Error(`题目 ${item.question_id} 缺机器执行细化`);

    result.push({
      id: item.question_id,
      text,
      instruction,
      promptVersion: Number(pv?.prompt_version ?? 0),
    });
  }
  return result;
}

// ---- Dataset：评估单元 ------------------------------------------------------

/** 生产 loadDataset（videoScore.ts:140-295）的快照版；适用性门控语义逐字对应（见 applyApplicabilityGate） */
export function loadDataset(
  input: PipelineInput,
  p: VideoScoreParams,
  questions: VlmQuestion[],
): VlmDataset {
  // 案例池：生产 large = intake.evaluable（+caseIds/freeze），small = freeze ∩ freeze_item.kept
  // （+caseIds）；快照 cases = 导出冻结集（kept 口径），只做 caseIds 过滤。
  const allowedCaseIds = p.caseIds?.length ? new Set(p.caseIds) : null;
  const caseIds = input.cases
    .map((row) => row.case_id)
    .filter((caseId) => allowedCaseIds === null || allowedCaseIds.has(caseId));

  const poolSize = caseIds.length;

  const caseById = new Map(input.cases.map((row) => [row.case_id, row]));
  const units: VlmUnit[] = [];
  for (const caseId of caseIds) {
    const caseRow = caseById.get(caseId);
    if (caseRow === undefined) continue;
    for (const video of caseRow.generated_videos) {
      // 生产 videoFilter：availability="usable"；large 不再按 origin 设限
      // （2026-12-04 用户定案：paired_gen 配对视频同池进大库打分）；small 仍只认 paired_gen
      if (video.availability !== "usable") continue;
      if (p.scope === "small" && video.origin !== "paired_gen") continue;
      if (p.genModel && video.gen_model !== p.genModel) continue;
      // prompt 为空的案例不成单元（生产 promptOkIds = input_raw.prompt 非空字符串集合）
      if (caseRow.prompt === "" || !video.url || !video.gen_model) continue;
      const durationSeconds =
        typeof video.duration_seconds === "number" && video.duration_seconds > 0 ? video.duration_seconds : undefined;
      units.push({
        caseId,
        genModel: video.gen_model,
        videoUrl: video.url,
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      });
    }
  }

  applyApplicabilityGate(input, caseIds, units, questions, p);
  return { units, poolSize };
}

/**
 * 适用性多数决：逐案例逐题读 dim_applicability 成功票，严格多数"适用"才进本单元题集。
 * 案例完全无票 → 不挂 questionIds（全量题目，兼容历史/校准口径）；单题票平或无票 → 该题不问。
 * （生产源 videoScore.ts:213-293：非严格模式跨全部适用票读；严格模式只读该题组的票；
 * 生产按案例分批查、算完即丢是 Mongo 侧内存优化，快照版对 votes 单遍归并，计数结果相同。）
 */
function applyApplicabilityGate(
  input: PipelineInput,
  caseIds: readonly string[],
  units: VlmUnit[],
  questions: readonly VlmQuestion[],
  p: VideoScoreParams,
): void {
  const qids = new Set(questions.map((q) => q.id));
  const caseFilter = new Set(caseIds);
  const caseVoteSeen = new Set<string>();
  const votes = new Map<string, Map<number, number>>();
  for (const vote of input.votes) {
    if (vote.scope !== p.scope) continue;
    if (vote.judge_type !== "dim_applicability") continue;
    if (!caseFilter.has(vote.case_id)) continue;
    if (!qids.has(vote.question_id)) continue;
    if (p.applicabilityReleaseId && vote.release_id !== p.applicabilityReleaseId) continue;
    if (vote.failure !== undefined) continue;
    if (vote.result === undefined) continue;
    const key = `${vote.case_id}\u0000${vote.question_id}`;
    const byResult = votes.get(key) ?? new Map<number, number>();
    byResult.set(vote.result, (byResult.get(vote.result) ?? 0) + 1);
    votes.set(key, byResult);
    caseVoteSeen.add(vote.case_id);
  }

  const unitsByCase = new Map<string, VlmUnit[]>();
  for (const unit of units) {
    const list = unitsByCase.get(unit.caseId);
    if (list) list.push(unit);
    else unitsByCase.set(unit.caseId, [unit]);
  }
  for (const caseId of caseIds) {
    if (!caseVoteSeen.has(caseId)) continue;
    const applicable: string[] = [];
    for (const q of questions) {
      const byResult = votes.get(`${caseId}\u0000${q.id}`);
      if (!byResult) continue;
      let top: number | undefined;
      let topN = 0;
      let total = 0;
      for (const [r, n] of byResult) {
        total += n;
        if (n > topN) {
          top = r;
          topN = n;
        }
      }
      if (top !== undefined && topN * 2 > total && isApplicableLabel(decodeVote("dim_applicability", top)))
        applicable.push(q.id);
    }
    for (const unit of unitsByCase.get(caseId) ?? []) unit.questionIds = applicable;
  }
  // 严格模式：显式传入 applicabilityReleaseId 时，没有打标票的案例不挂题（questionIds = []，执行时整体跳过）。
  // 守卫原意不变——杜绝 2026-11-26 事故里"无票 = 全量题目静默兜底"的废票（402 格 / 1,206 票）：不挂题就不可能出废票。
  // 2026-11-27 用户定案：个别案例打不上标（评审服务硬拒等）不能让整片 run 失败；
  // 只有全部案例都无票（打标没跑 / 题组传错）才硬失败。
  if (p.applicabilityReleaseId) {
    const missing = units.filter((u) => !caseVoteSeen.has(u.caseId));
    if (units.length > 0 && missing.length === units.length)
      throw new Error(
        `适用性标签缺失: ${missing.length}/${units.length} 案例在 ${p.applicabilityReleaseId} 无 dim_applicability 票——打标未跑或题组传错，拒绝打分`,
      );
    for (const unit of missing) unit.questionIds = [];
  }
}

/** 题面文本块：与重构前 videoScoreJob.judgeUnit 逐字一致 */
function questionText(questions: VlmQuestion[], prompt: string): string {
  return `原始 prompt：${prompt}\n生成结果是参考素材之后的最后一段视频。\n逐题判断以下人工固定问题；机器细化不得替代题义：\n${questions
    .map((q) => `[${q.id}] ${q.text}\n机器执行细化：${q.instruction}`)
    .join("\n")}`;
}

// ---- 老 spec：pass/fail 打分（源：videoScore.ts makeVideoScoreSpec） -----------

export function makeVideoScoreSpec(scope: "large" | "small"): VlmJobSpec {
  // 大字段惰性取用源（load 时绑定快照；buildContent 按需取 prompt/refs）
  let content: UnitContentSource | null = null;
  return {
    judgeType: "video_score",
    scope,

    async load(input, params) {
      const p = { ...(params as VideoScoreParams), scope };
      content = unitContentSource(input);
      const questions = loadQuestions(input, p);
      const dataset = loadDataset(input, p, questions);
      return { questions, dataset };
    },

    async buildContent(model, unit, questions, signal) {
      if (!content) throw new Error("spec 未 load：unitContentSource 缺失");
      const prompt = unit.prompt ?? (await content.getPrompt(unit.caseId));
      const refs = unit.refs ?? (await content.getRefs(unit.caseId));
      const parts = await buildJudgeMediaParts(model, refs, unit.videoUrl, signal);
      parts.push({ type: "text", text: questionText(questions, prompt) });
      return parts;
    },

    responseSchema(questions) {
      const answer = {
        type: "object",
        properties: {
          result: { type: "string", enum: [...VIDEO_VERDICTS] },
          reason: { type: "string" },
        },
        required: ["result", "reason"],
        additionalProperties: false,
      };
      return {
        type: "json_schema",
        json_schema: {
          name: "video_score",
          strict: true,
          schema: {
            type: "object",
            properties: Object.fromEntries(questions.map((q) => [q.id, answer])),
            required: questions.map((q) => q.id),
            additionalProperties: false,
          },
        },
      };
    },

    decodeResponse(raw, questions): VlmAnswer {
      const obj = (Array.isArray(raw) && raw.length === 1 ? raw[0] : raw) as Record<
        string,
        unknown
      >;
      const answers: VlmAnswer["answers"] = {};
      for (const q of questions) {
        const a = obj?.[q.id] as { result?: unknown; reason?: unknown } | undefined;
        if (
          !a ||
          !VIDEO_VERDICTS.includes(String(a.result) as (typeof VIDEO_VERDICTS)[number]) ||
          typeof a.reason !== "string"
        ) {
          throw new RetryableJudgeResultError(
            `评分题 ${q.id} 响应不符合 schema: ${JSON.stringify(a)?.slice(0, 120) ?? "missing"}`,
          );
        }
        answers[q.id] = { result: String(a.result), reason: a.reason };
      }
      return { answers };
    },

    resultValue(answer, questionId) {
      return answer.answers[questionId]?.result ?? "";
    },

    voteKey(unit, questionId, attempt): Omit<VoteKey, "judge_model"> {
      return {
        case_id: unit.caseId,
        scope,
        judge_type: "video_score",
        question_id: questionId,
        gen_model: unit.genModel,
        attempt,
      };
    },
  };
}

// ---- achievement-5（源：achievementScore.ts） ---------------------------------

/**
 * achievement-5 的请求参数。temperature 0 便于同一题复判可比。
 * 不设 max_tokens（用户定案 2026-11-27）：一次打分实测输出 6k–30k token（带推理的评审把推理也算进额度），
 * 设 12000 会截断维度清单——冒烟实证 wand 回「18 项只回 9 项」，自检拒绝、重试耗尽。输出上限交给评审服务自身的缺省。
 */
export const ACHIEVEMENT_REQUEST_PARAMS: Readonly<Record<string, unknown>> = {
  temperature: 0,
};

export const NO_CORE_DIMENSIONS_NOTICE = "（本案例打标未判出核心维度）";
const UNKNOWN_INPUT_PARAM = "未知";
const ASSET_NOUN_BY_MEDIA_TYPE: Record<"image" | "video" | "audio", string> = {
  image: "图片",
  video: "视频",
  audio: "音频",
};

// ---- 题面 --------------------------------------------------------------------

const ACHIEVEMENT_PROMPT_TEMPLATE = `你是视频生成结果的审片打分员。你的任务不是写影评，也不是找缺陷，而是按下面列出的固定维度，
给这条生成视频对题目要求的达成程度打分，并给出可核查的证据。

【题目】
用户 prompt 原文：
<<<
{PROMPT}
>>>

输入参数：
{PARAMS}

参考素材（按本次传入顺序编号）：
{ASSET_TABLE}

核心要求维度（打标阶段已声明，打分后不得调整）：{CORE_DIMS}

【判定规则】
1. 本次列出的维度都已由打标判定为适用，每个维度都要打分。只评 prompt 里明确要求的，
   以及维度定义里列出的通用质量规则，不要自己加要求。
2. 每个维度给 1–5 的达成度分：
   - 5 完全达成：该维度全部要求被执行，每项有正向证据，无可辨瑕疵；
   - 4 大部分达成：核心要求被满足，仅存在不影响观看的小瑕疵（暂停放大才注意）；
   - 3 基本达成：主要要求可见且成立，但存在肉眼/实听可辨的不足；
   - 2 部分达成：仅次要要求被满足，核心要求大部分未执行；
   - 1 未达成：该维度核心要求基本未执行。
   先找「做到了什么」的证据定档，再核对有无把它拉低的事实。5 分要有正向观察，
   「没看到问题」不是 5 分；3 分及以下同样必须指出具体不足事实与时间码。
3. 只有两种情况可以不打分：待确认（题目或素材本身有歧义，不算模型得分）；证据不足（采样或听辨不够，不要猜）。
   这两种不算分、不进分母，并在 note 里写清原因。
4. 同一个可观察事实只影响主维度得分；受牵连的维度编号写进 linked，不重复扣分。
5. 单帧事实不能写成持续区间。抽样看到的写 precision=sampled。
6. 声音结论必须来自对视频音轨的实际听辨。
7. 不要因为整体好看抬分，也不要为了找问题压分。
8. 时间码用秒，保留一位小数；视频总时长 {DUR} 秒。

【维度】（本次只评以下维度，按此顺序各出一项）
{DIMENSIONS}

【输出】
只返回一个 JSON 对象，不要 Markdown 代码围栏，不要解释，不要分析过程，所有文字用中文：
{"dimensions": [{"id": "维度编号", "score": 1到5的整数或null, "state": "待确认"或"证据不足"或null,
  "evidence": [{"start": 起始秒, "end": 结束秒, "precision": "observed或sampled", "what": "看到或听到的具体事实", "ref": "prompt 原文片段或素材编号如 @图片1"}],
  "linked": ["受牵连的维度编号"], "note": null或一句备注}]}
dimensions 必须恰好覆盖上面列出的每个维度，一个不漏、不重复。正常项给 score、state 为 null、至少一条证据；
待确认或证据不足的维度 score 为 null、state 填该状态、evidence 为空数组、note 写清原因。`;

export interface AchievementPromptInput {
  prompt: string;
  inputParams: CaseInputParams;
  refs: readonly VideoScoreReference[];
  coreQuestionIds: readonly string[];
  durationSeconds: number;
  questions: readonly VlmQuestion[];
}

/** 31 维的题面顺序；题目 id 不在对照表内 = 题组不能用于本协议，直接报错 */
const DIMENSION_INDEX: ReadonlyMap<string, number> = new Map(
  ACHIEVEMENT_DIMENSIONS.map((dimension, index) => [dimension.questionId, index]),
);

function dimensionIndexOf(questionId: string): number {
  const index = DIMENSION_INDEX.get(questionId);
  if (index === undefined) throw new Error(`题目 ${questionId} 不在 31 维对照表内，不能用于 achievement-5`);
  return index;
}

function dimensionOf(questionId: string): AchievementDimension {
  return ACHIEVEMENT_DIMENSIONS[dimensionIndexOf(questionId)]!;
}

function questionsInDimensionOrder(questions: readonly VlmQuestion[]): VlmQuestion[] {
  return [...questions].sort((a, b) => dimensionIndexOf(a.id) - dimensionIndexOf(b.id));
}

function describeInputParams(params: CaseInputParams): string {
  const shown = (value: number | string | undefined) => (value === undefined ? UNKNOWN_INPUT_PARAM : String(value));
  return `时长 ${shown(params.duration)} 秒；比例 ${shown(params.aspectRatio)}；分辨率 ${shown(params.resolution)}`;
}

/** 素材编号与 buildJudgeMediaParts 的媒体顺序一致：参考素材原序，图片/视频/音频各自从 1 计数 */
function describeReferenceAssets(refs: readonly VideoScoreReference[]): string {
  const seen: Record<"image" | "video" | "audio", number> = { image: 0, video: 0, audio: 0 };
  const lines: string[] = [];
  for (const reference of refs) {
    const mediaType = MEDIA_TYPE_BY_ROLE[reference.role];
    if (!mediaType) continue;
    seen[mediaType] += 1;
    const noun = ASSET_NOUN_BY_MEDIA_TYPE[mediaType];
    lines.push(`@${noun}${seen[mediaType]}：参考${noun}`);
  }
  return lines.length > 0 ? lines.join("\n") : "（无参考素材）";
}

function describeCoreDimensions(coreQuestionIds: readonly string[]): string {
  if (coreQuestionIds.length === 0) return NO_CORE_DIMENSIONS_NOTICE;
  return [...coreQuestionIds]
    .map((questionId) => ({
      index: dimensionIndexOf(questionId),
      label: `${dimensionOf(questionId).code} ${dimensionOf(questionId).name}`,
    }))
    .sort((a, b) => a.index - b.index)
    .map((item) => item.label)
    .join("、");
}

function listDimensions(questions: readonly VlmQuestion[]): string {
  return questionsInDimensionOrder(questions)
    .map((question) => {
      const dimension = dimensionOf(question.id);
      return `${dimension.code} ${dimension.name}：${question.instruction}`;
    })
    .join("\n");
}

const PROMPT_PLACEHOLDER_VALUES: Record<string, (input: AchievementPromptInput) => string> = {
  PROMPT: (input) => input.prompt,
  PARAMS: (input) => describeInputParams(input.inputParams),
  ASSET_TABLE: (input) => describeReferenceAssets(input.refs),
  CORE_DIMS: (input) => describeCoreDimensions(input.coreQuestionIds),
  DUR: (input) => input.durationSeconds.toFixed(1),
  DIMENSIONS: (input) => listDimensions(input.questions),
};

/** 单遍替换六个占位符：用户 prompt 里即使出现“{DUR}”这类字样也不会被二次替换 */
export function buildAchievementPrompt(input: AchievementPromptInput): string {
  return ACHIEVEMENT_PROMPT_TEMPLATE.replace(
    /\{(PROMPT|PARAMS|ASSET_TABLE|CORE_DIMS|DUR|DIMENSIONS)\}/g,
    (_match, name: keyof typeof PROMPT_PLACEHOLDER_VALUES) => PROMPT_PLACEHOLDER_VALUES[name]!(input),
  );
}

// ---- 输出 schema --------------------------------------------------------------

const EVIDENCE_PRECISIONS = ["observed", "sampled"] as const;

export function achievementResponseSchema(questions: readonly VlmQuestion[]): Record<string, unknown> {
  const evidence = {
    type: "object",
    properties: {
      start: { type: "number" },
      end: { type: "number" },
      precision: { type: "string", enum: [...EVIDENCE_PRECISIONS] },
      what: { type: "string" },
      ref: { type: "string" },
    },
    required: ["start", "end", "precision", "what", "ref"],
    additionalProperties: false,
  };
  const dimension = {
    type: "object",
    properties: {
      id: { type: "string", enum: questionsInDimensionOrder(questions).map((question) => dimensionOf(question.id).code) },
      score: { type: ["integer", "null"], enum: [...ACHIEVEMENT_SCORES.map(Number), null] },
      state: { type: ["string", "null"], enum: [...ACHIEVEMENT_STATES, null] },
      evidence: { type: "array", items: evidence },
      linked: { type: "array", items: { type: "string" } },
      note: { type: ["string", "null"] },
    },
    required: ["id", "score", "state", "evidence", "linked", "note"],
    additionalProperties: false,
  };
  return {
    type: "json_schema",
    json_schema: {
      name: "achievement_score",
      strict: true,
      schema: {
        type: "object",
        properties: { dimensions: { type: "array", items: dimension } },
        required: ["dimensions"],
        additionalProperties: false,
      },
    },
  };
}

// ---- 写盘前自检（标准流程第⑦步）-----------------------------------------------

type WireDimension = Record<string, unknown> & { id: unknown; score: unknown; state: unknown; evidence: unknown; linked: unknown; note: unknown };
interface WireEvidence {
  start: number;
  end: number;
  precision: string;
  what: string;
  ref: string;
}

function selfCheckFailure(code: string, detail: string): RetryableJudgeResultError {
  return new RetryableJudgeResultError(`维度 ${code} 未过写盘自检: ${detail}`);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function decodeEvidence(code: string, entry: WireDimension): WireEvidence[] {
  if (!Array.isArray(entry.evidence) || entry.evidence.length === 0)
    throw selfCheckFailure(code, "打分项至少一条证据");
  return entry.evidence.map((item) => {
    const { start, end, precision, what, ref } = (item ?? {}) as Record<string, unknown>;
    if (
      typeof start !== "number" || typeof end !== "number" ||
      !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end
    )
      throw selfCheckFailure(code, "证据时间码须满足 0 ≤ 起始 ≤ 结束");
    if (typeof precision !== "string" || !(EVIDENCE_PRECISIONS as readonly string[]).includes(precision))
      throw selfCheckFailure(code, "证据 precision 须为 observed/sampled");
    if (!isNonEmptyString(what)) throw selfCheckFailure(code, "证据缺事实描述");
    if (typeof ref !== "string") throw selfCheckFailure(code, "证据 ref 须为字符串");
    return { start, end, precision, what, ref };
  });
}

function decodeDimension(code: string, entry: WireDimension): VlmAnswer["answers"][string] {
  if (!Array.isArray(entry.linked) || entry.linked.some((item) => typeof item !== "string"))
    throw selfCheckFailure(code, "linked 须为字符串数组");
  if (entry.note !== null && typeof entry.note !== "string")
    throw selfCheckFailure(code, "note 须为字符串或 null");
  const linked = entry.linked as string[];
  const note = entry.note as string | null;

  if (entry.score !== null) {
    const score = entry.score;
    if (typeof score !== "number" || !Number.isInteger(score) || score < 1 || score > 5)
      throw selfCheckFailure(code, "score 须为 1–5 的整数");
    if (entry.state !== null) throw selfCheckFailure(code, "打分项的 state 须为 null");
    const evidence = decodeEvidence(code, entry);
    const summary = evidence.map((item) => `${item.start.toFixed(1)}–${item.end.toFixed(1)}秒 ${item.what}`).join("；");
    return {
      result: String(score),
      reason: note ? `${summary}；备注：${note}` : summary,
      fields: { evidence, linked, note },
    };
  }

  const state = entry.state;
  if (typeof state !== "string" || !(ACHIEVEMENT_STATES as readonly string[]).includes(state))
    throw selfCheckFailure(code, "未打分项的 state 须为 待确认/证据不足");
  if (!isNonEmptyString(note)) throw selfCheckFailure(code, "特殊状态项须在 note 写明原因");
  if (!Array.isArray(entry.evidence) || entry.evidence.length !== 0)
    throw selfCheckFailure(code, "特殊状态项不应带证据");
  return { result: state, reason: note, fields: { evidence: [], linked, note } };
}

/** 维度清单必须与本单元题集一一对应；打分项有证据、特殊状态有原因。任一条不过即抛可重试错误，不写盘。 */
export function decodeAchievementResponse(raw: unknown, questions: readonly VlmQuestion[]): VlmAnswer {
  const obj = (Array.isArray(raw) && raw.length === 1 ? raw[0] : raw) as { dimensions?: unknown } | null | undefined;
  const dimensions = obj?.dimensions;
  if (!Array.isArray(dimensions) || dimensions.length !== questions.length)
    throw new RetryableJudgeResultError(
      `维度清单未过写盘自检: 应为 ${questions.length} 项，实际 ${Array.isArray(dimensions) ? dimensions.length : "非数组"}`,
    );

  const questionByCode = new Map<string, VlmQuestion>();
  for (const question of questions) questionByCode.set(dimensionOf(question.id).code, question);

  const answers: VlmAnswer["answers"] = {};
  const seen = new Set<string>();
  for (const entry of dimensions as WireDimension[]) {
    const code = String(entry?.id);
    const question = questionByCode.get(code);
    if (!question) throw selfCheckFailure(code, "不属于本单元维度");
    if (seen.has(question.id)) throw selfCheckFailure(code, "重复出现");
    seen.add(question.id);
    answers[question.id] = decodeDimension(code, entry);
  }
  return { answers };
}

// ---- 核心维度（来自 core-v6 打标）----------------------------------------------

/** 每个单元挂上核心维度（按 31 维顺序）；多数决规则与报告脚本共用 coreDimensionsFromVotes */
async function attachCoreQuestionIds(
  input: PipelineInput,
  scope: "large" | "small",
  labelReleaseId: string,
  units: VlmUnit[],
  questions: readonly VlmQuestion[],
  singleJudge: boolean,
): Promise<void> {
  const coreByCase = coreDimensionsFromVotes(input.votes, {
    labelReleaseIds: [labelReleaseId],
    scope,
    caseIds: [...new Set(units.map((unit) => unit.caseId))],
    questionIds: questions.map((question) => question.id),
    singleJudge,
  });
  for (const unit of units) {
    const coreQuestions = new Set(coreByCase.get(unit.caseId) ?? []);
    unit.coreQuestionIds = questions
      .filter((question) => coreQuestions.has(question.id))
      .sort((a, b) => dimensionIndexOf(a.id) - dimensionIndexOf(b.id))
      .map((question) => question.id);
  }
}

// ---- Spec 工厂 ----------------------------------------------------------------

export function makeAchievementScoreSpec(scope: "large" | "small"): VlmJobSpec {
  let content: UnitContentSource | null = null;
  return {
    // judgeType / scope / resultValue / voteKey 与老 spec 是同一份实现
    ...makeVideoScoreSpec(scope),

    async load(input, params) {
      const p = { ...(params as VideoScoreParams), scope };
      if (!p.applicabilityReleaseId)
        throw new Error("achievement-5 打分必须指定 applicabilityReleaseId（core-v6 打标题组）：核心维度来自打标");
      content = unitContentSource(input);
      const questions = loadQuestions(input, p);
      const dataset = loadDataset(input, p, questions);
      await attachCoreQuestionIds(input, scope, p.applicabilityReleaseId, dataset.units, questions, p.singleJudge === true);
      return { questions, dataset };
    },

    async buildContent(model, unit, questions, signal) {
      if (!content) throw new Error("spec 未 load：unitContentSource 缺失");
      if (!(unit.durationSeconds !== undefined && unit.durationSeconds > 0))
        throw new Error(
          `视频时长未量: ${unit.caseId}/${unit.genModel} 缺 generated_video.duration_seconds，需先跑量时长回填`,
        );
      const prompt = unit.prompt ?? (await content.getPrompt(unit.caseId));
      const refs = unit.refs ?? (await content.getRefs(unit.caseId));
      // 媒体件与老 spec 完全一致：参考素材原序 → 整段生成视频
      const parts = await buildJudgeMediaParts(model, refs, unit.videoUrl, signal);
      parts.push({
        type: "text",
        text: buildAchievementPrompt({
          prompt,
          inputParams: await content.getInputParams(unit.caseId),
          refs,
          coreQuestionIds: unit.coreQuestionIds ?? [],
          durationSeconds: unit.durationSeconds,
          questions,
        }),
      });
      return parts;
    },

    responseSchema: achievementResponseSchema,
    decodeResponse: decodeAchievementResponse,
    encodeResult: encodeAchievementResult,
    requestParams: () => ({ ...ACHIEVEMENT_REQUEST_PARAMS }),
  };
}

/**
 * 打分作业按题组协议选 spec：未指定题组或题组无 protocol → 老 spec（pass/fail）；
 * achievement-5 → 达成度打分；其他值拒绝。大库只认已批准题组，小库用候选题组。
 */
export async function resolveVideoScoreSpec(
  input: PipelineInput,
  scope: "large" | "small",
  releaseId: string | undefined,
): Promise<VlmJobSpec> {
  if (releaseId === undefined) return makeVideoScoreSpec(scope);
  const protocol = releaseProtocol(input, releaseId, "video_score", { approvedOnly: scope === "large" });
  if (protocol === undefined) return makeVideoScoreSpec(scope);
  if (protocol === SCORE_PROTOCOL_ACHIEVEMENT_5) return makeAchievementScoreSpec(scope);
  throw new Error(`题组 ${releaseId} 的 protocol「${protocol}」不适用于打分作业`);
}
