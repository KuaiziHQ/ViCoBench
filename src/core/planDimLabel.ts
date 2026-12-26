/**
 * 打标（dim_applicability / industry）规划核心：题面装载、wire schema、解码、按题组协议选 spec。
 *
 * 源（三文件合一）：
 * - batch-runner/src/jobs/vlm/dimLabel.ts：loadSpec / labelText / dimLabelWireSchema /
 *   decodeDimLabelResponse / makeDimLabelSpec —— Mongo 查询全部换成 core/input.ts 快照查找；
 * - batch-runner/src/jobs/vlm/dimLabelCore.ts：makeApplicabilityCoreSpec / resolveDimLabelSpec
 *   —— releaseProtocol 读快照；
 * - batch-runner/src/jobs/vlm/dimLabelWithIndustry.ts：makeApplicabilityCoreIndustrySpec ——
 *   行为逐字照抄。
 *
 * wire 形状（与重构前 labelJobs 契约逐字一致）：
 *   industry          → { "industry": "<类别名>", "reason": "..." }
 *   dim_applicability → { "dims": {"<题目ID>": "适用"|"不适用"}, "reasons": {"<题目ID>": "..."} }
 *
 * Dataset：题组定义来自快照题库（已批准题组 → active 题目 → 机器提示版）；
 * dim_applicability 校验 dimKeys=video_score active 题目 ID（维度词表已退役）。
 */

import type { VlmJobSpec, VlmQuestion, VlmUnit, VlmAnswer, VlmDataset } from "./types.ts";
import type { PipelineInput } from "./input.ts";
import { unitContentSource, type UnitContentSource } from "./input.ts";
import type { VoteKey } from "./voteCodec.ts";
import { buildJudgeMediaParts } from "./videoScoreInput.ts";
import { INDUSTRY_QUESTION_ID, industryCategories } from "./voteCodec.ts";
import { RetryableJudgeResultError } from "./types.ts";
import {
  CORE_LABEL_VALUES,
  LABEL_PROTOCOL_APPLICABILITY_CORE,
  LABEL_PROTOCOL_APPLICABILITY_CORE_INDUSTRY,
} from "./scoreProtocols.ts";
import { releaseProtocol } from "./input.ts";

const APPLICABLE = ["适用", "不适用"] as const;

// ---- params -----------------------------------------------------------------

export interface DimLabelParams {
  releaseId: string;
  dimKeys?: string[];
  questionVersions?: { question_id: string; prompt_version: number }[];
  caseIds?: string[];
}

// ---- Dataset：题组定义 ------------------------------------------------------

interface LabelSpec {
  instruction: string;
  /** industry 只有 ["industry"]；dim_applicability 是所选维度键 */
  questionIds: string[];
  /** industry 的类别表（题面解析而来）；dim 为空 */
  categories: string[];
}

/** 装载题组定义（生产 loadSpec 的快照版：findOne → 数组查找，校验与错误消息逐字保留） */
export function loadSpec(
  input: PipelineInput,
  type: "industry" | "dim_applicability",
  params: DimLabelParams,
): LabelSpec {
  const release = input.questionBank.releases.find(
    (row) => row.release_id === params.releaseId && row.module === type && row.status === "approved",
  );
  if (!release || !Array.isArray(release.items) || release.items.length !== 1)
    throw new Error(`${type} 必须选择含一条判定指令的已批准 release`);

  const item = release.items[0] as { question_id: string; prompt_version: number };
  const expectedKeys = type === "industry" ? ["industry"] : params.dimKeys ?? [];

  if (
    params.questionVersions &&
    (params.questionVersions.length !== expectedKeys.length ||
      params.questionVersions.some(
        (v, i) => v.question_id !== expectedKeys[i] || v.prompt_version !== item.prompt_version,
      ))
  )
    throw new Error("标签题版与启动预览不一致");

  const question = input.questionBank.questions.find(
    (row) => row.question_id === item.question_id && row.module === type && row.status === "active",
  );
  if (!question) throw new Error(`题目 ${item.question_id} 非 active`);

  const version = input.questionBank.prompt_versions.find(
    (row) => row.question_id === item.question_id && row.prompt_version === item.prompt_version,
  );
  const instruction = String(version?.machine_instruction ?? "");
  if (!instruction) throw new Error(`题目 ${item.question_id} 缺固定机器提示版`);

  if (type === "industry")
    return { instruction, questionIds: ["industry"], categories: industryCategories(instruction) };

  // 题级适用性：校验 question_id 而非 dim_key，judgment.question_id 写真实题目 ID
  const keys = params.dimKeys ?? [];
  const activeQuestions = input.questionBank.questions.filter(
    (row) => keys.includes(row.question_id) && row.module === "video_score" && row.status === "active",
  );
  if (activeQuestions.length !== keys.length || new Set(keys).size !== keys.length)
    throw new Error("题目子集含未 active、非 video_score 或重复题目 ID");
  return { instruction, questionIds: keys, categories: [] };
}

