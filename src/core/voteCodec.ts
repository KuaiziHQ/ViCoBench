/**
 * 票的编码 / 解码 / 多数决（纯部分）。
 *
 * 源：batch-runner/src/jobs/judging/judgmentVotes.ts 照抄其纯部分；Mongo 写入
 * （insertVote / upsertFailureVote / clearFailureAudit / FailureAuditDoc /
 * FAILURE_AUDIT_COLLECTION）不搬——开源核心只吃内存票行，不落库。
 */

import { LABEL_APPLICABLE_CORE } from "./scoreProtocols.ts";

export type JudgeType = "industry" | "dim_applicability" | "video_score" | "edit_screen";
export interface VoteKey {
  case_id: string;
  scope: "large" | "small";
  judge_type: JudgeType;
  question_id: string;
  gen_model: string;
  judge_model: string;
  attempt: number;
}

export interface VoteDoc extends VoteKey {
  result?: number;
  reason?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  /** 题组 release（dims-v2/dims-v3…）：多数决按此隔离判定协议版本 */
  release_id?: string;
  failure?: { class: string; attempts: string[] };
  /** achievement-5 票随答案附加的字段（runner 从 answers[].fields 铺开落到票上）：时间码证据 / 受牵连维度编号 / 备注 */
  evidence?: unknown[];
  linked?: string[];
  note?: string | null;
  run_id: string;
}

export const VIDEO_RESULTS = ["pass", "fail"] as const;
/** 适用性票值 → 票码。0/1/2 为老协议；“适用且核心”=3 由 core-v6 打标新增，语义上是适用的子集 */
export const APPLICABILITY_RESULTS = ["", "适用", "不适用", LABEL_APPLICABLE_CORE] as const;

/** 行业票的 question_id：dimLabel 与合并打标 spec 共用 */
export const INDUSTRY_QUESTION_ID = "industry";

/** Industry codes are the 1-based positions in the approved instruction's category table. */
export function industryCategories(instruction: string): string[] {
  const section = instruction.match(/## 维度 1[^\n]*\n([\s\S]*?)(?=\n## 维度 2|$)/)?.[1];
  if (!section) throw new Error("行业题版缺类别表");
  const names = [...section.matchAll(/^\|\s*([^|]+?)\s*\|[^\n]*$/gm)]
    .map((match) => match[1]!.trim())
    .filter((name) => name !== "类目" && name !== "---" && !/^[- :]+$/.test(name));
  if (!names.length || new Set(names).size !== names.length) throw new Error("行业题版类别表为空或重复");
  return names;
}

export function encodeVote(type: JudgeType, value: string, categories?: readonly string[]): number {
  const code = type === "video_score" ? VIDEO_RESULTS.indexOf(value as (typeof VIDEO_RESULTS)[number]) + 1
    : type === "dim_applicability" || type === "edit_screen" ? APPLICABILITY_RESULTS.indexOf(value as (typeof APPLICABILITY_RESULTS)[number])
      : (categories?.indexOf(value) ?? -1) + 1;
  if (code <= 0) {
    throw new Error(`非法 ${type} 票值: ${value}`);
  }
  return code;
}

export function decodeVote(type: JudgeType, code: number, categories?: readonly string[]): string | undefined {
  return type === "video_score" ? VIDEO_RESULTS[code - 1] : type === "dim_applicability" || type === "edit_screen" ? APPLICABILITY_RESULTS[code] : categories?.[code - 1];
}

/**
 * 多数决（语义唯一真源 = viewer/src/lib/directJudgment.ts majorityFromCounts，逐字同步；
 * 两处副本禁止分叉，改动必须两侧同步并跑真库回归）。
 * 同一 result 码须有 ≥2 个【不同 judge_model】的票，且严格多于任何其他码 → 返回该码；
 * 平票 / 不足两票 / 同模型重复行 → null。无 first-vote 回退、无假多数决。
 */
export function majorityFromCounts(counts: readonly { result: number | null; judge_model: string }[]): number | null {
  const judgesByCode = new Map<number, Set<string>>();
  for (const c of counts) {
    if (c.result === null || c.result === undefined) continue;
    const judges = judgesByCode.get(c.result) ?? new Set<string>();
    judges.add(c.judge_model);
    judgesByCode.set(c.result, judges);
  }
  let bestCode: number | null = null;
  let bestCount = 0;
  let tie = false;
  for (const [code, judges] of judgesByCode) {
    if (judges.size > bestCount) {
      bestCode = code;
      bestCount = judges.size;
      tie = false;
    } else if (judges.size === bestCount) {
      tie = true;
    }
  }
  if (bestCode === null || bestCount < 2 || tie) return null;
  return bestCode;
}

/** 带重评轮次的一票：同一评审可能有多行，attempt 大的是重评后的新票 */
export interface AttemptedVote {
  judge_model: string;
  result: number | null;
  attempt?: number;
}

/**
 * 分片单评审跑法下的合票（2026-11-27 用户定案）。result 为 null 的行不计；
 * 同一评审有多行时以 attempt 最大的一行为准（缺 attempt 视为 1）；
 * 只有一个评审投过票 → 直接采用它的票码；多个评审 → 走 majorityFromCounts（平票或不足两票 → null）；
 * 没有有效票 → null。
 */
export function majorityOrSingleVote(votes: readonly AttemptedVote[]): number | null {
  const latestByJudge = new Map<string, number>();
  // attempt 升序遍历、同评审后写覆盖 → 每个评审只留 attempt 最大的一行
  for (const vote of [...votes].sort((left, right) => (left.attempt ?? 1) - (right.attempt ?? 1))) {
    if (vote.result !== null) latestByJudge.set(vote.judge_model, vote.result);
  }
  if (latestByJudge.size === 0) return null;
  if (latestByJudge.size === 1) return [...latestByJudge.values()][0] ?? null;
  return majorityFromCounts([...latestByJudge].map(([judge_model, result]) => ({ judge_model, result })));
}
