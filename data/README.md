---
pretty_name: "Calibration freeze-set export (275 cases)"
---

# Freeze-set export (jsonl)

A read-only export of an internal video-generation evaluation freeze set:

- `cases.jsonl` — the main table, one case per line: task prompt, reference materials, generated videos per model, and provenance fields;
- `question_bank.json` — the accompanying labelling / scoring question bank (releases / questions / prompt versions);
- `manifest.json` — counts for this export and the question-bank field mapping;
- `reference/votes.jsonl`, `reference/cell_label.jsonl` — optional (exported with `--include-reference-votes`): raw votes from the internal judge models, filtered by this freeze set's `case_id` and written line by line as stored, for reference only. `votes.jsonl` is the union of the legacy vote collection and each release's own collection, following the production read rule; all three vote types (industry / dim_applicability / video_score) are in it, and consumers filter by `judge_type` and `release_id`.

## Row shape (cases.jsonl, one line = one case)

```json
{
  "case_id": "string, non-empty",
  "prompt": "string, non-empty",
  "submit_params_json": "string, non-empty (the raw submitted-params JSON text, not parsed, not rewritten)",
  "materials": [
    {
      "material_index": "int (>= 0)",
      "role": "reference_image | reference_video | reference_audio",
      "url": "string, non-empty (https URL of the material)",
      "mime_type": "string | null",
      "duration_seconds": "number | null"
    }
  ],
  "generated_videos": [
    {
      "gen_model": "string, non-empty",
      "url": "string, non-empty (https URL of the generated video)",
      "duration_seconds": "number | null",
      "availability": "string",
      "origin": "string"
    }
  ],
  "source": {
    "queue_id": "string | null",
    "task_id": "string | null",
    "tx_id": "string | null"
  }
}
```

Ordering: line order follows the freeze set's `case_ids`; `materials` ascending by `material_index`; `generated_videos` ascending by `(gen_model, url)`. Missing values are always `null` (never `0` or an empty string).

## Counts (consistent with manifest.json)

- Cases (lines in cases.jsonl): 275
- Materials: 896 (5 missing `mime_type`; 209 with `duration_seconds`)
- Generated video units: 1977 (1974 with `duration_seconds`; availability: usable×1977)
- Cases without materials: 4
- `submit_params_json`: 275/275 are non-empty JSON strings
- Question bank: 5 releases, 35 questions, 35 prompt versions

## Known limitations

1. 3 generated video units have no `duration_seconds` (by model: seedance-2.0×3); exported as `null`.
2. 5 materials have no `mime_type`; exported as `null`.
3. 11 cases have a `submit_params_json` that is an `_ark_request`-wrapped JSON string; exported verbatim (not unwrapped).
4. Material and generated video `url`s are external public https URLs (unsigned direct links) and are not mirrored with this dataset; once a link expires the dataset cannot recover it.
5. This export was only written to local disk; `push_to_hub` has not been verified (no upload was performed).

## How to read

```python
from datasets import load_dataset

# main case table (one case per line)
cases = load_dataset("json", data_files="cases.jsonl", split="train")
print(cases[0]["case_id"], len(cases[0]["generated_videos"]))

# reference votes (only when exported with --include-reference-votes)
votes = load_dataset("json", data_files="reference/votes.jsonl", split="train")
```

`question_bank.json` and `manifest.json` are plain JSON documents, read with `json.load`; `reference/*.jsonl` are JSON Lines like `cases.jsonl` and can be read line by line with `load_dataset("json", data_files=...)`.