// ---- Dataset：评估单元 ------------------------------------------------------

/**
 * 生产 loadDataset（dimLabel.ts:110-152）的快照版：
 * 池 = 快照 cases（导出即冻结集；生产 intake.evaluable ∩ freeze/caseIds → 这里只做 caseIds 过滤）；
 * 只取 availability="usable" 的视频；prompt 为空的案例不成单元；poolSize = 案例数。
 */
function loadDataset(input: PipelineInput, params: DimLabelParams): VlmDataset {
  const allowed = params.caseIds?.length ? new Set(params.caseIds) : null;
  const caseIds = input.cases
    .map((row) => row.case_id)
    .filter((caseId) => allowed === null || allowed.has(caseId));
  if (!caseIds.length) return { units: [], poolSize: 0 };

  const caseById = new Map(input.cases.map((row) => [row.case_id, row]));
  const units: VlmUnit[] = [];
  for (const caseId of caseIds) {
    const row = caseById.get(caseId);
    // prompt 内容为空的案例不成单元（生产 = case.input_raw.prompt 非空字符串集合）
    if (row === undefined || row.prompt === "") continue;
    for (const video of row.generated_videos) {
      if (video.availability !== "usable") continue;
      if (!caseId || !video.gen_model || !video.url) continue;
      units.push({ caseId, genModel: video.gen_model, videoUrl: video.url });
    }
  }
  return { units, poolSize: caseIds.length };
}

// ---- 文本块（与重构前 labelJobs.judgeUnit 逐字一致） ------------------------

function labelText(type: "industry" | "dim_applicability", spec: LabelSpec, prompt: string): string {
  const selected =
    type === "industry"
      ? spec.instruction
      : `${spec.instruction}\n只回答所选题目：${spec.questionIds.join("、")}`;
  return `${selected.replaceAll("{prompt}", prompt)}\n生成任务 prompt：${prompt}\n逐项给出 result 与 reason。`;
}

// ---- wire schema / 解码 ------------------------------------------------------

/**
 * dim_applicability 系的 wire schema：dims 每题取值限定 allowedValues，reasons 每题一句理由。
 * 老打标（适用/不适用）与 core-v6（三值）共用，取值是唯一差别。
 */
export function dimLabelWireSchema(
  questions: readonly VlmQuestion[],
  allowedValues: readonly string[],
  name: string,
): Record<string, unknown> {
  const properties = {
    dims: {
      type: "object",
      properties: Object.fromEntries(
        questions.map((q) => [q.id, { type: "string", enum: [...allowedValues] }]),
      ),
      required: questions.map((q) => q.id),
      additionalProperties: false,
    },
    reasons: {
      type: "object",
      properties: Object.fromEntries(questions.map((q) => [q.id, { type: "string" }])),
      required: questions.map((q) => q.id),
      additionalProperties: false,
    },
  };
  return {
    type: "json_schema",
    json_schema: {
      name,
      strict: true,
      schema: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
    },
  };
}

/** dim_applicability 系的解码：每题取值必须在 allowedValues 内、理由必须是字符串，否则抛可重试错误。 */
export function decodeDimLabelResponse(
  raw: unknown,
  questions: readonly VlmQuestion[],
  allowedValues: readonly string[],
): VlmAnswer {
  const obj = (Array.isArray(raw) && raw.length === 1 ? raw[0] : raw) as Record<string, unknown>;
  const dims = obj?.dims as Record<string, unknown> | undefined;
  const reasons = obj?.reasons as Record<string, unknown> | undefined;
  const answers: VlmAnswer["answers"] = {};
  for (const q of questions) {
    const value = String(dims?.[q.id] ?? "");
    if (!allowedValues.includes(value) || typeof reasons?.[q.id] !== "string")
      throw new RetryableJudgeResultError(
        `维度 ${q.id} 响应不符合 schema（取值须为 ${allowedValues.join("/")}）: ${JSON.stringify(obj)?.slice(0, 120) ?? "missing"}`,
      );
    answers[q.id] = { result: value, reason: String(reasons[q.id]) };
  }
  return { answers };
}

