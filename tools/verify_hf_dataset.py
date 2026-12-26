#!/usr/bin/env python3
"""独立复核：用 HuggingFace datasets 加载 cases.jsonl，断言行数与列名集合。

用法：
    python tools/verify_hf_dataset.py <cases.jsonl 路径或所在目录> [--expect-rows N]
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

# 与 src/dataset/schema.ts 的 CaseRow 顶层键保持一致（唯一真源在 schema.ts）。
EXPECTED_COLUMNS = frozenset(
    {"case_id", "prompt", "submit_params_json", "materials", "generated_videos", "source"}
)


def resolve_cases_path(path_or_dir: str) -> Path:
    path = Path(path_or_dir)
    if path.is_dir():
        return path / "cases.jsonl"
    return path


def count_non_empty_lines(path: Path) -> int:
    with path.open("r", encoding="utf-8") as handle:
        return sum(1 for line in handle if line.strip())


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", help="cases.jsonl 路径，或包含它的目录")
    parser.add_argument("--expect-rows", type=int, metavar="N", default=None, help="期望的行数（可选）")
    args = parser.parse_args()

    try:
        from datasets import load_dataset
    except ImportError:
        print("需要先安装 datasets", file=sys.stderr)
        return 2

    cases_path = resolve_cases_path(args.path)
    if not cases_path.is_file():
        print(f"cases 文件不存在: {cases_path}", file=sys.stderr)
        return 1

    dataset = load_dataset("json", data_files=str(cases_path), split="train")
    columns = frozenset(dataset.column_names)
    num_rows = int(dataset.num_rows)

    problems = []
    if columns != EXPECTED_COLUMNS:
        problems.append(
            f"列名集合不符: 实际 {sorted(columns)} != 期望 {sorted(EXPECTED_COLUMNS)}"
        )
    file_rows = count_non_empty_lines(cases_path)
    if num_rows != file_rows:
        problems.append(f"行数与文件非空行数不符: datasets={num_rows} != file={file_rows}")
    if args.expect_rows is not None and num_rows != args.expect_rows:
        problems.append(f"行数与期望不符: datasets={num_rows} != expect={args.expect_rows}")

    if problems:
        for problem in problems:
            print(f"FAIL: {problem}", file=sys.stderr)
        return 1

    print(f"rows: {num_rows}")
    print(f"columns: {', '.join(sorted(columns))}")
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
