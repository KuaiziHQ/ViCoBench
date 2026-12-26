/**
 * open-pipeline 数据集形状的唯一真源（single source of truth）。
 *
 * `cases.jsonl` 一行一个案例（`CaseRow`），字段名与类型逐字固定，不许增删改名；
 * 缺失的值一律写 `null`（不许用 0 / 空串 / 直接缺键来表示缺值）。
 *
 * 顶层形状：
 * - CaseRow:           case_id, prompt, submit_params_json, materials, generated_videos, source
 * - MaterialRow:       material_index, role, url, mime_type, duration_seconds
 * - GeneratedVideoRow: gen_model, url, duration_seconds, availability, origin
 * - CaseSource:        queue_id, task_id, tx_id
 *
 * 约定（导出器同样必须遵守；校验器只管形状，不管排序）：
 * - materials 按 material_index 升序；generated_videos 按 gen_model、url 升序；
 *   行序 = 冻结集 case_ids 的顺序。
 * - case_id / prompt / url / gen_model 必须是非空字符串。
 * - role 只允许 reference_image | reference_video | reference_audio。
 * - material_index 必须是 >= 0 的整数。
 * - mime_type / duration_seconds 及 source 的三个字段允许为 null，其余键一律必填。
 */

/** 数据形状版本；发生破坏性变更时 +1。 */
export const SCHEMA_VERSION = 1;

export const MATERIAL_ROLES = ["reference_image", "reference_video", "reference_audio"] as const;

export type MaterialRole = (typeof MATERIAL_ROLES)[number];

export interface MaterialRow {
  material_index: number;
  role: MaterialRole;
  url: string;
  mime_type: string | null;
  duration_seconds: number | null;
}

export interface GeneratedVideoRow {
  gen_model: string;
  url: string;
  duration_seconds: number | null;
  availability: string;
  origin: string;
}

export interface CaseSource {
  queue_id: string | null;
  task_id: string | null;
  tx_id: string | null;
}

export interface CaseRow {
  case_id: string;
  prompt: string;
  submit_params_json: string;
  materials: MaterialRow[];
  generated_videos: GeneratedVideoRow[];
  source: CaseSource;
}

/** 形状校验失败时抛出；message 自带字段路径，如 `case.materials[1].role: ...`。 */
export class SchemaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaValidationError";
  }
}

// ---------------------------------------------------------------------------
// 校验器
// ---------------------------------------------------------------------------

const CASE_KEYS = [
  "case_id",
  "prompt",
  "submit_params_json",
  "materials",
  "generated_videos",
  "source",
] as const;
const MATERIAL_KEYS = ["material_index", "role", "url", "mime_type", "duration_seconds"] as const;
const VIDEO_KEYS = ["gen_model", "url", "duration_seconds", "availability", "origin"] as const;
const SOURCE_KEYS = ["queue_id", "task_id", "tx_id"] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function fail(path: string, message: string): never {
  throw new SchemaValidationError(`${path}: ${message}`);
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(record)) {
    if (!(allowed as readonly string[]).includes(key)) {
      fail(path, `unknown key "${key}" (allowed: ${allowed.join(", ")})`);
    }
  }
}

function hasKey(record: Record<string, unknown>, key: string): boolean {
  return key in record && record[key] !== undefined;
}

function requireString(record: Record<string, unknown>, key: string, path: string): string {
  if (!hasKey(record, key)) fail(path, `missing required key "${key}"`);
  const value = record[key];
  if (typeof value !== "string") fail(path, `"${key}" must be a string, got ${describe(value)}`);
  return value;
}

function requireNonEmptyString(record: Record<string, unknown>, key: string, path: string): string {
  const value = requireString(record, key, path);
  if (value.length === 0) fail(path, `"${key}" must be a non-empty string, got ""`);
  return value;
}

function requireNullableString(record: Record<string, unknown>, key: string, path: string): string | null {
  if (!hasKey(record, key)) fail(path, `missing required key "${key}"`);
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== "string") fail(path, `"${key}" must be a string or null, got ${describe(value)}`);
  return value;
}

function requireNullableNumber(record: Record<string, unknown>, key: string, path: string): number | null {
  if (!hasKey(record, key)) fail(path, `missing required key "${key}"`);
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(path, `"${key}" must be a finite number or null, got ${describe(value)}`);
  }
  return value;
}