// ---- Spec 工厂 --------------------------------------------------------------

export function makeDimLabelSpec(type: "industry" | "dim_applicability"): VlmJobSpec {
  // load() 解析出的题组定义，供 buildContent / responseSchema / categories 共用
  let current: LabelSpec = { instruction: "", questionIds: [], categories: [] };
  // 大字段惰性取用源（load 时绑定快照；buildContent 按需取 prompt/refs）
  let content: UnitContentSource | null = null;

  return {
    judgeType: type,
    scope: "large",

    async load(input, params) {
      const p = params as DimLabelParams;
      current = loadSpec(input, type, p);
      content = unitContentSource(input);
      const dataset = loadDataset(input, p);
      // 题面按 questionIds 展开成 VlmQuestion；text 就是整段判定指令，
      // instruction 留空（该题组无独立的机器细化层）
      const questions: VlmQuestion[] = current.questionIds.map((id) => ({
        id,
        text: current.instruction,
        instruction: "",
        promptVersion: 1,
      }));
      return { questions, dataset };
    },

    async buildContent(model, unit, _questions, signal) {
      if (!content) throw new Error("spec 未 load：unitContentSource 缺失");
      const prompt = unit.prompt ?? (await content.getPrompt(unit.caseId));
      const refs = unit.refs ?? (await content.getRefs(unit.caseId));
      const parts = await buildJudgeMediaParts(model, refs, unit.videoUrl, signal);
      parts.push({ type: "text", text: labelText(type, current, prompt) });
      return parts;
    },

    responseSchema(questions) {
      if (type === "industry") {
        const properties = {
          industry: { type: "string", enum: current.categories },
          reason: { type: "string" },
        };
        return {
          type: "json_schema",
          json_schema: {
            name: "industry",
            strict: true,
            schema: {
              type: "object",
              properties,
              required: Object.keys(properties),
              additionalProperties: false,
            },
          },
        };
      }
      return dimLabelWireSchema(questions, APPLICABLE, type);
    },

    decodeResponse(raw, questions): VlmAnswer {
      const obj = (Array.isArray(raw) && raw.length === 1 ? raw[0] : raw) as Record<
        string,
        unknown
      >;

      if (type === "industry") {
        const value = String(obj?.industry ?? "");
        if (!current.categories.includes(value) || typeof obj?.reason !== "string")
          throw new RetryableJudgeResultError(
            `行业响应不符合 schema: ${JSON.stringify(obj)?.slice(0, 120) ?? "missing"}`,
          );
        return { answers: { industry: { result: value, reason: String(obj.reason) } } };
      }

      return decodeDimLabelResponse(raw, questions, APPLICABLE);
    },

    resultValue(answer, questionId) {
      return answer.answers[questionId]?.result ?? "";
    },

    // industry 票值是类别名，encodeVote 需要类别表
    categories() {
      return type === "industry" ? current.categories : undefined;
    },

    voteKey(unit, questionId, attempt): Omit<VoteKey, "judge_model"> {
      return {
        case_id: unit.caseId,
        scope: "large",
        judge_type: type,
        question_id: questionId,
        gen_model: unit.genModel,
        attempt,
      };
    },
  };
}

// ---- core-v6 三值打标（源：dimLabelCore.ts） ----------------------------------

/**
 * core-v6 打标 spec（题组 protocol = "applicability-core"）：一遍打标回答两件事——
 * 维度是否适用、适用的是否核心要求维度。
 *
 * 装载、素材装配、落票键全部复用 makeDimLabelSpec("dim_applicability")；这里只把 wire 的取值
 * 从两值扩成三值。票值经 encodeVote("dim_applicability", …) 落票码：适用=1、不适用=2、适用且核心=3。
 * 打标提示词来自题组 core-v6 的机器细化（数据，不在代码里）。
 */
export function makeApplicabilityCoreSpec(): VlmJobSpec {
  const base = makeDimLabelSpec("dim_applicability");
  return {
    ...base,
    responseSchema: (questions) => dimLabelWireSchema(questions, CORE_LABEL_VALUES, "dim_applicability_core"),
    decodeResponse: (raw, questions) => decodeDimLabelResponse(raw, questions, CORE_LABEL_VALUES),
  };
}

