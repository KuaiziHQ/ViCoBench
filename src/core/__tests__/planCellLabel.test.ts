// cell_label 规划核心（planCellLabel.ts）的行为锁点：C.7 格号目录与拒收。
// 生产源码行号（batch-runner/src/jobs/cellLabel.ts）：
// - extractCellCatalog :95-101（行首「- A6 …」/「- I-C1-D …」格号目录；T1-T3 档位行同构须排除；
//   解析为空说明题版漂移，必须显式报错而非放行——生产 run() :218）；
// - parseAnswers :164-197（目录外格号一律拒收 :192 且不产出结果；family/tier 枚举外丢弃；
//   一族不落 → default_pool；无效 case_id 跳过）；
// - 素材 role 计数摘要 :144-153（`${role}×${n}`、「无参考素材」）；
// - 参数缺省 :74-89（releaseId=cell-div-v1、model=qwen3.8-omni-flash）；
// - 请求体 :237-297（temperature 0.3；cells 枚举 = 题版目录、maxItems 1）；批大小缺省 25 :19。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CaseRow } from "../../dataset/schema.ts";
import type { PipelineInput, QuestionBankReleaseRow } from "../input.ts";
import {
  FAMILY_CODES,
  TIER_CODES,
  buildCellLabelRequestBody,
  extractCellCatalog,
  loadCellInstruction,
  loadCellPool,
  parseAnswers,
  splitCellBatches,
  validateCellLabelParams,
} from "../planCellLabel.ts";

const INSTRUCTION = [
  "你是打标员。",
  "# 分类法（2 族示例）",
  "## A 源视频像素编辑",
  "- A1 单对象替换·弱冻结：沿用原轨迹",
  "- A6 擦除叠加符号层：字幕/水印/logo",
  "## I 运镜",
  "- I-A1 固定机位：不变焦",
  "- I-C1-D 一镜到底：不切镜",
  "- I-C1-Z 不变焦：无推拉",
  "档位：T1 / T2 / T3",
  "普通文本行 A9 不以列表出现",
].join("\n");

const CATALOG = new Set(["A1", "A6", "I-A1", "I-C1-D", "I-C1-Z"]);

function cellCase(caseId: string, overrides: Partial<CaseRow> = {}): CaseRow {
  return {
    case_id: caseId,
    prompt: `任务 ${caseId}`,
    submit_params_json: "{}",
    materials: [],
    generated_videos: [],
    source: { queue_id: null, task_id: null, tx_id: null },
    ...overrides,
  };
}

describe("extractCellCatalog（C.7 格号目录解析）", () => {
  it("解析行首格号（含跨段 I-C1-D）；T1-T3 档位行排除；非列表行不误收", () => {
    expect(extractCellCatalog(INSTRUCTION)).toEqual(CATALOG);
  });

  it("真实题版 cell-div-v1 恰好 135 格", () => {
    const bank = JSON.parse(
      readFileSync(new URL("../../../data/question_bank.json", import.meta.url), "utf8"),
    ) as { prompt_versions: Array<{ question_id: string; prompt_version: number; machine_instruction: string }> };
    const pv = bank.prompt_versions.find((row) => row.question_id === "cell_div_v1" && row.prompt_version === 2)!;
    expect(extractCellCatalog(pv.machine_instruction)).toHaveLength(135);
  });

  it("解析为空 = 题版格式漂移（生产 :218 显式报错而非放行）", () => {
    expect(extractCellCatalog("没有任何格号行的题版")).toEqual(new Set());
  });
});

describe("parseAnswers（C.7 目录外格号必须拒收）", () => {
  const validCaseIds = new Set(["cA", "cB"]);

  it("合法输出解析出 hits；无效 case_id 跳过；family/tier 枚举外的丢弃", () => {
    const answers = parseAnswers(
      JSON.stringify([
        {
          case_id: "cA",
          hits: [
            { family: "A", tier: "T1", cells: ["A1"], evidence: "替换" },
            { family: "Z9", tier: "T1", cells: ["A1"], evidence: "族不存在" },
            { family: "A", tier: "T9", cells: ["A1"], evidence: "档不存在" },
          ],
          default_pool: false,
        },
        { case_id: "unknown-case", hits: [{ family: "A", tier: "T1", cells: ["A1"], evidence: "x" }], default_pool: false },
        { case_id: "cB", hits: [], default_pool: false },
      ]),
      validCaseIds,
      CATALOG,
    );
    expect(answers).toEqual([
      {
        case_id: "cA",
        hits: [{ family: "A", tier: "T1", cells: ["A1"], evidence: "替换" }],
        default_pool: false,
      },
      { case_id: "cB", hits: [], default_pool: true },
    ]);
  });

  it("目录外格号一律拒收且不产出结果（抛错）", () => {
    expect(() =>
      parseAnswers(
        JSON.stringify([{ case_id: "cA", hits: [{ family: "A", tier: "T1", cells: ["A99"], evidence: "x" }], default_pool: false }]),
        validCaseIds,
        CATALOG,
      ),
    ).toThrow("清单外格号：A99（题版目录 5 格）");
  });

  it("非 JSON 数组文本报原始错误；{items: []} 包装形状可解析", () => {
    expect(() => parseAnswers("garbage", validCaseIds, CATALOG)).toThrow("LLM 输出无 JSON 数组");
    const wrapped = parseAnswers(
      JSON.stringify({ items: [{ case_id: "cA", hits: [{ family: "A", tier: "T3", cells: ["A6"], evidence: "e" }], default_pool: false }] }),
      validCaseIds,
      CATALOG,
    );
    expect(wrapped[0]!.hits[0]!.cells).toEqual(["A6"]);
  });
});

