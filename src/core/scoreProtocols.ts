/**
 * 判定协议单源（V6 达成度打分）：题组协议标记、打标取值、打分票码、31 维对照表。
 *
 * 协议开关在题组文档 question_bank_releases.protocol：
 *   - "applicability-core"（core-v6）：打标一遍出两个结论，取值三选一；
 *   - "applicability-core-industry"（dim-v6-industry）：合并打标——一次调用同时出行业票与 core 三值维度票；
 *   - "achievement-5"（qes-v6）：1–5 达成度打分 + 两种例外状态（待确认 / 证据不足）。
 *     适用性已由打标判定，打分只问适用维度，不设 N/A——评审答 N/A 视为回答不合格。
 *   题组没有 protocol 字段 = 老协议（适用/不适用；pass/fail），行为不变。
 *
 * 票码互不重叠：老 video_score 票码只有 1（pass）、2（fail）；achievement-5 用 11–15 与 21–22。
 * 读票必须带 release_id 判断协议，禁止把 11–15 解释成 pass/fail。
 *
 * V6 的 31 道题是新建题目（ID 带 v6_ 前缀），不沿用旧题组的题目 ID：票的身份是
 * (案例, scope, 题目, 生成模型, 评审, attempt)，不含题组——同一评审在旧题组打过的票，会让
 * 新题组的请求被当成已完成跳过（2026-11-27 冒烟实证：ep 在 61% 案例上缺席）。新协议必须配新题目。
 *
 * 源：batch-runner/src/jobs/judging/scoreProtocols.ts 逐字照抄；唯一删改 = releaseProtocol（读 Mongo
 * question_bank_releases）——快照版移至 core/input.ts（releaseProtocol(input, …)），错误消息逐字保留。
 */

/** V6 题目 ID 前缀 */
const V6_QUESTION_ID_PREFIX = "v6_";

/** 去掉 V6 前缀后的维度名（与旧题组的同义题目 ID 相同；种子脚本按旧题复制人类定义时用） */
export function dimensionBaseIdOf(questionId: string): string {
  return questionId.startsWith(V6_QUESTION_ID_PREFIX) ? questionId.slice(V6_QUESTION_ID_PREFIX.length) : questionId;
}

function dimension(base: string, code: string, name: string, group: AchievementGroup): AchievementDimension {
  return { questionId: V6_QUESTION_ID_PREFIX + base, code, name, group };
}

export const LABEL_PROTOCOL_APPLICABILITY_CORE = "applicability-core";
/** 合并打标题组 dim-v6-industry：一次调用同时出行业票与 core 三值维度票 */
export const LABEL_PROTOCOL_APPLICABILITY_CORE_INDUSTRY = "applicability-core-industry";
export const SCORE_PROTOCOL_ACHIEVEMENT_5 = "achievement-5";

// ---- core-v6 打标取值（wire 与票值同一字符串） --------------------------------

export const LABEL_NOT_APPLICABLE = "不适用";
export const LABEL_APPLICABLE = "适用";
/** 适用且是核心要求维度：语义上是“适用”的子集 */
export const LABEL_APPLICABLE_CORE = "适用且核心";
export const CORE_LABEL_VALUES = [LABEL_NOT_APPLICABLE, LABEL_APPLICABLE, LABEL_APPLICABLE_CORE] as const;

/** 门控、准入判断适用性一律用本函数；“适用且核心”算适用。禁止写 `=== "适用"`。 */
export function isApplicableLabel(value: string | undefined): boolean {
  return value === LABEL_APPLICABLE || value === LABEL_APPLICABLE_CORE;
}

// ---- achievement-5 打分票值 → 票码 -------------------------------------------

export const ACHIEVEMENT_SCORES = ["1", "2", "3", "4", "5"] as const;
/** 打分时的例外状态（wire 与票值同一字符串）。不设 N/A：适用性由 core-v6 打标判定，不适用的维度不进打分题面。 */
export const ACHIEVEMENT_STATE_UNCLEAR = "待确认";
export const ACHIEVEMENT_STATE_INSUFFICIENT = "证据不足";
export const ACHIEVEMENT_STATES = [ACHIEVEMENT_STATE_UNCLEAR, ACHIEVEMENT_STATE_INSUFFICIENT] as const;
/** 票值：维度分 "1"–"5"，或例外状态 */
export type AchievementResult = (typeof ACHIEVEMENT_SCORES)[number] | (typeof ACHIEVEMENT_STATES)[number];

/** 票值 → 票码。Record<AchievementResult, …> 让编译器保证七个取值一个不漏 */
export const ACHIEVEMENT_RESULT_CODES: Readonly<Record<AchievementResult, number>> = {
  "1": 11,
  "2": 12,
  "3": 13,
  "4": 14,
  "5": 15,
  "待确认": 21,
  "证据不足": 22,
};

