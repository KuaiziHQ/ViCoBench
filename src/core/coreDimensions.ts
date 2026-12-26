/**
 * 打标题组（如 core-v6）的打标结论读取：≥2 个不同评审判“适用且核心”的题目，即该案例的核心维度。
 * 打分装载（achievementScore）、计分读取（caseScores）与报告脚本共用这一份多数决，禁止各写一套。singleJudge（分片单评审跑法）时旁路“≥2 个评审”。
 * 传多套题组时同一次读取按清单匹配：同一（案例, 题目）的票跨题组一起数评审，评审按 judge_model 去重。
 *
 * 源：batch-runner/src/jobs/judging/coreDimensions.ts 只搬纯判定。生产版经 Mongo aggregate
 * 跨集合读票（loadCoreDimensions(db, …)）；开源版吃输入快照的票行数组
 * （coreDimensionsFromVotes(votes, …)），$match → 逐行过滤、$group+$addToSet → Map<键, Set<评审>>，
 * 多数决语义逐条对应（生产源码行号见各注释）。
 */

import { encodeVote } from "./voteCodec.ts";
import { LABEL_APPLICABLE_CORE } from "./scoreProtocols.ts";
import type { PipelineVoteRow } from "./input.ts";

export interface CoreDimensionFilter {
  /** 打标题组（如 core-v6）的 release_id 清单；传多套时新旧题组一起算（如 core-v6,dim-v6-industry） */
  labelReleaseIds: readonly string[];
  scope?: "large" | "small";
  /** 不传 = 不限案例 */
  caseIds?: readonly string[];
  /** 不传 = 不限题目 */
  questionIds?: readonly string[];
  /** 分片单评审跑法：旁路“至少两个评审”的多数决。缺省关闭 = 原多数决逻辑 */
  singleJudge?: boolean;
}

/**
 * 返回 案例 ID → 核心维度题目 ID（未排序，调用方按 31 维顺序整理）；没有核心维度的案例不出键。
 *
 * 与生产 loadCoreDimensions（coreDimensions.ts:36-77）语义逐条对应：
 * - 空 caseIds / 空 labelReleaseIds → 空 Map（:38-40）；
 * - $match：scope（可选）、judge_type="dim_applicability"、release_id ∈ labelReleaseIds、
 *   case_id / question_id 可选过滤、result = encodeVote("dim_applicability","适用且核心")（=3）、
 *   无 failure 字段（:42-52）；
 * - $group {case, question} + $addToSet judge_model → 评审按 judge_model 去重（:47）；
 * - “至少两个不同评审”（judges.1 存在；singleJudge 时不加这一步）（:48-49）。
 */
export function coreDimensionsFromVotes(
  votes: readonly PipelineVoteRow[],
  filter: CoreDimensionFilter,
): Map<string, string[]> {
  const coreByCase = new Map<string, string[]>();
  if (filter.caseIds !== undefined && filter.caseIds.length === 0) return coreByCase;
  if (filter.labelReleaseIds.length === 0) return coreByCase;

  const coreResultCode = encodeVote("dim_applicability", LABEL_APPLICABLE_CORE);
  const caseFilter = filter.caseIds !== undefined ? new Set(filter.caseIds) : null;
  const questionFilter = filter.questionIds !== undefined ? new Set(filter.questionIds) : null;
  const releaseFilter = new Set(filter.labelReleaseIds);

  const judgesByPair = new Map<string, Set<string>>();
  for (const vote of votes) {
    if (filter.scope !== undefined && vote.scope !== filter.scope) continue;
    if (vote.judge_type !== "dim_applicability") continue;
    if (vote.release_id === undefined || !releaseFilter.has(vote.release_id)) continue;
    if (caseFilter !== null && !caseFilter.has(vote.case_id)) continue;
    if (questionFilter !== null && !questionFilter.has(vote.question_id)) continue;
    if (vote.failure !== undefined) continue;
    if (vote.result !== coreResultCode) continue;

    const pair = `${vote.case_id}\u0000${vote.question_id}`;
    const judges = judgesByPair.get(pair) ?? new Set<string>();
    judges.add(vote.judge_model);
    judgesByPair.set(pair, judges);
  }

  for (const [pair, judges] of judgesByPair) {
    // 至少两个不同评审（singleJudge 时不加这一步）
    if (filter.singleJudge !== true && judges.size < 2) continue;
    const [caseId, questionId] = pair.split("\u0000");
    const questions = coreByCase.get(caseId!) ?? [];
    questions.push(questionId!);
    coreByCase.set(caseId!, questions);
  }
  return coreByCase;
}
