"""
Labelled question pairs for the semantic-cache evaluation: a fixed random sample of the Quora Question Pairs
validation split (GLUE), written as one {"a", "b", "duplicate"} object per line.

    .venv/bin/pip install pyarrow==26.0.1
    .venv/bin/python bench/eval/fetch_qqp.py --pairs 5000 --out data/raw/qqp-pairs.jsonl

The data is downloaded, not committed: Quora's terms do not allow redistribution. The source file is verified
by SHA-256 and sampled with a fixed seed (1), so anyone can rebuild the exact pairs that were measured.
"""

import argparse
import hashlib
import json
import random
import urllib.request
from pathlib import Path

import pyarrow.parquet as pq

URL = "https://huggingface.co/datasets/nyu-mll/glue/resolve/main/qqp/validation-00000-of-00001.parquet"
EXPECTED_SHA256 = "efd86a539c412d74874ee451573d7bd142f56c47fe36de033b9f367d8bb0fa71"


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


parser = argparse.ArgumentParser()
parser.add_argument("--pairs", type=int, default=5000)
parser.add_argument("--out", default="data/raw/qqp-pairs.jsonl")
args = parser.parse_args()

out = Path(args.out)
out.parent.mkdir(parents=True, exist_ok=True)
source = out.parent / "qqp-validation.parquet"
if not source.exists():
    tmp = source.with_suffix(".parquet.part")
    urllib.request.urlretrieve(URL, tmp)
    tmp.replace(source)
digest = sha256_of(source)
if digest != EXPECTED_SHA256:
    raise RuntimeError(f"SHA-256 mismatch for {source}: got {digest}, expected {EXPECTED_SHA256}")

rows = pq.read_table(source).to_pylist()
random.Random(1).shuffle(rows)
with out.open("w", encoding="utf-8") as f:
    for row in rows[: args.pairs]:
        f.write(json.dumps({"a": row["question1"], "b": row["question2"], "duplicate": row["label"] == 1}) + "\n")
duplicates = sum(1 for row in rows[: args.pairs] if row["label"] == 1)
print(f"{min(args.pairs, len(rows))} pairs ({duplicates} duplicates) of {len(rows)} written to {out}")
