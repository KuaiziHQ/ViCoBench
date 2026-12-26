// achievement-5 聚合的对外行为（规则出处：标准 2.3 节；多评审 = 每维取三评审中位数）。
//
// 源：batch-runner/src/jobs/judging/__tests__/achievementAggregate.test.ts 搬运，只改 import 新路径。
// 生产规则锁点：
// - 票码表 = scoreProtocols.ts:62-71（11–15 = 1–5 分，21 待确认，22 证据不足；例外不进分母）；
// - 合票 = achievementAggregate.ts:57-78（三评审中位数 :37-42；两评审均值；例外须 ≥2 票多数
//   :65-71；singleJudge 旁路）；
// - 总分 = 均分 × 20，例外/未决不进分母（achievementAggregate.ts scoreCase）。
import { describe, expect, it } from "vitest";
import { encodeAchievementResult, type AchievementResult } from "../scoreProtocols.ts";
import { combineDimensionVotes, scoreCase, type DimensionOutcome } from "../achievementAggregate.ts";

// 题目 ID 取自 scoreProtocols 维度表（V6 新建题目，带 v6_ 前缀）：X1/X2/X4 属组 A，X6 属组 B，X10 属组 C
const qX1 = "v6_key_action_event";
const qX2 = "v6_hard_constraints";
const qX4 = "v6_camera_lens_composition";
const qX6 = "v6_character_identity_consistency";
const qX10 = "v6_spatial_orientation";

/** 票码经 scoreProtocols 编码，测试不写票码字面量 */
function vote(judgeModel: string, value: AchievementResult): { judge_model: string; result: number } {
  return { judge_model: judgeModel, result: encodeAchievementResult(value) };
}

function scored(questionId: string, score: number): { questionId: string; outcome: DimensionOutcome } {
  return { questionId, outcome: { kind: "score", score } };
}

function exception(questionId: string, state: "待确认" | "证据不足"): { questionId: string; outcome: DimensionOutcome } {
  return { questionId, outcome: { kind: "state", state } };
}

function undecided(questionId: string): { questionId: string; outcome: DimensionOutcome } {
  return { questionId, outcome: { kind: "undecided" } };
}

describe("每维合并三评审", () => {
  it("三个评审都给分：取中位数；只有两票分数：取均值", () => {
    expect(combineDimensionVotes([vote("j1", "4"), vote("j2", "2"), vote("j3", "5")])).toEqual({ kind: "score", score: 4 });
    expect(combineDimensionVotes([vote("j1", "3"), vote("j2", "4")])).toEqual({ kind: "score", score: 3.5 });
  });

  it("例外没拿到多数就不成立：哪怕只有一票分数，也按分数算", () => {
    expect(combineDimensionVotes([vote("j1", "4"), vote("j2", "待确认"), vote("j3", "证据不足")])).toEqual({ kind: "score", score: 4 });
  });

  it("两票同一种例外 → 该维度记这种例外（不算分）", () => {
    expect(combineDimensionVotes([vote("j1", "待确认"), vote("j2", "待确认"), vote("j3", "4")])).toEqual({ kind: "state", state: "待确认" });
    expect(combineDimensionVotes([vote("j1", "证据不足"), vote("j2", "证据不足"), vote("j3", "4")])).toEqual({ kind: "state", state: "证据不足" });
  });

  it("票没到齐：没有分数也没有多数例外 → 未决", () => {
    expect(combineDimensionVotes([vote("j1", "待确认"), vote("j2", "证据不足")])).toEqual({ kind: "undecided" });
    expect(combineDimensionVotes([])).toEqual({ kind: "undecided" });
  });

  it("同一评审的重复行只算一票，重评后以新票为准", () => {
    expect(combineDimensionVotes([vote("j1", "1"), vote("j1", "5"), vote("j2", "5")])).toEqual({ kind: "score", score: 5 });
  });

  it("单评审跑法（singleJudge）：唯一的评审给例外状态，该例外成立；开关关闭时仍是未决", () => {
    expect(combineDimensionVotes([vote("j1", "待确认")])).toEqual({ kind: "undecided" });
    expect(combineDimensionVotes([vote("j1", "待确认")], { singleJudge: true })).toEqual({ kind: "state", state: "待确认" });
    expect(combineDimensionVotes([vote("j1", "4")], { singleJudge: true })).toEqual({ kind: "score", score: 4 });
  });
});

