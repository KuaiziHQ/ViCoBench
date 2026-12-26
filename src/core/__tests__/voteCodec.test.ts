// 票值 → 票码的编码 / 解码与多数决（C.5 的票码段、C.6 的三值编码在此闭环）。
// 生产源码行号（batch-runner/src/jobs/judging/judgmentVotes.ts）：
// - APPLICABILITY_RESULTS :32（"" / 适用=1 / 不适用=2 / 适用且核心=3）、VIDEO_RESULTS :30（pass=1/fail=2）；
// - encodeVote/decodeVote :46-59（industry 按 categories 1-based 位置编码）；
// - industryCategories :36-45（题版「## 维度 1」段类别表解析，重复/为空即拒绝）；
// - majorityFromCounts :63-92（≥2 个不同评审且严格多于其他码；平票/不足两票/同模型重复 → null）；
// - majorityOrSingleVote :94-113（单评审直接采用；多评审走多数决；attempt 大者优先）。
import { describe, expect, it } from "vitest";
import {
  APPLICABILITY_RESULTS,
  decodeVote,
  encodeVote,
  industryCategories,
  majorityFromCounts,
  majorityOrSingleVote,
} from "../voteCodec.ts";

describe("encodeVote / decodeVote", () => {
  it("video_score：pass=1、fail=2，可逆", () => {
    expect(encodeVote("video_score", "pass")).toBe(1);
    expect(encodeVote("video_score", "fail")).toBe(2);
    expect(decodeVote("video_score", 1)).toBe("pass");
    expect(decodeVote("video_score", 2)).toBe("fail");
  });

  it("dim_applicability：适用=1、不适用=2、适用且核心=3，可逆", () => {
    expect(APPLICABILITY_RESULTS).toEqual(["", "适用", "不适用", "适用且核心"]);
    expect(encodeVote("dim_applicability", "适用")).toBe(1);
    expect(encodeVote("dim_applicability", "不适用")).toBe(2);
    expect(encodeVote("dim_applicability", "适用且核心")).toBe(3);
    expect(decodeVote("dim_applicability", 1)).toBe("适用");
    expect(decodeVote("dim_applicability", 2)).toBe("不适用");
    expect(decodeVote("dim_applicability", 3)).toBe("适用且核心");
  });

  it("industry：按类别表 1-based 位置编码", () => {
    const categories = ["美妆护肤", "3C数码", "本地生活"];
    expect(encodeVote("industry", "美妆护肤", categories)).toBe(1);
    expect(encodeVote("industry", "本地生活", categories)).toBe(3);
    expect(decodeVote("industry", 2, categories)).toBe("3C数码");
  });

  it("非法票值拒绝", () => {
    expect(() => encodeVote("video_score", "适用")).toThrow("非法 video_score 票值");
    expect(() => encodeVote("dim_applicability", "pass")).toThrow("非法 dim_applicability 票值");
    expect(() => encodeVote("industry", "不存在类目", ["美妆护肤"])).toThrow("非法 industry 票值");
  });
});

describe("industryCategories（题版类别表解析）", () => {
  const instruction = [
    "你是打标员。",
    "## 维度 1：行业类目",
    "| 类目 | 定义 |",
    "|---|---|",
    "| 美妆护肤 | 化妆品 |",
    "| 3C数码 | 电子产品 |",
    "## 维度 2：维度适用性",
    "| 类目 |",
  ].join("\n");

  it("从「## 维度 1」段按序取出类别，忽略表头与分隔行", () => {
    expect(industryCategories(instruction)).toEqual(["美妆护肤", "3C数码"]);
  });

  it("缺「## 维度 1」段、空表或重复类别都拒绝", () => {
    expect(() => industryCategories("## 维度 2：x\n| 类目 |")).toThrow("行业题版缺类别表");
    expect(() => industryCategories("## 维度 1：x\n| 类目 | 定义 |\n|---|---|")).toThrow("行业题版类别表为空或重复");
    const dup = "## 维度 1：x\n| 类目 | 定义 |\n|---|---|\n| 美妆 | a |\n| 美妆 | b |";
    expect(() => industryCategories(dup)).toThrow("行业题版类别表为空或重复");
  });
});

describe("majorityFromCounts（合票多数决）", () => {
  it("同一码 ≥2 个不同评审且严格多于其他码 → 该码", () => {
    expect(majorityFromCounts([{ result: 3, judge_model: "a" }, { result: 3, judge_model: "b" }, { result: 2, judge_model: "c" }])).toBe(3);
  });

  it("平票 → null；不足两票 → null；同模型重复行不凑多数", () => {
    expect(majorityFromCounts([{ result: 3, judge_model: "a" }, { result: 2, judge_model: "b" }])).toBeNull();
    expect(majorityFromCounts([{ result: 3, judge_model: "a" }])).toBeNull();
    expect(majorityFromCounts([{ result: 3, judge_model: "a" }, { result: 3, judge_model: "a" }])).toBeNull();
  });

  it("null/undefined 结果行不计", () => {
    expect(majorityFromCounts([{ result: null, judge_model: "a" }, { result: 3, judge_model: "b" }])).toBeNull();
    expect(majorityFromCounts([{ result: 3, judge_model: "a" }, { result: 3, judge_model: "b" }, { result: null, judge_model: "c" }])).toBe(3);
  });
});

describe("majorityOrSingleVote（带 attempt 的合票）", () => {
  it("只有一个评审投过票 → 直接采用它的票码", () => {
    expect(majorityOrSingleVote([{ judge_model: "a", result: 3 }])).toBe(3);
  });

  it("多个评审 → 走多数决；平票 → null", () => {
    expect(majorityOrSingleVote([{ judge_model: "a", result: 3 }, { judge_model: "b", result: 3 }])).toBe(3);
    expect(majorityOrSingleVote([{ judge_model: "a", result: 3 }, { judge_model: "b", result: 2 }])).toBeNull();
  });

  it("同一评审多行以 attempt 最大的一行为准（缺 attempt 视为 1）；null 行不计", () => {
    expect(
      majorityOrSingleVote([
        { judge_model: "a", result: 3, attempt: 1 },
        { judge_model: "a", result: 2, attempt: 2 },
      ]),
    ).toBe(2);
    expect(majorityOrSingleVote([{ judge_model: "a", result: null }])).toBeNull();
    expect(majorityOrSingleVote([])).toBeNull();
  });
});