function requireArray(record: Record<string, unknown>, key: string, path: string): unknown[] {
  if (!hasKey(record, key)) fail(path, `missing required key "${key}"`);
  const value = record[key];
  if (!Array.isArray(value)) fail(path, `"${key}" must be an array, got ${describe(value)}`);
  return value;
}

function isMaterialRole(value: string): value is MaterialRole {
  return (MATERIAL_ROLES as readonly string[]).includes(value);
}

function validateMaterialRow(input: unknown, path: string): MaterialRow {
  if (!isRecord(input)) fail(path, `must be an object, got ${describe(input)}`);
  rejectUnknownKeys(input, MATERIAL_KEYS, path);
  if (!hasKey(input, "material_index")) fail(path, `missing required key "material_index"`);
  const materialIndex = input["material_index"];
  if (typeof materialIndex !== "number" || !Number.isInteger(materialIndex)) {
    fail(path, `"material_index" must be an integer, got ${describe(materialIndex)}`);
  }
  if (materialIndex < 0) fail(path, `"material_index" must be >= 0, got ${materialIndex}`);
  const role = requireString(input, "role", path);
  if (!isMaterialRole(role)) {
    fail(path, `"role" must be one of ${MATERIAL_ROLES.join(" | ")}, got ${JSON.stringify(role)}`);
  }
  return {
    material_index: materialIndex,
    role,
    url: requireNonEmptyString(input, "url", path),
    mime_type: requireNullableString(input, "mime_type", path),
    duration_seconds: requireNullableNumber(input, "duration_seconds", path),
  };
}

function validateGeneratedVideoRow(input: unknown, path: string): GeneratedVideoRow {
  if (!isRecord(input)) fail(path, `must be an object, got ${describe(input)}`);
  rejectUnknownKeys(input, VIDEO_KEYS, path);
  return {
    gen_model: requireNonEmptyString(input, "gen_model", path),
    url: requireNonEmptyString(input, "url", path),
    duration_seconds: requireNullableNumber(input, "duration_seconds", path),
    availability: requireString(input, "availability", path),
    origin: requireString(input, "origin", path),
  };
}

function validateCaseSource(input: unknown, path: string): CaseSource {
  if (!isRecord(input)) fail(path, `must be an object, got ${describe(input)}`);
  rejectUnknownKeys(input, SOURCE_KEYS, path);
  return {
    queue_id: requireNullableString(input, "queue_id", path),
    task_id: requireNullableString(input, "task_id", path),
    tx_id: requireNullableString(input, "tx_id", path),
  };
}

/**
 * 校验单条案例。任何形状漂移（未知键、缺键、类型不符、非法枚举、非整数下标、
 * 非空字符串字段为空）都会抛 SchemaValidationError，message 带字段路径。
 */
export function validateCaseRow(row: unknown, path = "case"): CaseRow {
  if (!isRecord(row)) fail(path, `must be an object, got ${describe(row)}`);
  rejectUnknownKeys(row, CASE_KEYS, path);
  const caseId = requireNonEmptyString(row, "case_id", path);
  const prompt = requireNonEmptyString(row, "prompt", path);
  const submitParamsJson = requireString(row, "submit_params_json", path);
  const materials = requireArray(row, "materials", path).map((material, index) =>
    validateMaterialRow(material, `${path}.materials[${index}]`),
  );
  const generatedVideos = requireArray(row, "generated_videos", path).map((video, index) =>
    validateGeneratedVideoRow(video, `${path}.generated_videos[${index}]`),
  );
  if (!hasKey(row, "source")) fail(path, `missing required key "source"`);
  const source = validateCaseSource(row["source"], `${path}.source`);
  return {
    case_id: caseId,
    prompt,
    submit_params_json: submitParamsJson,
    materials,
    generated_videos: generatedVideos,
    source,
  };
}

/** 校验整份数据：逐条 validateCaseRow，并拒绝重复 case_id。 */
export function validateDataset(rows: readonly unknown[]): CaseRow[] {
  const validated = rows.map((row, index) => validateCaseRow(row, `dataset[${index}]`));
  const firstSeenAt = new Map<string, number>();
  for (const [index, row] of validated.entries()) {
    const first = firstSeenAt.get(row.case_id);
    if (first !== undefined) {
      fail(
        `dataset[${index}]`,
        `duplicate case_id ${JSON.stringify(row.case_id)} (first seen at dataset[${first}])`,
      );
    }
    firstSeenAt.set(row.case_id, index);
  }
  return validated;
}
