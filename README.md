# ViCoBench: A Routing Benchmark for Commercial Video Generation and Editing Built on Large-Scale Real-World Production Data

[![arXiv](https://img.shields.io/badge/arXiv-2612.36772-b31b1b.svg)](https://arxiv.org/abs/2612.36772)

## Abstract

> Video generation models are proliferating and are being deployed at scale for commercial video production, with more models now reaching state-of-the-art quality. Evaluation practice has not kept pace: operator-based benchmarks are increasingly saturated, and both they and the public arenas score cases authored to probe specific capabilities rather than sampled from production traffic, in volumes too small for per-scenario conclusions. We argue that what is missing is a benchmark that is simultaneously non-saturated, comprehensive in case coverage, reproducible, and production relevant. We present VicoBenchmark, which measures commercial video generation capability as a capability map over 36+ industries and 180+ application scenarios, mined from more than ten million real production tasks. Every case is scored against 31 static, evidence-carrying questions (22 generation and 9 editing dimensions) by three different video-language models, and every verdict carries timecoded evidence, so the scoring is auditable rather than merely assertable. We specify four annotation-free checks of the judges, together with a human paired-comparison protocol on a 275-case cross-model set and three alignment metrics: score-gap direction consistency (wg), high-score inflation (qk), and task-achievement human-machine deviation (bm). Our deliverable is deliberately not a leaderboard but a capability map with per-scenario achievement rates. The current snapshot of seven models already shows why: the best-performing model changes with the application scenario, with the industry, and with the task-demand tier, a structure no single ranking can carry.

## What this repository contains

| Included | Not included |
| --- | --- |
| Dataset schema (single source of truth) + loader + selfcheck + HuggingFace verification script | The real case data `data/cases.jsonl` (customer prompts, reference material and generated video URLs; pending de-identification) |
| Labelling / scoring core `src/core/` (12 source files): 31-dimension question assembly, vote codes, applicability gating, vote combination and tiers, rate-limit gate, judge client | Internal judge votes `data/reference/` |
| Question bank `data/question_bank.json` (releases / questions / prompt versions) | The adapter layer (input source / vote sink / progress / CLI entry point) and end-to-end batch runs |
| Synthetic sample `src/dataset/__tests__/fixtures/cases.sample.jsonl` | — |
| License: Apache-2.0 — see `LICENSE` | |

The core is entirely pure functions, or functions that only consume injected snapshots: **no database connection, no file reads, no ledger writes**; all data enters through files. The schema in this repository is the format used to export internal freeze sets; one export instance (275 cases / 1,977 generated units) is not published here (whether the 275-case cross-model set named in the paper abstract is that export has not been verified).

## Data format

`cases.jsonl` holds one case per line; field names and types are defined in `src/dataset/schema.ts` (the single source of truth; both the exporter and the loader follow it strictly). Key points:

- The top-level keys are fixed: `case_id` / `prompt` / `submit_params_json` / `materials` / `generated_videos` / `source`; no additions, removals or renames;
- Missing values are always `null` (never `0`, an empty string or an absent key);
- `materials` is sorted by `material_index` ascending, `generated_videos` by `gen_model` then `url`, ascending;
- `SCHEMA_VERSION = 1`;
- Media are **URL strings** (not bytes, not HF `Image()` / `Video()` features).

## Quick start

Requires Node >= 20.

```sh
npm install            # dev dependencies only: typescript / tsx / vitest / @types/node
npm run typecheck
npm test
npx tsx tools/selfcheck.ts src/dataset/__tests__/fixtures/cases.sample.jsonl
```

Tests that depend on the real data skip automatically when the files are absent, so a fresh clone needs no data files. When everything passes, selfcheck prints the per-dimension counts, outputs `OK` and exits 0; if any line is invalid it reports the error (with file and line number) and exits non-zero. What the counts mean:

| Count | Meaning |
| --- | --- |
| `cases` | Number of case lines |
| `materials` | Total number of reference materials |
| `generated_videos` | Total number of generated videos |
| `units` | Number of scoring units (= number of generated videos) |
| `units_with_duration` | Number of scoring units that carry a duration |
| `cases_without_materials` | Number of cases with no material at all |
| `materials_without_mime` | Number of materials missing `mime_type` |

HuggingFace format verification (optional, needs `pip install datasets`; the argument is the **directory that contains `cases.jsonl`**):

```sh
python tools/verify_hf_dataset.py <export-dir> --expect-rows <N>
```

## Citation

```bibtex
@misc{deng2026vicobenchmark,
      title={VicoBenchmark: a routing benchmark for commercial video generation, built on large-scale real production tasks},
      author={Deng Weijian and Wei MingKang and Chen WanFeng and Chen Long},
      year={2026},
      eprint={2612.36772},
      archivePrefix={arXiv},
      primaryClass={cs.CV},
      url={https://arxiv.org/abs/2612.36772}
}
```

## License

Code in this repository is licensed under the Apache License 2.0 — see [`LICENSE`](LICENSE).

Copyright 2026 Kuaizi Technology

The desensitized dataset is published separately under its own terms: <https://huggingface.co/datasets/KuaiziHQ/ViCoBench>
