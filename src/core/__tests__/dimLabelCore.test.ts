// core-v6 打标 spec：三值 wire（不适用/适用/适用且核心）与按题组协议分流；
// 同时锁住老打标 spec 的两值行为不变。
//
// 源：batch-runner/src/jobs/__tests__/dimLabelCore.test.ts 搬运（改 import 新路径 +
// releaseDb 假 Db 换成 PipelineInput 快照：生产 resolveDimLabelSpec 经 releaseProtocol
// 读 question_bank_releases；快照版读 input.questionBank.releases，行为断言不变）。
import { describe, expect, it } from "vitest";
import { makeApplicabilityCoreIndustrySpec, makeApplicabilityCoreSpec, makeDimLabelSpec, resolveDimLabelSpec } from "../planDimLabel.ts";
import { encodeVote } from "../voteCodec.ts";
import type { VlmQuestion } from "../types.ts";
import type { PipelineInput, QuestionBankReleaseRow } from "../input.ts";

const QUESTIONS: VlmQuestion[] = [
  { id: "key_action_event", text: "题面", instruction: "", promptVersion: 1 },
  { id: "dialogue_voice", text: "题面", instruction: "", promptVersion: 1 },
];

/** 取 wire schema 里 dims 每题的取值枚举 */
function dimEnums(schema: Record<string, unknown>): Record<string, string[]> {
  const dims = (
    schema.json_schema as {
      schema: { properties: { dims: { properties: Record<string, { enum: string[] }> } } };
    }
  ).schema.properties.dims.properties;
  return Object.fromEntries(Object.keys(dims).map((id) => [id, dims[id]!.enum]));
}

/** 快照版 releaseDb：把生产 findOne 的返回值放进 questionBank.releases（null = 题组不存在） */
function releaseInput(release: QuestionBankReleaseRow | null): PipelineInput {
  return {
    questionBank: { releases: release === null ? [] : [release], questions: [], prompt_versions: [] },
    cases: [],
    votes: [],
  };
}

function dimRelease(releaseId: string, protocol: string | undefined): QuestionBankReleaseRow {
  return {
    release_id: releaseId,
    module: "dim_applicability",
    status: "approved",
    ...(protocol !== undefined ? { protocol } : {}),
    items: [{ question_id: "q", prompt_version: 1 }],
  };
}

describe("core-v6 打标 spec", () => {
  it("wire 取值恰为三值，解码后「适用且核心」落票码 3", () => {
    const spec = makeApplicabilityCoreSpec();
    expect(spec.judgeType).toBe("dim_applicability");
    expect(dimEnums(spec.responseSchema(QUESTIONS))).toEqual({
      key_action_event: ["不适用", "适用", "适用且核心"],
      dialogue_voice: ["不适用", "适用", "适用且核心"],
    });

    const answer = spec.decodeResponse(
      { dims: { key_action_event: "适用且核心", dialogue_voice: "不适用" }, reasons: { key_action_event: "主要动作", dialogue_voice: "无对白" } },
      QUESTIONS,
    );
    expect(answer.answers.key_action_event).toEqual({ result: "适用且核心", reason: "主要动作" });
    expect(encodeVote("dim_applicability", spec.resultValue(answer, "key_action_event"))).toBe(3);
    expect(encodeVote("dim_applicability", spec.resultValue(answer, "dialogue_voice"))).toBe(2);
  });

  it("缺题或取值越界时拒绝", () => {
    const spec = makeApplicabilityCoreSpec();
    expect(() =>
      spec.decodeResponse({ dims: { key_action_event: "适用" }, reasons: { key_action_event: "x", dialogue_voice: "y" } }, QUESTIONS),
    ).toThrow("dialogue_voice");
    expect(() =>
      spec.decodeResponse(
        { dims: { key_action_event: "pass", dialogue_voice: "适用" }, reasons: { key_action_event: "x", dialogue_voice: "y" } },
        QUESTIONS,
      ),
    ).toThrow("key_action_event");
  });
});

describe("老打标 spec 行为不变", () => {
  it("仍只接受 适用/不适用 两值", () => {
    const spec = makeDimLabelSpec("dim_applicability");
    expect(dimEnums(spec.responseSchema(QUESTIONS))).toEqual({
      key_action_event: ["适用", "不适用"],
      dialogue_voice: ["适用", "不适用"],
    });
    expect(() =>
      spec.decodeResponse(
        { dims: { key_action_event: "适用且核心", dialogue_voice: "适用" }, reasons: { key_action_event: "x", dialogue_voice: "y" } },
        QUESTIONS,
      ),
    ).toThrow("key_action_event");
  });
});

