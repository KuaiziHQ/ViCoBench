/**
 * cell_label（能力需求「族→格→档」打标）规划核心：题版装载、格目录解析、prompt 组装
 * （含素材 role 计数摘要）、请求体装配、输出解析与校验、参数校验。
 *
 * 源：batch-runner/src/jobs/cellLabel.ts 只搬纯逻辑。不搬：Mongo（题版/池/落账查询）、
 * 账本计数器（生产 ledger 落账）、并发调度（runWorkers / resolveWorkerConcurrency /
 * assertWorkerConcurrency）、重试执行（runJudgeAttempts——HTTP 调用与重试属适配层，
 * 请求体经 buildCellLabelRequestBody 交给 core/judgeClient.ts 同构直连客户端）。
 *
 * - 池：快照 cases（prompt 非空）→ 参考素材 role 计数摘要（只看类型不看内容）
 * - 题版：release（缺省 cell-div-v1）→ question_bank_prompt_versions.machine_instruction（135 格分类法+档规+输出契约）
 * - 批：缺省 25 案例/请求 → 请求体 = system 题版 + user（case_id/prompt/参考素材 摘要 JSON）
 * - 输出：单请求出全 11 族 hits（family/tier/cells/evidence）；一族不落 → default_pool
 * - 落账：cell_label 专属标签集合，不写 judgment（打标是生成前 prompt 级路由前筛）——落库在适配层
 */

import type { PipelineInput } from "./input.ts";

/** 单请求案例数缺省 25（2026-11-27 冒烟定案：50 单请求生成超 10 分钟客户端超时；25 提质提速） */
const CELL_LABEL_BATCH_CASES_PER_REQUEST = 25;
const DEFAULT_RELEASE_ID = "cell-div-v1";
/** 缺省评审模型：与生产 validateCellLabelParams 一致 */
const DEFAULT_MODEL = "qwen3.8-omni-flash";

export const FAMILY_CODES = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "K", "L"] as const;
export const TIER_CODES = ["T1", "T2", "T3"] as const;
export type CellFamilyCode = (typeof FAMILY_CODES)[number];
export type CellTierCode = (typeof TIER_CODES)[number];

/** 纯核心参数：生产 CellLabelParams 去掉调度/账本字段（freezeVersion / judgeModels /
 *  concurrency / rejudge / attempt / dryRun——它们只作用于 Mongo 幂等与 run 调度，核心不吃） */
export interface CellLabelCoreParams {
  releaseId?: string;
  model?: string;
  limit?: number;
  caseIds?: string[];
  /** 单请求案例数（请求体积）：缺省 25，正整数无上限 */
  batchSize?: number;
}

export function validateCellLabelParams(params: unknown): CellLabelCoreParams {
  const p = (params ?? {}) as Partial<CellLabelCoreParams>;
  return {
    releaseId: typeof p.releaseId === "string" && p.releaseId !== "" ? p.releaseId : DEFAULT_RELEASE_ID,
    model: typeof p.model === "string" && p.model !== "" ? p.model : DEFAULT_MODEL,
    ...(p.limit !== undefined ? { limit: p.limit } : {}),
    ...(p.caseIds !== undefined ? { caseIds: p.caseIds } : {}),
    ...(p.batchSize !== undefined ? { batchSize: p.batchSize } : {}),
  };
}

interface PoolCase {
  caseId: string;
  prompt: string;
  materialSummary: string;
}

interface CellHit {
  family: string;
  tier: string;
  cells: string[];
  evidence: string;
}

interface CellLabelAnswer {
  case_id: string;
  hits: CellHit[];
  default_pool: boolean;
}

/** release 钉定题版（生产 loadInstruction 的快照版）：题版必须存在且 items 恰为单题，指令非空 */
export function loadCellInstruction(input: PipelineInput, releaseId: string): string {
  const release = input.questionBank.releases.find((row) => row.release_id === releaseId);
  if (!release) throw new Error(`题版不存在：${releaseId}`);
  const items = release.items ?? [];
  if (items.length !== 1) throw new Error(`cell_label 题版必须恰为单题，实际 ${items.length}`);
  const item = items[0]!;
  const pv = input.questionBank.prompt_versions.find(
    (row) => row.question_id === item.question_id && row.prompt_version === item.prompt_version,
  );
  if (!pv || typeof pv.machine_instruction !== "string" || pv.machine_instruction.trim() === "") {
    throw new Error(`题版指令缺失：${item.question_id}@p${item.prompt_version}`);
  }
  return pv.machine_instruction;
}

/** 从题版指令行解析格号目录（行首 "- A6 …"/"- I-C1-D …" 形式；T1-T3 档位行同构须排除）。解析为空说明题版格式漂移，必须显式报错而非放行。 */
export function extractCellCatalog(instruction: string): Set<string> {
  const cells = new Set<string>();
  for (const line of instruction.split("\n")) {
    const m = /^\s*[-*]?\s*([A-Z](?:-[A-Z])?\d{1,2}(?:-[A-Z])?)\s/.exec(line);
    if (m && !/^T\d$/.test(m[1]!)) cells.add(m[1]!);
  }
  return cells;
}

/**
 * 装载打标池（生产 loadPool 的快照版）：cases 按 case_id 升序（生产 sort({case_id: 1})）、
 * limit 截断（生产 limit(params.limit ?? 0)，0 = 不限）、prompt 为空的案例不成池；
 * 素材摘要 = 各 role 计数（生产 case_material 按 (case_id, role) $group 计数；快照 materials
 * 只含 reference_* 三角色——数据集导出口径，role 字符串与生产同名）。
 */
