/**
 * `cases.jsonl` 加载器：逐行读取 + 逐行校验，出错抛 DatasetError（带文件与行号）。
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { validateCaseRow, type CaseRow } from "./schema.ts";

/** 加载/校验失败。message 带 `<file>[:<line>]: ` 前缀；line 为 null 表示与具体行无关。 */
export class DatasetError extends Error {
  readonly file: string;
  readonly line: number | null;

  constructor(message: string, file: string, line: number | null) {
    super(line === null ? `${file}: ${message}` : `${file}:${line}: ${message}`);
    this.name = "DatasetError";
    this.file = file;
    this.line = line;
  }
}

/** 给目录就取 `<dir>/cases.jsonl`；给文件则原样使用。 */
async function resolveCasesFile(pathOrDir: string): Promise<string> {
  const pathStat = await stat(pathOrDir).catch(() => null);
  if (pathStat === null) {
    throw new DatasetError(`path not found: ${pathOrDir}`, pathOrDir, null);
  }
  if (pathStat.isDirectory()) {
    const casesFile = join(pathOrDir, "cases.jsonl");
    const fileStat = await stat(casesFile).catch(() => null);
    if (fileStat === null) {
      throw new DatasetError(`cases.jsonl not found under directory: ${pathOrDir}`, casesFile, null);
    }
    return casesFile;
  }
  if (pathStat.isFile()) return pathOrDir;
  throw new DatasetError(`path is neither a file nor a directory: ${pathOrDir}`, pathOrDir, null);
}

/**
 * 加载数据集：接受 cases.jsonl 路径或所在目录（目录解析为 `<dir>/cases.jsonl`）。
 * 逐行读取（不是整文件 JSON.parse），每行 JSON.parse 后过 validateCaseRow；
 * 任何一行出错都抛 DatasetError，message 含行号；行间还会拒绝重复 case_id。
 */
export async function loadCases(pathOrDir: string): Promise<CaseRow[]> {
  const file = await resolveCasesFile(pathOrDir);
  // 输入流的 error 会以 rejection 从 readline 的异步迭代中抛出，在下方 catch 统一包上文件上下文。
  const lines = createInterface({
    input: createReadStream(file, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  const rows: CaseRow[] = [];
  const firstLineByCaseId = new Map<string, number>();
  let lineNumber = 0;
  try {
    for await (const line of lines) {
      lineNumber += 1;
      const text = line.trim();
      if (text.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new DatasetError(
          `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
          file,
          lineNumber,
        );
      }
      let row: CaseRow;
      try {
        row = validateCaseRow(parsed);
      } catch (error) {
        throw new DatasetError(error instanceof Error ? error.message : String(error), file, lineNumber);
      }
      const firstLine = firstLineByCaseId.get(row.case_id);
      if (firstLine !== undefined) {
        throw new DatasetError(
          `duplicate case_id ${JSON.stringify(row.case_id)} (first seen at line ${firstLine})`,
          file,
          lineNumber,
        );
      }
      firstLineByCaseId.set(row.case_id, lineNumber);
      rows.push(row);
    }
  } catch (error) {
    if (error instanceof DatasetError) throw error;
    throw new DatasetError(error instanceof Error ? error.message : String(error), file, null);
  } finally {
    lines.close();
  }
  return rows;
}
