// 打分规划核心（planAchievementScore.ts）的行为锁点：C.1 单元装配、C.2 适用性门控、
// C.4 achievement-5 时长校验与题面。
// 生产源码行号（batch-runner/src/jobs/vlm/videoScore.ts 与 achievementScore.ts）：
// - C.1 单元 = (case, gen_model)，只取 usable 视频（videoScore.ts:177-181 videoFilter、
//   dimLabel.ts:127）；prompt 为空的案例不成单元（videoScore.ts:207 promptOkIds、
//   dimLabel.ts:149）；duration_seconds > 0 才挂到单元（videoScore.ts:208-210）；
// - C.2 门控（videoScore.ts:213-293）：严格多数适用（:276 topN*2 > total + isApplicableLabel）、
//   平票不问（无严格多数即不进题集）、非严格模式无票回退全量（:261 caseVoteSeen continue）、
//   严格模式个别单元无票 → questionIds=[]（:292）、全部无票 → 硬失败（:286-291）；
// - C.4 achievement-5（achievementScore.ts）：缺正数 durationSeconds 构造请求必须抛错
//   （:366-369，非静默跳过）；题面含提交参数（:123 describeInputParams）、核心维度
//   （:142 describeCoreDimensions）、时长（:82 模板规则 8 {DUR}）；请求参数 temperature 0、
//   不设 max_tokens（:31-37 ACHIEVEMENT_REQUEST_PARAMS）。
import { describe, expect, it } from "vitest";
import type { CaseRow, GeneratedVideoRow } from "../../dataset/schema.ts";
import type { PipelineInput, PipelineVoteRow, QuestionBankReleaseRow, QuestionBankQuestionRow, PromptVersionRow } from "../input.ts";
import type { VlmQuestion, VlmUnit } from "../types.ts";
import { encodeVote } from "../voteCodec.ts";
import {
  buildAchievementPrompt,
  loadDataset,
  loadQuestions,
  makeAchievementScoreSpec,
  makeVideoScoreSpec,
  resolveVideoScoreSpec,
} from "../planAchievementScore.ts";

const Q1 = "v6_key_action_event"; // X1 关键动作与事件
const Q2 = "v6_dialogue_voice"; // X19 对白与音色
const QUESTIONS: VlmQuestion[] = [
  { id: Q1, text: "要求的动作、对象、方向、结果与必要过程是否发生", instruction: "要求的动作、对象、方向、结果与必要过程是否发生。", promptVersion: 1 },
  { id: Q2, text: "对白与音色是否达成", instruction: "对白与音色是否达成。", promptVersion: 1 },
];

const QES_RELEASE: QuestionBankReleaseRow = {
  release_id: "qes-v6",
  module: "video_score",
  status: "approved",
  protocol: "achievement-5",
  items: QUESTIONS.map((q) => ({ question_id: q.id, prompt_version: q.promptVersion })),
};

const QUESTION_ROWS: QuestionBankQuestionRow[] = QUESTIONS.map((q) => ({
  question_id: q.id,
  module: "video_score",
  status: "active",
  human_definition: { question_text: q.text },
}));

const PROMPT_VERSION_ROWS: PromptVersionRow[] = QUESTIONS.map((q) => ({
  question_id: q.id,
  prompt_version: q.promptVersion,
  machine_instruction: q.instruction,
}));

function video(genModel: string, overrides: Partial<GeneratedVideoRow> = {}): GeneratedVideoRow {
  return {
    gen_model: genModel,
    url: `https://media.test/${genModel}.mp4`,
    duration_seconds: null,
    availability: "usable",
    origin: "production_existing",
    ...overrides,
  };
}

function makeCase(caseId: string, overrides: Partial<CaseRow> = {}): CaseRow {
  return {
    case_id: caseId,
    prompt: `生成 ${caseId} 的视频`,
    submit_params_json: JSON.stringify({ duration: 15, aspect_ratio: "9:16", resolution: "1080P" }),
    materials: [],
    generated_videos: [],
    source: { queue_id: null, task_id: null, tx_id: null },
    ...overrides,
  };
}

