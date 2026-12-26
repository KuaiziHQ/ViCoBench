// 输入快照（B）：题库 / 案例 / 票行的字段名与 open-pipeline/data 的导出一致，
// 快照读取（releaseProtocol / unitContentSource）替换生产 Mongo 查询。
// 生产源码行号：
// - releaseProtocol：batch-runner/src/jobs/judging/scoreProtocols.ts:213-233
//   （approvedOnly 缺省 true；题组不存在抛错；protocol 缺失/null = 老协议；非法值拒绝）；
// - unitContentSource / parseCaseInputParams：batch-runner/src/jobs/vlm/unitContent.ts
//   （getPrompt = case.input_raw.prompt；getRefs = case_material 按 material_index 升序、
//   只留 reference_* 角色；getInputParams = submit_params_json 解析，非 JSON/非对象 → {}）。
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parseCaseInputParams,
  releaseProtocol,
  unitContentSource,
  type PipelineInput,
  type PipelineVoteRow,
  type QuestionBankReleaseRow,
} from "../input.ts";
import { validateCaseRow } from "../../dataset/schema.ts";

/** 只读文件前 bytes 字节：参考票文件 200MB+，整文件 readFileSync 太浪费 */
function readHead(path: URL, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function releaseRow(overrides: Partial<QuestionBankReleaseRow> = {}): QuestionBankReleaseRow {
  return {
    release_id: "rel-x",
    module: "dim_applicability",
    status: "approved",
    protocol: "applicability-core",
    items: [{ question_id: "q", prompt_version: 1 }],
    ...overrides,
  };
}

describe("releaseProtocol（题组协议读取）", () => {
  const inputOf = (releases: QuestionBankReleaseRow[]): PipelineInput => ({
    questionBank: { releases, questions: [], prompt_versions: [] },
    cases: [],
    votes: [],
  });

  it("已批准题组返回 protocol；无 protocol 字段 / null → undefined（老协议）", () => {
    const { protocol: _omitted, ...relOld } = releaseRow({ release_id: "rel-old" });
    const releases = [releaseRow(), relOld, releaseRow({ release_id: "rel-null", protocol: null })];
    const input = inputOf(releases);
    expect(releaseProtocol(input, "rel-x", "dim_applicability")).toBe("applicability-core");
    expect(releaseProtocol(input, "rel-old", "dim_applicability")).toBeUndefined();
    expect(releaseProtocol(input, "rel-null", "dim_applicability")).toBeUndefined();
  });

  it("缺省只认已批准题组；approvedOnly: false 认候选题组；module 不符找不到", () => {
    const draft = releaseRow({ release_id: "rel-draft", status: "draft" });
    const input = inputOf([draft]);
    expect(() => releaseProtocol(input, "rel-draft", "dim_applicability")).toThrow("不存在或未获批准");
    expect(releaseProtocol(input, "rel-draft", "dim_applicability", { approvedOnly: false })).toBe("applicability-core");
    expect(() => releaseProtocol(input, "rel-draft", "video_score")).toThrow("不存在或未获批准");
  });

  it("非法 protocol 值拒绝", () => {
    expect(() => releaseProtocol(inputOf([releaseRow({ protocol: "" })]), "rel-x", "dim_applicability")).toThrow("protocol 非法");
  });
});

describe("parseCaseInputParams（提交参数解析）", () => {
  it("JSON 字符串解析：duration 保 number、aspect_ratio/resolution 保非空文本", () => {
    expect(
      parseCaseInputParams(JSON.stringify({ duration: 15, aspect_ratio: "9:16", resolution: "1080P" })),
    ).toEqual({ duration: 15, aspectRatio: "9:16", resolution: "1080P" });
    expect(parseCaseInputParams(JSON.stringify({ duration: "十秒", aspect_ratio: "  ", resolution: null }))).toEqual({
      duration: "十秒",
    });
  });

  it("非 JSON / 非对象 / null → 空对象，不发明默认值", () => {
    expect(parseCaseInputParams("not-json")).toEqual({});
    expect(parseCaseInputParams(JSON.stringify("text"))).toEqual({});
    expect(parseCaseInputParams(null)).toEqual({});
  });
});

describe("unitContentSource（快照取用源）", () => {
  const input: PipelineInput = {
    questionBank: { releases: [], questions: [], prompt_versions: [] },
    cases: [
      validateCaseRow({
        case_id: "cA",
        prompt: "生成一条 15 秒视频",
        submit_params_json: JSON.stringify({ duration: 15, aspect_ratio: "9:16" }),
        materials: [
          { material_index: 1, role: "reference_video", url: "https://m.test/v.mp4", mime_type: "video/mp4", duration_seconds: 8 },
          { material_index: 0, role: "reference_image", url: "https://m.test/i.png", mime_type: "image/png", duration_seconds: null },
          { material_index: 2, role: "reference_audio", url: "https://m.test/a.mp3", mime_type: "audio/mpeg", duration_seconds: 5 },
        ],
        generated_videos: [
          { gen_model: "m1", url: "https://m.test/g.mp4", duration_seconds: 15, availability: "usable", origin: "production_existing" },
        ],
        source: { queue_id: null, task_id: "t1", tx_id: null },
      }),
    ],
    votes: [],
  };
  const content = unitContentSource(input);

  it("getPrompt 取 case.prompt；getInputParams 取 submit_params_json", async () => {
    expect(await content.getPrompt("cA")).toBe("生成一条 15 秒视频");
    expect(await content.getPrompt("missing")).toBe("");
    expect(await content.getInputParams("cA")).toEqual({ duration: 15, aspectRatio: "9:16" });
  });

  it("getRefs 按 material_index 升序、只留 reference_* 角色（导出约定已排好序）", async () => {
    expect(await content.getRefs("cA")).toEqual([
      { role: "reference_image", url: "https://m.test/i.png" },
      { role: "reference_video", url: "https://m.test/v.mp4" },
      { role: "reference_audio", url: "https://m.test/a.mp3" },
    ]);
    expect(await content.getRefs("missing")).toEqual([]);
  });

  it("同一快照复用同一取用源", () => {
    expect(unitContentSource(input)).toBe(content);
  });
});

describe("快照字段名对齐真实导出（B）", () => {
  const dataUrl = (relative: string) => new URL(`../../../data/${relative}`, import.meta.url);

  // data/ 下的真实导出物可能不在克隆里（cases.jsonl 待脱敏、reference/ 已 gitignore）：缺文件时跳过
  const bankUrl = dataUrl("question_bank.json");
  it.skipIf(!existsSync(bankUrl))("question_bank.json 的 releases/questions/prompt_versions 可直接装进快照（三表键名零映射）", () => {
    const bank = JSON.parse(readFileSync(bankUrl, "utf8")) as PipelineInput["questionBank"];
    const input: PipelineInput = { questionBank: bank, cases: [], votes: [] };
    expect(releaseProtocol(input, "qes-v6", "video_score")).toBe("achievement-5");
    expect(releaseProtocol(input, "dim-v6-industry", "dim_applicability")).toBe("applicability-core-industry");
    expect(releaseProtocol(input, "core-v6", "dim_applicability")).toBe("applicability-core");
    expect(() => releaseProtocol(input, "cell-div-v1", "video_score")).toThrow("不存在或未获批准");
    expect(() => releaseProtocol(input, "no-such-release", "video_score")).toThrow("不存在或未获批准");
  });

  // data/reference/ 被 .gitignore 排除（内部评审票，200MB+）：克隆仓没有该文件时跳过
  const votesUrl = dataUrl("reference/votes.jsonl");
  it.skipIf(!existsSync(votesUrl))("reference/votes.jsonl 的票行（含 _id/证据字段名）可作 PipelineVoteRow 直接消费", () => {
    const rows = readHead(votesUrl, 65_536)
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(0, -1)
      .map((line) => JSON.parse(line) as PipelineVoteRow);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      // 生产票文档键名齐全（与 reference/*.jsonl 一致），核心纯函数可直接吃
      expect(["industry", "dim_applicability", "video_score"]).toContain(row.judge_type);
      expect(typeof row.judge_model).toBe("string");
      expect(row.release_id === undefined || typeof row.release_id === "string").toBe(true);
      expect(row.run_id).toBeTruthy();
    }
  });

  const casesUrl = dataUrl("cases.jsonl");
  it.skipIf(!existsSync(casesUrl))("cases.jsonl 的行经 validateCaseRow 校验后可作快照 cases", () => {
    const head = readHead(casesUrl, 200_000);
    const firstLine = head.split("\n", 1)[0]!;
    const row = validateCaseRow(JSON.parse(firstLine));
    expect(row.generated_videos.length).toBeGreaterThan(0);
    expect(row.generated_videos[0]!.availability).toBe("usable");
  });
});
