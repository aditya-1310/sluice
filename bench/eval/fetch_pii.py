"""
Labelled English texts for the personal-data detector evaluation: a fixed random sample of
ai4privacy/pii-masking-200k (english_pii_43k.jsonl), written as one {"text", "entities"} object per line
for src/bin/pii-eval.ts.

    .venv/bin/python bench/eval/fetch_pii.py --samples 5000 --out data/raw/ai4privacy-samples.jsonl

The raw dataset is downloaded to data/raw/ and never committed, in line with its licence. Because the
shuffle uses a fixed seed (1), rerunning this script produces the exact same sample.

Label mapping to sluice's five rule-based detectors (ADR 0007):
  EMAIL            -> email
  PHONENUMBER      -> phone
  CREDITCARDNUMBER -> card
  SSN              -> ssn
  IPV4             -> ip
  IP (without ':') -> ip   (sluice's ip detector is IPv4; IPv6 spans are excluded)
All other classes in the dataset (names, dates, IMEIs, VINs, IBANs, etc.) are left out of `entities`,
so any false trigger on them still counts against precision.
"""

import argparse
import json
import random
import urllib.request
from pathlib import Path

URL = "https://huggingface.co/datasets/ai4privacy/pii-masking-200k/resolve/main/english_pii_43k.jsonl"

DIRECT_MAP = {
    "EMAIL": "email",
    "PHONENUMBER": "phone",
    "CREDITCARDNUMBER": "card",
    "SSN": "ssn",
    "IPV4": "ip",
}

parser = argparse.ArgumentParser()
parser.add_argument("--samples", type=int, default=5000)
parser.add_argument("--out", default="data/raw/ai4privacy-samples.jsonl")
args = parser.parse_args()

out = Path(args.out)
out.parent.mkdir(parents=True, exist_ok=True)
source = out.parent / "english_pii_43k.jsonl"
if not source.exists():
    urllib.request.urlretrieve(URL, source)

rows = []
with source.open("r", encoding="utf-8") as f:
    for line in f:
        if line.strip():
            rows.append(json.loads(line))

random.Random(1).shuffle(rows)
picked = rows[: args.samples]

counts = {k: 0 for k in ("email", "phone", "card", "ssn", "ip")}
with out.open("w", encoding="utf-8") as f:
    for row in picked:
        text = row["source_text"]
        entities = []
        for item in row.get("privacy_mask") or []:
            label = item.get("label", "")
            value = str(item.get("value", "")).strip()
            if not value:
                continue
            kind = DIRECT_MAP.get(label)
            if kind is None and label == "IP" and ":" not in value:
                kind = "ip"
            if kind is not None:
                entities.append({"kind": kind, "value": value})
                counts[kind] += 1
        f.write(json.dumps({"text": text, "entities": entities}) + "\n")

print(f"{len(picked)} samples of {len(rows)} written to {out}: {counts}")