function vote(caseId: string, questionId: string, judgeModel: string, result: number): PipelineVoteRow {
  return {
    case_id: caseId,
    scope: "large",
    judge_type: "dim_applicability",
    question_id: questionId,
    gen_model: "m1",
    judge_model: judgeModel,
    attempt: 1,
    result,
    reason: "测试票",
    prompt_tokens: 100,
    completion_tokens: 10,
    release_id: "core-v6",
    run_id: "run-1",
  };
}

function inputOf(cases: CaseRow[], votes: PipelineVoteRow[] = [], releases: QuestionBankReleaseRow[] = [QES_RELEASE]): PipelineInput {
  return {
    questionBank: { releases, questions: QUESTION_ROWS, prompt_versions: PROMPT_VERSION_ROWS },
    cases,
    votes,
  };
}

describe("C.1 单元装配（loadDataset）", () => {
  const input = inputOf([
    makeCase("cA", {
      generated_videos: [video("m1"), video("m2", { duration_seconds: 12.3 }), video("m3", { availability: "unusable" })],
    }),
    makeCase("cEmpty", { prompt: "", generated_videos: [video("m1")] }),
  ]);

  it("单元 = (case, gen_model)：每个 usable 视频一个单元，不可用视频不进；空 prompt 案例不成单元", () => {
    const dataset = loadDataset(input, { scope: "large" }, QUESTIONS);
    expect(dataset.units.map((unit) => [unit.caseId, unit.genModel])).toEqual([
      ["cA", "m1"],
      ["cA", "m2"],
    ]);
    expect(dataset.units[1]!.videoUrl).toBe("https://media.test/m2.mp4");
    expect(dataset.poolSize).toBe(2); // poolSize = 案例数（含空 prompt 案例）
  });

  it("duration_seconds 只有正数才挂到单元（videoScore.ts:208-210）", () => {
    const dataset = loadDataset(input, { scope: "large" }, QUESTIONS);
    expect(dataset.units[0]!.durationSeconds).toBeUndefined();
    expect(dataset.units[1]!.durationSeconds).toBe(12.3);
  });

  it("small scope 只认 origin=paired_gen（videoScore.ts:181）；genModel 参数过滤", () => {
    const smallInput = inputOf([
      makeCase("cA", {
        generated_videos: [
          video("m1", { origin: "production_existing" }),
          video("m2", { origin: "paired_gen", duration_seconds: 8 }),
        ],
      }),
    ]);
    const small = loadDataset(smallInput, { scope: "small" }, QUESTIONS);
    expect(small.units.map((unit) => unit.genModel)).toEqual(["m2"]);
    const filtered = loadDataset(smallInput, { scope: "large", genModel: "m1" }, QUESTIONS);
    expect(filtered.units.map((unit) => unit.genModel)).toEqual(["m1"]);
  });
});

