// 判定协议单源的对外行为锁点（C.5 票码 / C.6 打标三值）。
// 生产源码行号（batch-runner/src/jobs/judging/scoreProtocols.ts）：
// - 票码表 ACHIEVEMENT_RESULT_CODES :62-71（11–15 = 1–5 分、21 待确认、22 证据不足）；
// - encode/decode/isScore/isState :77-94；
// - 三值取值 :40-44（不适用/适用/适用且核心）与 isApplicableLabel :47-49（适用且核心算适用）；
// - 31 维对照表 ACHIEVEMENT_DIMENSIONS（X1–X22 生成 + E1–E9 编辑，共 31 项）。
import { describe, expect, it } from "vitest";
import {
  ACHIEVEMENT_DIMENSIONS,
  ACHIEVEMENT_DIMENSION_BY_QUESTION_ID,
  ACHIEVEMENT_RESULT_CODES,
  ACHIEVEMENT_SCORES,
  ACHIEVEMENT_STATES,
  CORE_LABEL_VALUES,
  LABEL_APPLICABLE,
  LABEL_APPLICABLE_CORE,
  LABEL_NOT_APPLICABLE,
  LABEL_PROTOCOL_APPLICABILITY_CORE,
  LABEL_PROTOCOL_APPLICABILITY_CORE_INDUSTRY,
  SCORE_PROTOCOL_ACHIEVEMENT_5,
  decodeAchievementResult,
  encodeAchievementResult,
  isAchievementScoreCode,
  isAchievementStateCode,
  isApplicableLabel,
  dimensionBaseIdOf,
} from "../scoreProtocols.ts";

describe("achievement-5 票码（C.5）", () => {
  it("11–15 = 1–5 分，21 待确认，22 证据不足；七个取值一个不漏", () => {
    expect(ACHIEVEMENT_RESULT_CODES).toEqual({
      "1": 11,
      "2": 12,
      "3": 13,
      "4": 14,
      "5": 15,
      待确认: 21,
      证据不足: 22,
    });
  });

  it("encode/decode 可逆；票码落在分数段/例外段的判定互斥", () => {
    for (const score of ACHIEVEMENT_SCORES) {
      const code = encodeAchievementResult(score);
      expect(decodeAchievementResult(code)).toBe(score);
      expect(isAchievementScoreCode(code)).toBe(true);
      expect(isAchievementStateCode(code)).toBe(false);
    }
    for (const state of ACHIEVEMENT_STATES) {
      const code = encodeAchievementResult(state);
      expect(decodeAchievementResult(code)).toBe(state);
      expect(isAchievementStateCode(code)).toBe(true);
      expect(isAchievementScoreCode(code)).toBe(false);
    }
    // 老协议票码（pass=1/fail=2）与例外段不重叠
    expect(isAchievementScoreCode(1)).toBe(false);
    expect(isAchievementStateCode(2)).toBe(false);
    expect(decodeAchievementResult(1)).toBeUndefined();
  });

  it("非法票值拒绝：N/A 不是 achievement-5 的取值", () => {
    expect(() => encodeAchievementResult("N/A")).toThrow("非法 achievement-5 票值");
  });

  it("协议常量与生产一致", () => {
    expect(LABEL_PROTOCOL_APPLICABILITY_CORE).toBe("applicability-core");
    expect(LABEL_PROTOCOL_APPLICABILITY_CORE_INDUSTRY).toBe("applicability-core-industry");
    expect(SCORE_PROTOCOL_ACHIEVEMENT_5).toBe("achievement-5");
  });
});

describe("core-v6 打标三值（C.6）", () => {
  it("三值恰为 不适用/适用/适用且核心；「适用且核心」算适用", () => {
    expect(CORE_LABEL_VALUES).toEqual([LABEL_NOT_APPLICABLE, LABEL_APPLICABLE, LABEL_APPLICABLE_CORE]);
    expect(isApplicableLabel(LABEL_APPLICABLE)).toBe(true);
    expect(isApplicableLabel(LABEL_APPLICABLE_CORE)).toBe(true);
    expect(isApplicableLabel(LABEL_NOT_APPLICABLE)).toBe(false);
    expect(isApplicableLabel("")).toBe(false);
    expect(isApplicableLabel(undefined)).toBe(false);
  });
});

describe("31 维对照表", () => {
  it("恰好 31 个维度，题目 ID 带 v6_ 前缀且唯一", () => {
    expect(ACHIEVEMENT_DIMENSIONS).toHaveLength(31);
    expect(new Set(ACHIEVEMENT_DIMENSIONS.map((d) => d.questionId)).size).toBe(31);
    for (const dimension of ACHIEVEMENT_DIMENSIONS) {
      expect(dimension.questionId.startsWith("v6_")).toBe(true);
      expect(ACHIEVEMENT_DIMENSION_BY_QUESTION_ID.get(dimension.questionId)).toBe(dimension);
    }
  });

  it("编号与题目一一对应（首尾抽查）；dimensionBaseIdOf 去掉 v6_ 前缀", () => {
    expect(ACHIEVEMENT_DIMENSIONS[0]).toMatchObject({ code: "X1", name: "关键动作与事件", group: "A" });
    expect(ACHIEVEMENT_DIMENSIONS[21]).toMatchObject({ code: "X22", name: "表演与面部表情", group: "E" });
    expect(ACHIEVEMENT_DIMENSIONS[22]).toMatchObject({ code: "E1", name: "编辑准确性", group: "F" });
    expect(ACHIEVEMENT_DIMENSIONS[30]).toMatchObject({ code: "E9", name: "运镜保真度", group: "G" });
    expect(dimensionBaseIdOf("v6_key_action_event")).toBe("key_action_event");
    expect(dimensionBaseIdOf("key_action_event")).toBe("key_action_event");
  });
});
