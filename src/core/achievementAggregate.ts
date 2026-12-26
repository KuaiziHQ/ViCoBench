/**
 * V6 达成度聚合（纯函数，不连库）：多评审合票 → 维度结论 → 案例总分 / 组均分 / 档位。
 *
 * 计分规则出处：《Wan3.0 视频生成 22 维正向打分标准（v1.0）》2.3 节（阿里原版方案）：
 *   总分 = 适用维度分均值 × 20；例外状态不进分母；档位由总分与核心维度达成度共同决定。
 * 多评审合并 = 每维取三评审中位数（用户定案）。适用性已由打标判定，正常情况每个评审都给分。
 * 票值、票码、维度表的唯一真源 = scoreProtocols.ts，本文件不另立协议字面量表。
 *
 * 源：batch-runner/src/jobs/judging/achievementAggregate.ts 逐字照抄（本就零依赖）；
 * 唯一改动：median 里两处下标访问加 `!`——open-pipeline tsconfig 开了
 * noUncheckedIndexedAccess，生产 tsconfig 没开；length 判定已保证非空，语义不变。
 */

import {
  ACHIEVEMENT_DIMENSION_BY_QUESTION_ID,
  ACHIEVEMENT_GROUPS,
  ACHIEVEMENT_RESULT_CODES,
  ACHIEVEMENT_STATE_INSUFFICIENT,
  ACHIEVEMENT_STATES,
  decodeAchievementResult,
  isAchievementScoreCode,
  isAchievementStateCode,
  type AchievementGroup,
} from "./scoreProtocols.ts";

// ---- 维度结论：同一（案例 × 生成模型 × 维度）的多评审合票 ------------------------

export type AchievementState = (typeof ACHIEVEMENT_STATES)[number];

/** 一个维度合票后的结论：分数（1–5，偶数票中位数可为 .5）/ 例外状态 / 未决（票没到齐） */
export type DimensionOutcome =
  | { kind: "score"; score: number }
  | { kind: "state"; state: AchievementState }
  | { kind: "undecided" };

/** 分数票码 − 10 = 维度分（11→1 … 15→5；票码表单源 = ACHIEVEMENT_RESULT_CODES） */
const SCORE_CODE_OFFSET = 10;
/** 三个评审里至少两票才算多数 */
const MAJORITY_VOTES = 2;

function median(sortedScores: readonly number[]): number {
  const middle = Math.floor(sortedScores.length / 2);
  return sortedScores.length % 2 === 1
    ? sortedScores[middle]!
    : (sortedScores[middle - 1]! + sortedScores[middle]!) / 2;
}

export interface CombineVoteOptions {
  /** 分片单评审跑法（每个案例每维只有一个评审的票）：该评审给的例外状态直接成立。
   *  缺省关闭 = 例外须拿到多数（≥2 个不同评审）才成立，原逻辑不变。 */
  singleJudge?: boolean;
}

/**
 * 合并多评审票：
 * 1. 同一评审多行时以后出现的为准（调用方按 attempt 升序传入，重评后的新票生效）；
 * 2. 某种例外状态拿到多数（≥2 个不同评审；singleJudge 时 1 票即可）→ 该状态：不算分、不进分母；
 * 3. 否则取分数票的中位数——例外没拿到多数就不成立，哪怕只有一票分数也算分；
 * 4. 既没有分数票、也没有多数例外（票没到齐）→ undecided。
 */
export function combineDimensionVotes(
  votes: readonly { judge_model: string; result: number }[],
  options: CombineVoteOptions = {},
): DimensionOutcome {
  const latestByJudge = new Map<string, number>();
  for (const vote of votes) latestByJudge.set(vote.judge_model, vote.result);
  const results = [...latestByJudge.values()];

  const stateCount = new Map<number, number>();
  for (const code of results) {
    if (isAchievementStateCode(code)) stateCount.set(code, (stateCount.get(code) ?? 0) + 1);
  }
  for (const [code, count] of stateCount) {
    if (count >= (options.singleJudge === true ? 1 : MAJORITY_VOTES))
      return { kind: "state", state: decodeAchievementResult(code) as AchievementState };
  }

  const scores = results.filter(isAchievementScoreCode).map((code) => code - SCORE_CODE_OFFSET);
  if (scores.length === 0) return { kind: "undecided" };
  return { kind: "score", score: median(scores.sort((left, right) => left - right)) };
}

// ---- 案例计分：维度结论 → 总分 / 组均分 / 档位 ------------------------------------

/** 档位全集（顺序即报告列序）。暂定 = 核心维度证据不足且可能改变档位 */
export type AchievementGrade = "优秀" | "良好" | "合格" | "待改进" | "暂定";
export const ACHIEVEMENT_GRADES: readonly AchievementGrade[] = ["优秀", "良好", "合格", "待改进", "暂定"];