describe("C.2 适用性门控（loadDataset）", () => {
  it("严格多数「适用」才进题集；平票不问；「适用且核心」（票码 3）也算适用", () => {
    // Q1：2×适用 + 1×不适用 → 适用（4 > 3）；Q2：1×适用 + 1×不适用 → 平票不问
    const input = inputOf(
      [makeCase("cA", { generated_videos: [video("m1")] })],
      [
        vote("cA", Q1, "j1", encodeVote("dim_applicability", "适用")),
        vote("cA", Q1, "j2", encodeVote("dim_applicability", "适用")),
        vote("cA", Q1, "j3", encodeVote("dim_applicability", "不适用")),
        vote("cA", Q2, "j1", encodeVote("dim_applicability", "适用")),
        vote("cA", Q2, "j2", encodeVote("dim_applicability", "不适用")),
      ],
    );
    const dataset = loadDataset(input, { scope: "large" }, QUESTIONS);
    expect(dataset.units[0]!.questionIds).toEqual([Q1]);

    const coreInput = inputOf(
      [makeCase("cA", { generated_videos: [video("m1")] })],
      [
        vote("cA", Q1, "j1", encodeVote("dim_applicability", "适用且核心")),
        vote("cA", Q1, "j2", encodeVote("dim_applicability", "适用且核心")),
        vote("cA", Q1, "j3", encodeVote("dim_applicability", "不适用")),
      ],
    );
    expect(loadDataset(coreInput, { scope: "large" }, QUESTIONS).units[0]!.questionIds).toEqual([Q1]);
  });

  it("非严格模式：案例完全无票 → 不挂 questionIds（回退全量，videoScore.ts:261）", () => {
    const input = inputOf([makeCase("cB", { generated_videos: [video("m1")] })]);
    const dataset = loadDataset(input, { scope: "large" }, QUESTIONS);
    expect(dataset.units[0]!.questionIds).toBeUndefined();
  });

  it("严格模式：个别单元无票 → questionIds=[]（计入跳过）；全部无票 → 硬失败（videoScore.ts:286-292）", () => {
    const input = inputOf(
      [
        makeCase("cA", { generated_videos: [video("m1")] }),
        makeCase("cB", { generated_videos: [video("m1")] }),
      ],
      [vote("cA", Q1, "j1", encodeVote("dim_applicability", "适用"))],
    );
    const dataset = loadDataset(input, { scope: "large", applicabilityReleaseId: "core-v6" }, QUESTIONS);
    const byCase = new Map(dataset.units.map((unit) => [unit.caseId, unit]));
    expect(byCase.get("cA")!.questionIds).toEqual([Q1]);
    expect(byCase.get("cB")!.questionIds).toEqual([]); // 不挂题：执行时整体跳过，不可能出废票

    const allMissing = inputOf(
      [
        makeCase("cA", { generated_videos: [video("m1")] }),
        makeCase("cB", { generated_videos: [video("m1")] }),
      ],
      // 票在别的题组：严格模式按 applicabilityReleaseId 读，读不到 = 无票
      [vote("cA", Q1, "j1", encodeVote("dim_applicability", "适用"), )],
    );
    (allMissing.votes[0] as PipelineVoteRow).release_id = "other-release";
    expect(() => loadDataset(allMissing, { scope: "large", applicabilityReleaseId: "core-v6" }, QUESTIONS)).toThrow(
      "适用性标签缺失: 2/2 案例在 core-v6 无 dim_applicability 票",
    );
  });
});

