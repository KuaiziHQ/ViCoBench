/**
 * core 的输入快照：题库 + 案例 + 已有票行，全部在内存。
 *
 * 这是 core 规划函数（打标 / 打分 / 格打标）的唯一输入——core 不连 Mongo、不读文件、
 * 不读 yaml/env，把「生产 Mongo 查询」整体替换为「对这份快照的内存查找」。
 *
 * 行形状对齐（字段名逐字一致）：
 * - 题库三张表：open-pipeline/data/question_bank.json（question_bank_releases /
 *   question_bank_questions / question_bank_prompt_versions 的导出字段）；
 * - 案例：open-pipeline/data/cases.jsonl 的 CaseRow（复用 src/dataset/schema.ts，形状唯一真源）；
 * - 票行：open-pipeline/data/reference/votes_dim.jsonl / votes_qes.jsonl 的生产票文档
 *   （VoteDoc 形状复用 core/voteCodec.ts；`_id` 是导出保留的 Mongo 主键字符串，纯逻辑不用）。
 */

import type { CaseRow, GeneratedVideoRow } from "../dataset/schema.ts";
import type { VoteDoc } from "./voteCodec.ts";
import { MEDIA_TYPE_BY_ROLE, type VideoScoreReference } from "./videoScoreInput.ts";

export type { CaseRow, GeneratedVideoRow } from "../dataset/schema.ts";

// ---- 题库快照行（字段名 = question_bank.json 导出字段） -------------------------

export interface QuestionBankReleaseItem {
  question_id: string;
  prompt_version: number;
}

export interface QuestionBankReleaseRow {
  release_id: string;
  module: string;
  status: string;
  /** 题组协议标记：无该字段 / null = 老协议（生产源：question_bank_releases.protocol） */
  protocol?: string | null;
  /** 题组题目清单；生产无 items 的题组导出 null */
  items: readonly QuestionBankReleaseItem[] | null;
}

export interface QuestionBankQuestionRow {
  question_id: string;
  module: string;
  status: string;
  human_definition: { question_text: string };
  title?: string;
  description?: string;
  display_group?: string;
  created_at?: string;
  created_by?: string;
  /** V6 新建题目对应的旧题组同义题目 ID（scoreProtocols 维度表配套） */
  superseded_question_id?: string;
  required_dims?: unknown;
  publish_lower_bound?: unknown;
  restored_at?: string;
  restored_by?: string;
  retire_reason?: string;
}

export interface PromptVersionRow {
  question_id: string;
  prompt_version: number;
  machine_instruction: string;
}

export interface QuestionBankSnapshot {
  releases: readonly QuestionBankReleaseRow[];
  questions: readonly QuestionBankQuestionRow[];
  /** 键名沿用导出文件 question_bank.json 的顶层键（prompt_versions），数据可原样装入 */
  prompt_versions: readonly PromptVersionRow[];
}

// ---- 票行 / 总快照 -------------------------------------------------------------

/** 生产票文档形状（reference/*.jsonl 一致；_id 为导出保留字段，纯逻辑不读） */
export type PipelineVoteRow = VoteDoc & { _id?: string };

/**
 * core 的全部输入。cases 里每行的 generated_videos 即该案例的生成视频
 * （GeneratedVideoRow，复用数据集 schema；availability / origin 字段保留生产行为所需的过滤）。
 */
export interface PipelineInput {
  questionBank: QuestionBankSnapshot;
  cases: readonly CaseRow[];
  votes: readonly PipelineVoteRow[];
}

// ---- 题组协议读取（生产源：scoreProtocols.ts releaseProtocol，Mongo findOne → 快照查找） ----

/**
 * 读题组的协议标记。题组不存在 → 抛错（调用方不必再查一次题组）。
 * 缺省只认已批准题组（大库口径）；小库打分用候选题组，传 { approvedOnly: false }。
 * 题组没有 protocol 字段 → undefined（老协议）。
 */