describe("打标作业按题组协议分流", () => {
  it("题组无 protocol → 老 spec", async () => {
    const input = releaseInput(dimRelease("rel-old", undefined));
    const spec = await resolveDimLabelSpec(input, "dim_applicability", "rel-old");
    expect(dimEnums(spec.responseSchema(QUESTIONS)).dialogue_voice).toEqual(["适用", "不适用"]);
  });

  it("protocol = applicability-core → 三值 spec", async () => {
    const input = releaseInput(dimRelease("core-v6", "applicability-core"));
    const spec = await resolveDimLabelSpec(input, "dim_applicability", "core-v6");
    expect(dimEnums(spec.responseSchema(QUESTIONS)).dialogue_voice).toEqual(["不适用", "适用", "适用且核心"]);
  });

  it("未知 protocol 与不存在的题组都拒绝，不兜底", async () => {
    await expect(resolveDimLabelSpec(releaseInput(dimRelease("rel-x", "别的")), "dim_applicability", "rel-x")).rejects.toThrow("不适用于打标作业");
    await expect(resolveDimLabelSpec(releaseInput(null), "dim_applicability", "rel-x")).rejects.toThrow("不存在或未获批准");
  });

  it("行业打标不读题组协议", async () => {
    // 生产版断言 findOne 未被调用；快照版等价断言：题库为空（任何协议读取都会抛错）也能返回行业 spec
    const input = releaseInput(null);
    const spec = await resolveDimLabelSpec(input, "industry", "rel-industry");
    expect(spec.judgeType).toBe("industry");
  });
});

describe("合并打标 spec（源：dimLabelWithIndustry.ts 搬运进 planDimLabel.ts）", () => {
  const instruction = [
    "你是打标员。",
    "## 维度 1：行业类目",
    "| 类目 | 定义 |",
    "|---|---|",
    "| 美妆护肤 | a |",
    "| 3C数码 | b |",
    "## 维度 2：适用性",
  ].join("\n");
  const input: PipelineInput = {
    questionBank: {
      releases: [
        {
          release_id: "dim-v6-industry",
          module: "dim_applicability",
          status: "approved",
          protocol: "applicability-core-industry",
          items: [{ question_id: "q", prompt_version: 1 }],
        },
      ],
      questions: [
        { question_id: "q", module: "dim_applicability", status: "active", human_definition: { question_text: "x" } },
        { question_id: "key_action_event", module: "video_score", status: "active", human_definition: { question_text: "y" } },
      ],
      prompt_versions: [{ question_id: "q", prompt_version: 1, machine_instruction: instruction }],
    },
    cases: [],
    votes: [],
  };

  it("一次调用同时出行业票与三值维度票：wire 含 industry/industry_reason；行业题票键 judge_type=industry", async () => {
    const spec = makeApplicabilityCoreIndustrySpec();
    const loaded = await spec.load(input, { releaseId: "dim-v6-industry", dimKeys: ["key_action_event"] });
    expect(loaded.questions.map((question) => question.id)).toEqual(["key_action_event", "industry"]);

    const schema = spec.responseSchema(loaded.questions);
    const properties = (
      schema.json_schema as { schema: { properties: Record<string, unknown>; required: string[] } }
    ).schema.properties;
    expect(properties.industry).toEqual({ type: "string", enum: ["美妆护肤", "3C数码"] });
    expect(properties.industry_reason).toEqual({ type: "string" });
    expect(properties.dims).toBeDefined();

    const answer = spec.decodeResponse(
      { industry: "美妆护肤", industry_reason: "卖化妆品", dims: { key_action_event: "适用且核心" }, reasons: { key_action_event: "主要求" } },
      loaded.questions,
    );
    expect(answer.answers.industry).toEqual({ result: "美妆护肤", reason: "卖化妆品" });
    expect(answer.answers.key_action_event).toEqual({ result: "适用且核心", reason: "主要求" });
    expect(encodeVote("industry", spec.resultValue(answer, "industry"), spec.categories?.())).toBe(1);
    expect(encodeVote("dim_applicability", spec.resultValue(answer, "key_action_event"))).toBe(3);
    expect(spec.voteKey({ caseId: "c", genModel: "m" }, "industry", 1)).toMatchObject({ judge_type: "industry" });
    expect(spec.voteKey({ caseId: "c", genModel: "m" }, "key_action_event", 1)).toMatchObject({ judge_type: "dim_applicability" });
  });

  it("行业响应越界拒绝", async () => {
    const spec = makeApplicabilityCoreIndustrySpec();
    const loaded = await spec.load(input, { releaseId: "dim-v6-industry", dimKeys: ["key_action_event"] });
    expect(() =>
      spec.decodeResponse(
        { industry: "不存在类目", industry_reason: "x", dims: { key_action_event: "适用" }, reasons: { key_action_event: "y" } },
        loaded.questions,
      ),
    ).toThrow("行业响应不符合 schema");
  });
});