describe("案例总分与组均分（标准 2.3）", () => {
  it("总分 = 有分数维度的均分 × 20 四舍五入；组均分保留一位小数", () => {
    const result = scoreCase([scored(qX1, 5), scored(qX2, 4), scored(qX4, 4)], []);
    expect(result.total_score).toBe(87);
    expect(result.group_scores).toEqual({ A: 86.7 });
    expect(scoreCase([scored(qX1, 5), scored(qX6, 4), scored(qX10, 3)], []).group_scores).toEqual({ A: 100, B: 80, C: 60 });
  });

  it("待确认、证据不足、未决都不进分母", () => {
    const result = scoreCase([scored(qX1, 4), exception(qX2, "待确认"), exception(qX6, "证据不足"), undecided(qX10)], []);
    expect(result.total_score).toBe(80);
    expect(result.group_scores).toEqual({ A: 80 });
  });

  it("没有有分数的维度 → 总分与档位都是 null", () => {
    expect(scoreCase([exception(qX1, "待确认"), exception(qX2, "证据不足")], [qX1])).toEqual({
      total_score: null,
      group_scores: {},
      grade: null,
      core_check: { [qX1]: "待确认" },
    });
  });
});

describe("档位（总分定档带，核心维度达成度定上限）", () => {
  it.each([
    ["优秀：总分 90 且核心维度 4 分", [scored(qX1, 4), scored(qX2, 5)], [qX1], 90, "优秀"],
    ["良好：核心维度 3 分够不上优秀", [scored(qX1, 3), scored(qX2, 5)], [qX1], 80, "良好"],
    ["合格：核心维度 2.5 分够不上良好", [scored(qX1, 2.5), scored(qX2, 5)], [qX1], 75, "合格"],
    ["待改进：核心维度 2 分，总分 88 也压下去", [scored(qX1, 2), scored(qX2, 5), scored(qX4, 5), scored(qX6, 5), scored(qX10, 5)], [qX1], 88, "待改进"],
    ["待改进：总分不足 60", [scored(qX1, 2), scored(qX2, 3)], [], 50, "待改进"],
    ["没有核心维度时只看总分", [scored(qX1, 5), scored(qX2, 5)], [], 100, "优秀"],
  ])("%s", (_name, dims, core, total, grade) => {
    expect(scoreCase(dims, core)).toMatchObject({ total_score: total, grade });
  });

  it("核心维度待确认：归输入侧，不约束档位", () => {
    expect(scoreCase([exception(qX1, "待确认"), scored(qX2, 5)], [qX1]).grade).toBe("优秀");
  });

  it("核心维度证据不足且可能改变档位 → 暂定", () => {
    // 核心 X1 按最有利（5 分）是优秀，按最不利（1 分）是待改进 → 两次结果不同
    expect(scoreCase([exception(qX1, "证据不足"), scored(qX2, 5)], [qX1]).grade).toBe("暂定");
    expect(scoreCase([undecided(qX1), scored(qX2, 5)], [qX1]).grade).toBe("暂定");
  });

  it("核心维度证据不足但不改变档位 → 照常定档", () => {
    // 总分 40：X1 无论算 5 分还是 1 分都是待改进
    expect(scoreCase([exception(qX1, "证据不足"), scored(qX2, 2)], [qX1]).grade).toBe("待改进");
  });

  it("core_check 逐核心维度记分数 / 例外 / null", () => {
    const result = scoreCase([scored(qX1, 4), exception(qX2, "待确认"), undecided(qX6)], [qX1, qX2, qX6, qX10]);
    expect(result.core_check).toEqual({ [qX1]: 4, [qX2]: "待确认", [qX6]: null, [qX10]: null });
  });
});
