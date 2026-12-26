// 核心维度多数决（C.3）：多评审取多数，singleJudge 时一票即成立。
// 生产源码行号（batch-runner/src/jobs/judging/coreDimensions.ts）：
// - $match :42-52（judge_type=dim_applicability、release_id ∈ labelReleaseIds、
//   result = encodeVote("dim_applicability","适用且核心") = 3、无 failure 字段、scope/case/题可选过滤）；
// - $group + $addToSet judge_model :47（评审按 judge_model 去重）；
// - 「至少两个不同评审」:48-49（judges.1 存在；singleJudge 时不加这一步）；
// - 空 caseIds / 空 labelReleaseIds → 空 Map :38-40。
import { describe, expect, it } from "vitest";
import { coreDimensionsFromVotes } from "../coreDimensions.ts";
import { encodeVote } from "../voteCodec.ts";
import type { PipelineInput, PipelineVoteRow } from "../input.ts";

const CORE = encodeVote("dim_applicability", "适用且核心"); // = 3

function vote(caseId: string, questionId: string, judgeModel: string, result: number, overrides: Partial<PipelineVoteRow> = {}): PipelineVoteRow {
  return {
    case_id: caseId,
    scope: "large",
    judge_type: "dim_applicability",
    question_id: questionId,
    gen_model: "m1",
    judge_model: judgeModel,
    attempt: 1,
    result,
    release_id: "core-v6",
    run_id: "run-1",
    ...overrides,
  };
}

function inputOf(votes: PipelineVoteRow[]): PipelineInput {
  return { questionBank: { releases: [], questions: [], prompt_versions: [] }, cases: [], votes };
}

describe("coreDimensionsFromVotes（C.3 核心维度多数决）", () => {
  it("≥2 个不同评审判「适用且核心」→ 该题为核心维度", () => {
    const core = coreDimensionsFromVotes(
      inputOf([
        vote("cA", "v6_key_action_event", "j1", CORE),
        vote("cA", "v6_key_action_event", "j2", CORE),
        vote("cA", "v6_dialogue_voice", "j1", CORE),
      ]).votes,
      { labelReleaseIds: ["core-v6"] },
    );
    expect(core.get("cA")).toEqual(["v6_key_action_event"]);
  });

  it("只有一个评审投核心 → 不算（多评审须多数）；同一评审重复行不凑数", () => {
    const core = coreDimensionsFromVotes(
      inputOf([
        vote("cA", "v6_key_action_event", "j1", CORE),
        vote("cB", "v6_dialogue_voice", "j1", CORE),
        vote("cB", "v6_dialogue_voice", "j1", CORE),
      ]).votes,
      { labelReleaseIds: ["core-v6"] },
    );
    expect(core.has("cA")).toBe(false);
    expect(core.has("cB")).toBe(false);
  });

  it("singleJudge：一票即成立", () => {
    const core = coreDimensionsFromVotes(inputOf([vote("cA", "v6_key_action_event", "j1", CORE)]).votes, {
      labelReleaseIds: ["core-v6"],
      singleJudge: true,
    });
    expect(core.get("cA")).toEqual(["v6_key_action_event"]);
  });

  it("只认「适用且核心」票码：普通「适用」票不构成核心维度", () => {
    const core = coreDimensionsFromVotes(
      inputOf([
        vote("cA", "v6_key_action_event", "j1", encodeVote("dim_applicability", "适用")),
        vote("cA", "v6_key_action_event", "j2", encodeVote("dim_applicability", "适用")),
      ]).votes,
      { labelReleaseIds: ["core-v6"] },
    );
    expect(core.size).toBe(0);
  });

  it("release 过滤：题组清单外的票不算；失败票（无 result 带 failure 字段）不算", () => {
    const core = coreDimensionsFromVotes(
      inputOf([
        vote("cA", "v6_key_action_event", "j1", CORE, { release_id: "other-release" }),
        vote("cA", "v6_key_action_event", "j2", CORE),
        vote("cA", "v6_key_action_event", "j3", CORE),
        vote("cB", "v6_dialogue_voice", "j1", CORE, { failure: { class: "retryable", attempts: ["e1"] } }),
        vote("cB", "v6_dialogue_voice", "j2", CORE, { failure: { class: "retryable", attempts: ["e1"] } }),
      ]).votes,
      { labelReleaseIds: ["core-v6"] },
    );
    // cA：other-release 的 j1 被过滤，剩 j2/j3 两个不同评审 → 核心维度成立
    expect(core.get("cA")).toEqual(["v6_key_action_event"]);
    expect(core.has("cB")).toBe(false);
  });

  it("scope / caseIds / questionIds 可选过滤生效；空 caseIds 或空题组清单 → 空 Map", () => {
    const votes = [
      vote("cA", "v6_key_action_event", "j1", CORE),
      vote("cA", "v6_key_action_event", "j2", CORE),
      vote("cB", "v6_key_action_event", "j1", CORE),
      vote("cB", "v6_key_action_event", "j2", CORE),
    ];
    const input = inputOf(votes.map((v) => ({ ...v, scope: "small" as const })));
    expect(coreDimensionsFromVotes(input.votes, { labelReleaseIds: ["core-v6"], scope: "large" }).size).toBe(0);
    expect(coreDimensionsFromVotes(input.votes, { labelReleaseIds: ["core-v6"], scope: "small" }).size).toBe(2);
    expect(coreDimensionsFromVotes(inputOf(votes).votes, { labelReleaseIds: ["core-v6"], caseIds: ["cA"] }).size).toBe(1);
    expect(coreDimensionsFromVotes(inputOf(votes).votes, { labelReleaseIds: ["core-v6"], caseIds: [] }).size).toBe(0);
    expect(coreDimensionsFromVotes(inputOf(votes).votes, { labelReleaseIds: [], caseIds: ["cA"] }).size).toBe(0);
  });
});