describe("C.4 achievement-5 spec", () => {
  const input = inputOf(
    [
      makeCase("cA", {
        generated_videos: [video("m1"), video("m2", { duration_seconds: 12.34 })],
      }),
    ],
    [vote("cA", Q1, "j1", encodeVote("dim_applicability", "适用且核心"))],
  );

  it("load：必填 applicabilityReleaseId；按题组装载题目；核心维度挂到单元（按 31 维顺序）", async () => {
    const spec = makeAchievementScoreSpec("large");
    await expect(spec.load(input, { scope: "large" })).rejects.toThrow("必须指定 applicabilityReleaseId");

    const { questions, dataset } = await spec.load(input, {
      scope: "large",
      releaseId: "qes-v6",
      applicabilityReleaseId: "core-v6",
      singleJudge: true,
    });
    expect(questions.map((q) => q.id)).toEqual([Q1, Q2]);
    const unit = dataset.units[0]!;
    expect(unit.questionIds).toEqual([Q1]); // 门控只判 Q1 适用
    expect(unit.coreQuestionIds).toEqual([Q1]); // singleJudge：一票「适用且核心」即核心维度
  });

  it("单元缺正数 duration_seconds 时构造请求必须抛错（不静默跳过，achievementScore.ts:366-369）", async () => {
    const spec = makeAchievementScoreSpec("large");
    const { dataset, questions } = await spec.load(input, {
      scope: "large",
      releaseId: "qes-v6",
      applicabilityReleaseId: "core-v6",
      singleJudge: true,
    });
    const unitWithoutDuration = dataset.units.find((unit: VlmUnit) => unit.genModel === "m1")!;
    const qs = questions.filter((q) => unitWithoutDuration.questionIds!.includes(q.id));
    await expect(spec.buildContent("ep-20260101000000-abcde", unitWithoutDuration, qs)).rejects.toThrow(
      `视频时长未量: cA/m1 缺 generated_video.duration_seconds`,
    );
  });

  it("题面含提交参数、核心维度、时长（一位小数）；请求参数 temperature 0 且不设 max_tokens", async () => {
    const spec = makeAchievementScoreSpec("large");
    const { dataset, questions } = await spec.load(input, {
      scope: "large",
      releaseId: "qes-v6",
      applicabilityReleaseId: "core-v6",
      singleJudge: true,
    });
    const unit = dataset.units.find((candidate) => candidate.genModel === "m2")!;
    const qs = questions.filter((q) => unit.questionIds!.includes(q.id));
    const parts = await spec.buildContent("ep-20260101000000-abcde", unit, qs);
    expect(parts.at(-1)!.type).toBe("text");
    const text = String(parts.at(-1)!.text);
    // 时长 {DUR}（模板规则 8，achievementScore.ts:82）
    expect(text).toContain("视频总时长 12.3 秒");
    // 输入参数（describeInputParams，achievementScore.ts:123）
    expect(text).toContain("时长 15 秒；比例 9:16；分辨率 1080P");
    // 核心维度（describeCoreDimensions，achievementScore.ts:142）
    expect(text).toContain("核心要求维度（打标阶段已声明，打分后不得调整）：X1 关键动作与事件");
    // 维度清单（listDimensions：X19 不在本单元题集，不应出现）
    expect(text).toContain("X1 关键动作与事件：要求的动作、对象、方向、结果与必要过程是否发生。");
    expect(text).not.toContain("X19");
    // 请求参数（achievementScore.ts:31-37）：temperature 0、无 max_tokens
    expect(spec.requestParams?.()).toEqual({ temperature: 0 });
  });

  it("buildAchievementPrompt 直接断言 {DUR} 四舍五入一位小数", () => {
    const text = buildAchievementPrompt({
      prompt: "生成 15 秒视频",
      inputParams: { duration: 15 },
      refs: [],
      coreQuestionIds: [],
      durationSeconds: 12.34,
      questions: [QUESTIONS[0]!],
    });
    expect(text).toContain("视频总时长 12.3 秒");
    expect(text).toContain("核心要求维度（打标阶段已声明，打分后不得调整）：（本案例打标未判出核心维度）");
  });
});

describe("题目装载与 spec 分流", () => {
  it("loadQuestions：按题组 items 取 active 题目 + 机器细化；题组不存在拒绝", () => {
    const questions = loadQuestions(inputOf([]), { scope: "large", releaseId: "qes-v6" });
    expect(questions).toEqual(QUESTIONS);
    expect(() => loadQuestions(inputOf([]), { scope: "large", releaseId: "no-such" })).toThrow("不存在或未获大库批准");
  });

  it("resolveVideoScoreSpec：无题组/无 protocol → 老 spec；achievement-5 → 打分 spec；未知协议拒绝", async () => {
    const input = inputOf([]);
    const legacy = await resolveVideoScoreSpec(input, "large", undefined);
    expect(legacy.responseSchema([])).toMatchObject({ json_schema: { name: "video_score" } });
    const noProtocolInput = inputOf([], [], [{ ...QES_RELEASE, protocol: null }]);
    expect((await resolveVideoScoreSpec(noProtocolInput, "large", "qes-v6")).requestParams).toBeUndefined();
    const achievement = await resolveVideoScoreSpec(input, "large", "qes-v6");
    expect(achievement.requestParams?.()).toEqual({ temperature: 0 });
    const badInput = inputOf([], [], [{ ...QES_RELEASE, protocol: "别的" }]);
    await expect(resolveVideoScoreSpec(badInput, "large", "qes-v6")).rejects.toThrow("不适用于打分作业");
  });

  it("老 spec wire：pass/fail 两值解码（makeVideoScoreSpec）", () => {
    const spec = makeVideoScoreSpec("large");
    const answer = spec.decodeResponse({ [Q1]: { result: "pass", reason: "ok" } }, [QUESTIONS[0]!]);
    expect(spec.resultValue(answer, Q1)).toBe("pass");
    expect(() => spec.decodeResponse({ [Q1]: { result: "适用", reason: "x" } }, [QUESTIONS[0]!])).toThrow("响应不符合 schema");
  });
});