const RESULT_BY_CODE: ReadonlyMap<number, AchievementResult> = new Map(
  (Object.entries(ACHIEVEMENT_RESULT_CODES) as [AchievementResult, number][]).map(([result, code]) => [code, result]),
);

export function encodeAchievementResult(value: string): number {
  const code = (ACHIEVEMENT_RESULT_CODES as Record<string, number | undefined>)[value];
  if (code === undefined) throw new Error(`非法 achievement-5 票值: ${value}`);
  return code;
}

export function decodeAchievementResult(code: number): AchievementResult | undefined {
  return RESULT_BY_CODE.get(code);
}

/** 票码是维度分（11–15） */
export function isAchievementScoreCode(code: number): boolean {
  return code >= ACHIEVEMENT_RESULT_CODES["1"] && code <= ACHIEVEMENT_RESULT_CODES["5"];
}

/** 票码是例外状态（21–22） */
export function isAchievementStateCode(code: number): boolean {
  return code >= ACHIEVEMENT_RESULT_CODES["待确认"] && code <= ACHIEVEMENT_RESULT_CODES["证据不足"];
}

// ---- 31 维对照表：题目 ID ↔ 题面编号 / 名称 / 分组 ---------------------------

/** A 指令遵循、B 素材与主体、C 画面、D 声音、E 表演、F 编辑必评、G 编辑场景 */
export type AchievementGroup = "A" | "B" | "C" | "D" | "E" | "F" | "G";

export interface AchievementDimension {
  questionId: string;
  /** 题面里的维度编号：生成 X1–X22，编辑 E1–E9 */
  code: string;
  name: string;
  group: AchievementGroup;
}

export const ACHIEVEMENT_DIMENSIONS: readonly AchievementDimension[] = [
  dimension("key_action_event", "X1", "关键动作与事件", "A"),
  dimension("hard_constraints", "X2", "硬约束与禁止项", "A"),
  dimension("multi_shot_structure", "X3", "多镜头结构与脚本顺序", "A"),
  dimension("camera_lens_composition", "X4", "机位·运镜·景别·构图", "A"),
  dimension("text_subtitle_brand", "X5", "文字·字幕·品牌", "A"),
  dimension("character_identity_consistency", "X6", "人物身份一致性", "B"),
  dimension("styling_asset_consistency", "X7", "造型与资产一致性", "B"),
  dimension("reference_scope_integrity", "X8", "参考素材职责与串入", "B"),
  dimension("subject_count_attribution", "X9", "主体数量与角色归属", "B"),
  dimension("spatial_orientation", "X10", "空间关系与朝向", "C"),
  dimension("scene_environment", "X11", "场景与环境", "C"),
  dimension("background_continuity", "X12", "背景连续性", "C"),
  dimension("body_object_structure", "X13", "人体与物体结构", "C"),
  dimension("physics_causality", "X14", "物理与因果", "C"),
  dimension("temporal_stability", "X15", "时间稳定性", "C"),
  dimension("motion_quality", "X16", "运动质量", "C"),
  dimension("imaging_clarity", "X17", "成像质量", "C"),
  dimension("aesthetics_style", "X18", "美学与画风", "C"),
  dimension("dialogue_voice", "X19", "对白与音色", "D"),
  dimension("lip_sync_av_sync", "X20", "口型与音画同步", "D"),
  dimension("music_sfx_mix", "X21", "音乐·音效·混音", "D"),
  dimension("performance_expression", "X22", "表演与面部表情", "E"),
  dimension("edit_instruction_accuracy", "E1", "编辑准确性", "F"),
  dimension("edit_temporal_consistency", "E2", "时序一致性", "F"),
  dimension("edit_region_preservation", "E3", "非编辑区域保持", "F"),
  dimension("edit_visual_quality", "E4", "视觉质量", "F"),
  dimension("edit_style_consistency", "E5", "风格一致性", "G"),
  dimension("edit_material_lighting", "E6", "材质/光影物理性", "G"),
  dimension("edit_motion_fidelity", "E7", "动作保真度", "G"),
  dimension("edit_multi_instruction", "E8", "多指令协调性", "G"),
  dimension("edit_camera_fidelity", "E9", "运镜保真度", "G"),
];

export const ACHIEVEMENT_GROUPS: readonly AchievementGroup[] = ["A", "B", "C", "D", "E", "F", "G"];

export const ACHIEVEMENT_DIMENSION_BY_QUESTION_ID: ReadonlyMap<string, AchievementDimension> = new Map(
  ACHIEVEMENT_DIMENSIONS.map((dimension) => [dimension.questionId, dimension]),
);
