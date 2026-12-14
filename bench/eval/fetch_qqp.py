"""
Labelled question pairs for the semantic-cache evaluation: a fixed random sample of the Quora Question Pairs
validation split (GLUE), written as one {"a", "b", "duplicate"} object per line.

    .venv/bin/pip install pyarrow==21.0.0
    .venv/bin/python bench/eval/fetch_qqp.py --pairs 5000 --out data/raw/qqp-pairs.jsonl

The data is downloaded, not committed: Quora's terms do not allow redistribution. The sample is the same on
every run (seed 1), so anyone can rebuild exactly the pairs that were measured.
"""

import argparse
import json
import random
import urllib.request
from pathlib import Path

import pyarrow.parquet as pq

URL = "https://huggingface.co/datasets/nyu-mll/glue/resolve/main/qqp/validation-00000-of-00001.parquet"

parser = argparse.ArgumentParser()
parser.add_argument("--pairs", type=int, default=5000)
parser.add_argument("--out", default="data/raw/qqp-pairs.jsonl")
args = parser.parse_args()

out = Path(args.out)
out.parent.mkdir(parents=True, exist_ok=True)
source = out.parent / "qqp-validation.parquet"
if not source.exists():
    urllib.request.urlretrieve(URL, source)

rows = pq.read_table(source).to_pylist()
random.Random(1).shuffle(rows)
with out.open("w", encoding="utf-8") as f:
    for row in rows[: args.pairs]:
        f.write(json.dumps({"a": row["question1"], "b": row["question2"], "duplicate": row["label"] == 1}) + "\n")
duplicates = sum(1 for row in rows[: args.pairs] if row["label"] == 1)
print(f"{min(args.pairs, len(rows))} pairs ({duplicates} duplicates) of {len(rows)} written to {out}")