export function loadCellPool(input: PipelineInput, params: CellLabelCoreParams): PoolCase[] {
  const allowed = params.caseIds !== undefined && params.caseIds.length > 0 ? new Set(params.caseIds) : null;
  const sorted = input.cases
    .filter((row) => allowed === null || allowed.has(row.case_id))
    .sort((left, right) => (left.case_id < right.case_id ? -1 : left.case_id > right.case_id ? 1 : 0));
  const limit = params.limit ?? 0;
  const rows = limit > 0 ? sorted.slice(0, limit) : sorted;

  const out: PoolCase[] = [];
  for (const row of rows) {
    if (row.prompt.trim() === "") continue;
    const counts = new Map<string, number>();
    for (const material of row.materials) counts.set(material.role, (counts.get(material.role) ?? 0) + 1);
    const mats = [...counts].map(([role, n]) => `${role}×${n}`);
    out.push({ caseId: row.case_id, prompt: row.prompt, materialSummary: mats.length > 0 ? mats.join("、") : "无参考素材" });
  }
  return out;
}

function buildUserPrompt(batch: readonly PoolCase[]): string {
  const items = batch.map((c) => ({
    case_id: c.caseId,
    prompt: c.prompt,
    参考素材: c.materialSummary,
  }));
  return JSON.stringify(items);
}

/**
 * 组装单批次请求体（生产 run() 内联的 body 逐字抽出：messages / temperature 0.3 /
 * response_format 的 cell_label_batch strict schema——cells 枚举 = 题版目录、maxItems 1）。
 * 调用方经 core/judgeClient.ts 的直连客户端发出（生产走 generateDirectJudgeText + runJudgeAttempts）。
 */
export function buildCellLabelRequestBody(
  model: string,
  instruction: string,
  batch: readonly PoolCase[],
  cellCatalog: ReadonlySet<string>,
): Record<string, unknown> {
  return {
    model,
    messages: [
      { role: "system", content: instruction },
      { role: "user", content: buildUserPrompt(batch) },
    ],
    temperature: 0.3,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "cell_label_batch",
        strict: true,
        schema: {
          type: "object",
          properties: {
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  case_id: { type: "string" },
                  hits: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        family: { type: "string", enum: [...FAMILY_CODES] },
                        tier: { type: "string", enum: [...TIER_CODES] },
                        cells: { type: "array", items: { type: "string", enum: [...cellCatalog] }, maxItems: 1 },
                        evidence: { type: "string" },
                      },
                      required: ["family", "tier", "cells", "evidence"],
                      additionalProperties: false,
                    },
                  },
                  default_pool: { type: "boolean" },
                },
                required: ["case_id", "hits", "default_pool"],
                additionalProperties: false,
              },
            },
          },
          required: ["items"],
          additionalProperties: false,
        },
      },
    },
  };
}

/**
 * 解析 LLM 输出（生产 parseAnswers 逐字照抄）：无效 case_id 跳过；family/tier 不在
 * 枚举内的 hit 丢弃；**格号必须来自题版目录，目录外一律拒收（抛错，不产出结果）**；
 * 一族不落 → default_pool。
 */
export function parseAnswers(text: string, validCaseIds: Set<string>, cellCatalog: Set<string>): CellLabelAnswer[] {
  let arr: unknown;
  try {
    const parsed = JSON.parse(text) as { items?: unknown } | unknown[];
    arr = Array.isArray(parsed) ? parsed : parsed.items;
  } catch {
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start === -1 || end === -1 || end <= start) throw new Error(`LLM 输出无 JSON 数组：${text.slice(0, 120)}`);
    arr = JSON.parse(text.slice(start, end + 1));
  }
  const list = (Array.isArray(arr) ? arr : []) as Array<Record<string, unknown>>;
  const out: CellLabelAnswer[] = [];
  for (const a of list) {
    const caseId = String(a.case_id ?? "");
    if (!validCaseIds.has(caseId)) continue;
    const rawHits = Array.isArray(a.hits) ? (a.hits as Array<Record<string, unknown>>) : [];
    const hits: CellHit[] = [];
    for (const h of rawHits) {
      const family = String(h.family ?? "");
      const tier = String(h.tier ?? "");
      if (!(FAMILY_CODES as readonly string[]).includes(family)) continue;
      if (!(TIER_CODES as readonly string[]).includes(tier)) continue;
      const cells = Array.isArray(h.cells) ? (h.cells as unknown[]).map((c) => String(c)) : [];
      for (const cell of cells) {
        if (!cellCatalog.has(cell)) throw new Error(`LLM 输出清单外格号：${cell}（题版目录 ${cellCatalog.size} 格）`);
      }
      hits.push({
        family,
        tier,
        cells,
        evidence: String(h.evidence ?? ""),
      });
    }
    out.push({ case_id: caseId, hits, default_pool: a.default_pool === true || hits.length === 0 });
  }
  return out;
}

/** 批切分（生产 run() 内联：todo 按 batchSize 切批；缺省 25） */
export function splitCellBatches(pool: readonly PoolCase[], batchSize: number = CELL_LABEL_BATCH_CASES_PER_REQUEST): PoolCase[][] {
  const batches: PoolCase[][] = [];
  for (let i = 0; i < pool.length; i += batchSize) batches.push([...pool.slice(i, i + batchSize)] as PoolCase[]);
  return batches;
}