/**
 * 打标作业按题组协议选 spec：industry 不分流；dim_applicability 看题组 protocol——
 * 无 protocol = 老协议（适用/不适用），applicability-core = core-v6 三值，
 * applicability-core-industry = 合并打标（行业 + 三值维度一次调用），其他值拒绝。
 */
export async function resolveDimLabelSpec(
  input: PipelineInput,
  type: "industry" | "dim_applicability",
  releaseId: string,
): Promise<VlmJobSpec> {
  if (type !== "dim_applicability") return makeDimLabelSpec(type);
  const protocol = releaseProtocol(input, releaseId, "dim_applicability");
  if (protocol === undefined) return makeDimLabelSpec(type);
  if (protocol === LABEL_PROTOCOL_APPLICABILITY_CORE) return makeApplicabilityCoreSpec();
  if (protocol === LABEL_PROTOCOL_APPLICABILITY_CORE_INDUSTRY) return makeApplicabilityCoreIndustrySpec();
  throw new Error(`题组 ${releaseId} 的 protocol「${protocol}」不适用于打标作业`);
}

// ---- 合并打标（源：dimLabelWithIndustry.ts） ----------------------------------

/**
 * 合并打标 spec（题组 protocol = "applicability-core-industry"）：一次调用同时回答行业类目
 * 与 31 个维度的「不适用 / 适用 / 适用且核心」，落 1 张 industry 票 + 31 张 dim_applicability 票。
 *
 * 在现有打标 spec 外面包一层，只多出行业这一道题：评估单元、请求题面、维度题的票键全部沿用；
 * 行业题的题目文本就是题组指令全文（打标 spec 展开题面时 text = 指令），类目表从指令的
 * 「## 维度 1」段解析。打标提示词来自题组 dim-v6-industry（数据，不在代码里）。
 */

/** 维度题 = 题目清单里除行业题以外的全部 */
const dimensionQuestions = (questions: readonly VlmQuestion[]): VlmQuestion[] =>
  questions.filter((question) => question.id !== INDUSTRY_QUESTION_ID);

/** 维度的三值 wire 上并入行业两个字段（strict schema：properties 与 required 同步） */
function wireWithIndustry(wire: Record<string, unknown>, categories: readonly string[]): Record<string, unknown> {
  const jsonSchema = wire.json_schema as { schema: { properties: Record<string, unknown>; required: string[] } };
  const properties = {
    ...jsonSchema.schema.properties,
    industry: { type: "string", enum: [...categories] },
    industry_reason: { type: "string" },
  };
  return {
    ...wire,
    json_schema: { ...jsonSchema, schema: { ...jsonSchema.schema, properties, required: Object.keys(properties) } },
  };
}

export function makeApplicabilityCoreIndustrySpec(): VlmJobSpec {
  const label = makeDimLabelSpec("dim_applicability");
  let categories: string[] = [];

  return {
    ...label,

    async load(input, params) {
      const loaded = await label.load(input, params);
      const instruction = loaded.questions[0]!.text;
      categories = industryCategories(instruction);
      const industryQuestion: VlmQuestion = { id: INDUSTRY_QUESTION_ID, text: instruction, instruction: "", promptVersion: 1 };
      return { ...loaded, questions: [...loaded.questions, industryQuestion] };
    },

    responseSchema(questions) {
      const wire = dimLabelWireSchema(dimensionQuestions(questions), CORE_LABEL_VALUES, "dim_applicability_core_industry");
      return wireWithIndustry(wire, categories);
    },

    decodeResponse(raw, questions): VlmAnswer {
      const obj = (Array.isArray(raw) && raw.length === 1 ? raw[0] : raw) as Record<string, unknown>;
      const industry = String(obj?.industry ?? "");
      if (!categories.includes(industry) || typeof obj?.industry_reason !== "string")
        throw new RetryableJudgeResultError(`行业响应不符合 schema: ${JSON.stringify(obj).slice(0, 120)}`);
      return {
        answers: {
          ...decodeDimLabelResponse(raw, dimensionQuestions(questions), CORE_LABEL_VALUES).answers,
          [INDUSTRY_QUESTION_ID]: { result: industry, reason: String(obj.industry_reason) },
        },
      };
    },

    // 行业票值是类目名，encodeVote 需要类目表
    categories: () => categories,

    voteKey(unit, questionId, attempt): Omit<VoteKey, "judge_model"> {
      return {
        ...label.voteKey(unit, questionId, attempt),
        judge_type: questionId === INDUSTRY_QUESTION_ID ? "industry" : "dim_applicability",
      };
    },
  };
}