/** 档位阈值（标准 2.3 节）：总分定档带，核心维度达成度定上限 */
const GRADE_MIN_TOTAL = { 优秀: 90, 良好: 75, 合格: 60 } as const;
const CORE_SCORE_MIN_FOR_EXCELLENT = 4; // 优秀：全部核心维度 ≥ 4
const CORE_SCORE_MIN_FOR_GOOD = 3; // 良好：全部核心维度 ≥ 3
const CORE_SCORE_FAILING = 2; // 任一核心维度 ≤ 2 → 待改进
/** 维度分（1–5）→ 百分制乘数：均分 × 20 */
const PERCENT_SCALE = 20;
/** 未决的核心维度按最有利 / 最不利各定一次档，用来判断“是否可能改变档位” */
const CORE_SCORE_MOST_FAVORABLE = 5;
const CORE_SCORE_LEAST_FAVORABLE = 1;

/** 案例得分：总分与组均分为百分制（维度分均分 × 20）；core_check 逐核心维度记分数/例外状态/null */
export type CaseScore = {
  total_score: number | null;
  group_scores: Partial<Record<AchievementGroup, number>>;
  grade: AchievementGrade | null;
  core_check: Record<string, number | string | null>;
};

type DimensionRow = { questionId: string; outcome: DimensionOutcome };

/** 标准 2.3 档位表：从「优秀」往下取第一个总分与核心维度双条件都满足的；全不满足 → 待改进 */
function gradeOf(totalScore: number, coreScores: readonly number[]): Exclude<AchievementGrade, "暂定"> {
  if (totalScore >= GRADE_MIN_TOTAL.优秀 && coreScores.every((score) => score >= CORE_SCORE_MIN_FOR_EXCELLENT))
    return "优秀";
  if (totalScore >= GRADE_MIN_TOTAL.良好 && coreScores.every((score) => score >= CORE_SCORE_MIN_FOR_GOOD))
    return "良好";
  if (totalScore >= GRADE_MIN_TOTAL.合格 && coreScores.every((score) => score > CORE_SCORE_FAILING))
    return "合格";
  return "待改进";
}

function meanTimes20(scores: readonly number[]): number {
  return (scores.reduce((sum, score) => sum + score, 0) / scores.length) * PERCENT_SCALE;
}

/**
 * 案例计分（标准 2.3 节）：
 * - 有分数的维度进均分分母；待确认、证据不足、undecided 都不进；
 * - total_score = 均分 × 20 四舍五入取整；没有有分数的维度 → null；
 * - group_scores 按组取均分 × 20（一位小数），该组没有有分数的维度则不出键；
 * - 档位：待确认的核心维度归输入侧、不约束档位；证据不足或未决的核心维度，
 *   分别按最有利与最不利各定一次档，两次结果不同才记「暂定」，否则取该档；
 * - core_check 逐 coreQuestionIds 记录：分数 / 例外状态名 / null（未决或该维度不在 dims 里）。
 */
export function scoreCase(dims: readonly DimensionRow[], coreQuestionIds: readonly string[]): CaseScore {
  const scoredRows = dims.filter((row): row is DimensionRow & { outcome: { kind: "score"; score: number } } =>
    row.outcome.kind === "score",
  );
  const totalScore =
    scoredRows.length === 0 ? null : Math.round(meanTimes20(scoredRows.map((row) => row.outcome.score)));

  // 组归属查 31 维表：不在表内的题仍进总分，但不进任何组均分
  const groupScores: Partial<Record<AchievementGroup, number>> = {};
  for (const group of ACHIEVEMENT_GROUPS) {
    const scores = scoredRows
      .filter((row) => ACHIEVEMENT_DIMENSION_BY_QUESTION_ID.get(row.questionId)?.group === group)
      .map((row) => row.outcome.score);
    if (scores.length > 0) groupScores[group] = Math.round(meanTimes20(scores) * 10) / 10;
  }

  const outcomeByQuestion = new Map(dims.map((row) => [row.questionId, row.outcome]));
  const coreCheck: Record<string, number | string | null> = {};
  const resolvedCoreScores: number[] = [];
  let unresolvedCoreCount = 0;
  for (const questionId of new Set(coreQuestionIds)) {
    const outcome = outcomeByQuestion.get(questionId);
    if (outcome?.kind === "score") {
      coreCheck[questionId] = outcome.score;
      resolvedCoreScores.push(outcome.score);
    } else if (outcome?.kind === "state") {
      coreCheck[questionId] = outcome.state;
      if (outcome.state === ACHIEVEMENT_STATE_INSUFFICIENT) unresolvedCoreCount += 1;
    } else {
      coreCheck[questionId] = null;
      unresolvedCoreCount += 1;
    }
  }

  let grade: AchievementGrade | null;
  if (totalScore === null) {
    grade = null;
  } else if (unresolvedCoreCount === 0) {
    grade = gradeOf(totalScore, resolvedCoreScores);
  } else {
    const hypothetical = (score: number) =>
      gradeOf(totalScore, [...resolvedCoreScores, ...Array<number>(unresolvedCoreCount).fill(score)]);
    const mostFavorable = hypothetical(CORE_SCORE_MOST_FAVORABLE);
    const leastFavorable = hypothetical(CORE_SCORE_LEAST_FAVORABLE);
    grade = mostFavorable === leastFavorable ? mostFavorable : "暂定";
  }

  return { total_score: totalScore, group_scores: groupScores, grade, core_check: coreCheck };
}