describe("题版装载与池装配", () => {
  const CELL_RELEASE: QuestionBankReleaseRow = {
    release_id: "cell-div-v1",
    module: "cell_label",
    status: "approved",
    protocol: null,
    items: [{ question_id: "cell_div_v1", prompt_version: 2 }],
  };
  const input: PipelineInput = {
    questionBank: {
      releases: [CELL_RELEASE],
      questions: [],
      prompt_versions: [{ question_id: "cell_div_v1", prompt_version: 2, machine_instruction: INSTRUCTION }],
    },
    cases: [
      cellCase("cB", { prompt: "任务 B" }),
      cellCase("cA", {
        prompt: "任务 A",
        materials: [
          { material_index: 0, role: "reference_image", url: "https://m.test/1.png", mime_type: "image/png", duration_seconds: null },
          { material_index: 1, role: "reference_image", url: "https://m.test/2.png", mime_type: "image/png", duration_seconds: null },
          { material_index: 2, role: "reference_video", url: "https://m.test/v.mp4", mime_type: "video/mp4", duration_seconds: 5 },
        ],
      }),
      cellCase("cEmpty", { prompt: "   " }),
    ],
    votes: [],
  };

  it("loadCellInstruction：release 钉定题版；缺题版/多题/缺指令都拒绝", () => {
    expect(loadCellInstruction(input, "cell-div-v1")).toBe(INSTRUCTION);
    expect(() => loadCellInstruction(input, "no-such")).toThrow("题版不存在：no-such");
    const multi: PipelineInput = {
      ...input,
      questionBank: {
        ...input.questionBank,
        releases: [{ ...CELL_RELEASE, items: [{ question_id: "a", prompt_version: 1 }, { question_id: "b", prompt_version: 1 }] }],
      },
    };
    expect(() => loadCellInstruction(multi, "cell-div-v1")).toThrow("cell_label 题版必须恰为单题，实际 2");
  });

  it("loadCellPool：按 case_id 升序、空 prompt 跳过、素材 role 计数摘要（生产 :144-153）", () => {
    const pool = loadCellPool(input, validateCellLabelParams({}));
    expect(pool.map((row) => row.caseId)).toEqual(["cA", "cB"]);
    expect(pool[0]!.materialSummary).toBe("reference_image×2、reference_video×1");
    expect(pool[1]!.materialSummary).toBe("无参考素材");
  });

  it("caseIds 过滤与 limit 截断（生产 loadPool 的 match/sort/limit 语义）", () => {
    const byIds = loadCellPool(input, { caseIds: ["cB"] });
    expect(byIds.map((row) => row.caseId)).toEqual(["cB"]);
    const limited = loadCellPool(input, { limit: 1 });
    expect(limited.map((row) => row.caseId)).toEqual(["cA"]);
  });
});

describe("参数与请求体", () => {
  it("validateCellLabelParams 缺省值（生产 :74-89）", () => {
    expect(validateCellLabelParams({})).toMatchObject({ releaseId: "cell-div-v1", model: "qwen3.8-omni-flash" });
    expect(validateCellLabelParams({ releaseId: "", model: "" })).toMatchObject({ releaseId: "cell-div-v1", model: "qwen3.8-omni-flash" });
    expect(validateCellLabelParams({ releaseId: "x", model: "m", limit: 3, caseIds: ["c"], batchSize: 10 })).toEqual({
      releaseId: "x",
      model: "m",
      limit: 3,
      caseIds: ["c"],
      batchSize: 10,
    });
  });

  it("buildCellLabelRequestBody：system=题版 / user=批次 JSON / temperature 0.3 / cells 枚举=目录且 maxItems 1", () => {
    const pool = loadCellPool(
      {
        questionBank: { releases: [], questions: [], prompt_versions: [] },
        cases: [cellCase("cA")],
        votes: [],
      },
      {},
    );
    const body = buildCellLabelRequestBody("qwen3.8-omni-flash", INSTRUCTION, pool, CATALOG) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
      temperature: number;
      response_format: Record<string, unknown>;
    };
    expect(body.model).toBe("qwen3.8-omni-flash");
    expect(body.messages[0]).toEqual({ role: "system", content: INSTRUCTION });
    expect(JSON.parse(body.messages[1]!.content)).toEqual([{ case_id: "cA", prompt: "任务 cA", 参考素材: "无参考素材" }]);
    expect(body.temperature).toBe(0.3);
    const hitProperties = (
      (body.response_format.json_schema as { schema: { properties: { items: { items: { properties: { hits: { items: { properties: Record<string, unknown> } } } } } } } }).schema.properties.items.items
        .properties.hits.items.properties
    );
    expect(hitProperties.family).toEqual({ type: "string", enum: [...FAMILY_CODES] });
    expect(hitProperties.tier).toEqual({ type: "string", enum: [...TIER_CODES] });
    expect(hitProperties.cells).toEqual({ type: "array", items: { type: "string", enum: [...CATALOG] }, maxItems: 1 });
  });

  it("批切分缺省 25 案例/请求（生产 :19 定案）", () => {
    const pool = Array.from({ length: 60 }, (_unused, index) => ({ caseId: `c${index}`, prompt: "p", materialSummary: "无参考素材" }));
    const batches = splitCellBatches(pool);
    expect(batches.map((batch) => batch.length)).toEqual([25, 25, 10]);
    expect(splitCellBatches(pool, 60)).toHaveLength(1);
  });
});
