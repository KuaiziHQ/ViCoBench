/**
 * 数据集体检 CLI：加载 cases.jsonl 并打印各维度计数；校验全部通过打印 OK、退出码 0。
 *
 * 用法：selfcheck <cases.jsonl 路径或所在目录>
 */
import { loadCases } from "../src/dataset/loadCases.ts";
import type { CaseRow } from "../src/dataset/schema.ts";

interface Counts {
  cases: number;
  materials: number;
  generated_videos: number;
  units: number;
  units_with_duration: number;
  cases_without_materials: number;
  materials_without_mime: number;
}

function countAll(rows: readonly CaseRow[]): Counts {
  const counts: Counts = {
    cases: rows.length,
    materials: 0,
    generated_videos: 0,
    units: 0,
    units_with_duration: 0,
    cases_without_materials: 0,
    materials_without_mime: 0,
  };
  for (const row of rows) {
    counts.materials += row.materials.length;
    if (row.materials.length === 0) counts.cases_without_materials += 1;
    for (const material of row.materials) {
      if (material.mime_type === null) counts.materials_without_mime += 1;
    }
    // 打标/打分的原子单元 = 每条生成视频。
    counts.units += row.generated_videos.length;
    counts.generated_videos += row.generated_videos.length;
    for (const video of row.generated_videos) {
      if (video.duration_seconds !== null) counts.units_with_duration += 1;
    }
  }
  return counts;
}

async function main(argv: readonly string[]): Promise<number> {
  const [target] = argv;
  if (argv.length !== 1 || target === undefined) {
    console.error("usage: selfcheck <cases.jsonl 路径或所在目录>");
    return 2;
  }
  const rows = await loadCases(target);
  const counts = countAll(rows);
  console.log(
    [
      `cases: ${counts.cases}`,
      `materials: ${counts.materials}`,
      `generated_videos: ${counts.generated_videos}`,
      `units: ${counts.units}`,
      `units_with_duration: ${counts.units_with_duration}`,
      `cases_without_materials: ${counts.cases_without_materials}`,
      `materials_without_mime: ${counts.materials_without_mime}`,
    ].join("\n"),
  );
  console.log("OK");
  return 0;
}

main(process.argv.slice(2))
  .then((code: number) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(`selfcheck failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