export function releaseProtocol(
  input: PipelineInput,
  releaseId: string,
  module: "dim_applicability" | "video_score",
  options?: { approvedOnly?: boolean },
): string | undefined {
  const approvedOnly = options?.approvedOnly ?? true;
  const release = input.questionBank.releases.find(
    (row) => row.release_id === releaseId && row.module === module && (approvedOnly ? row.status === "approved" : true),
  );
  if (!release)
    throw new Error(
      approvedOnly
        ? `题组 ${releaseId} 不存在或未获批准（module=${module}）`
        : `题组 ${releaseId} 不存在（module=${module}）`,
    );
  const protocol = release.protocol;
  if (protocol === undefined || protocol === null) return undefined;
  if (typeof protocol !== "string" || protocol === "") throw new Error(`题组 ${releaseId} 的 protocol 非法`);
  return protocol;
}

// ---- unit 大字段取用（生产源：batch-runner/src/jobs/vlm/unitContent.ts 照抄其纯部分） ----

export interface UnitContentSource {
  getPrompt(caseId: string): Promise<string>;
  getRefs(caseId: string): Promise<VideoScoreReference[]>;
  /** 案例的生成输入参数（时长/比例/分辨率）；achievement-5 题面的「输入参数」用 */
  getInputParams(caseId: string): Promise<CaseInputParams>;
}

export interface CaseInputParams {
  duration?: number | string | undefined;
  aspectRatio?: string | undefined;
  resolution?: string | undefined;
}

/**
 * 从 case.input_raw.submit_params_json 取时长/比例/分辨率：只保留 number 或非空 string；
 * 字段缺失、不是 JSON、不是对象 → 空对象（题面写「未知」，不发明默认值）。
 * （快照版入参 = CaseRow.submit_params_json；生产版读 case.input_raw，解析逻辑逐字相同。）
 */
export function parseCaseInputParams(submitParamsJson: string | null | undefined): CaseInputParams {
  let parsed: unknown = submitParamsJson;
  if (typeof submitParamsJson === "string") {
    try {
      parsed = JSON.parse(submitParamsJson);
    } catch {
      return {};
    }
  }
  if (parsed === null || typeof parsed !== "object") return {};
  const source = parsed as Record<string, unknown>;
  const pickText = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? value : undefined);
  const pickNumber = (value: unknown) => (typeof value === "number" ? value : undefined);
  return {
    duration: pickNumber(source.duration) ?? pickText(source.duration),
    aspectRatio: pickText(source.aspect_ratio),
    resolution: pickText(source.resolution),
  };
}

/** 快照按输入对象缓存取用源（生产按 Db 实例 WeakMap 缓存；快照已在内存，去掉 LRU 上限） */
const sources = new WeakMap<PipelineInput, UnitContentSource>();

export function unitContentSource(input: PipelineInput): UnitContentSource {
  const existing = sources.get(input);
  if (existing) return existing;

  const casesById = new Map(input.cases.map((row) => [row.case_id, row]));
  const prompts = new Map<string, string>();
  const refs = new Map<string, VideoScoreReference[]>();
  const inputParams = new Map<string, CaseInputParams>();

  const source: UnitContentSource = {
    async getPrompt(caseId: string): Promise<string> {
      const hit = prompts.get(caseId);
      if (hit !== undefined) return hit;
      const prompt = String(casesById.get(caseId)?.prompt ?? "");
      prompts.set(caseId, prompt);
      return prompt;
    },
    async getRefs(caseId: string): Promise<VideoScoreReference[]> {
      const hit = refs.get(caseId);
      if (hit !== undefined) return hit;
      // 与生产 case_material 查询等价：按 material_index 升序、只留 reference_* 角色
      const list = (casesById.get(caseId)?.materials ?? [])
        .map((material) => ({ material, reference: { role: material.role, url: material.url } as VideoScoreReference }))
        .sort((left, right) => left.material.material_index - right.material.material_index)
        .map((entry) => entry.reference)
        .filter((reference) => MEDIA_TYPE_BY_ROLE[reference.role] !== undefined && reference.url);
      refs.set(caseId, list);
      return list;
    },
    async getInputParams(caseId: string): Promise<CaseInputParams> {
      const hit = inputParams.get(caseId);
      if (hit !== undefined) return hit;
      const params = parseCaseInputParams(casesById.get(caseId)?.submit_params_json);
      inputParams.set(caseId, params);
      return params;
    },
  };
  sources.set(input, source);
  return source;
}
