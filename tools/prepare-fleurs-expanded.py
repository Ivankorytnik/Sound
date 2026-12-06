"""Prepare a deterministic expanded public FLEURS Russian benchmark.

No user recordings. The revision is pinned; audio and references stay under
test-results. The gender labels are dataset metadata, not speaker identities.
"""
import collections
import hashlib
import json
from pathlib import Path
import re
import tarfile
import urllib.request

REVISION = "70bb2e84b976b7e960aa89f1c648e09c59f894dd"
ROOT = Path(__file__).resolve().parent.parent
DEST = ROOT / "test-results" / "fleurs-ru-expanded"
BASE = f"https://huggingface.co/datasets/google/fleurs/resolve/{REVISION}/data/ru_ru"
PER_LABEL = 12


def sha(data):
    return hashlib.sha256(data).hexdigest()


def main():
    DEST.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(BASE + "/test.tsv", timeout=90) as response:
        metadata = response.read(2_000_001)
    if len(metadata) > 2_000_000:
        raise ValueError("Unexpected metadata size")
    rows = {}
    groups = collections.defaultdict(list)
    for line in metadata.decode("utf-8").splitlines():
        row = line.split("\t")
        if len(row) != 7 or not re.fullmatch(r"[0-9]+\.wav", row[1]):
            continue
        if not row[3].strip() or re.sub(r"[ |]", "", row[4]) != row[3].replace(" ", ""):
            raise ValueError("Unexpected FLEURS transcription columns")
        if row[1] in rows:
            raise ValueError("Duplicate audio filename")
        rows[row[1]] = row
        groups[row[6].strip()].append(row[1])
    if len(groups) != 2 or not all(groups) or any(len(v) < PER_LABEL for v in groups.values()):
        raise ValueError("Cannot establish two balanced dataset label groups")
    names = []
    used_texts = set()
    for label, group in sorted(groups.items()):
        selected = []
        for name in sorted(group):
            row = rows[name]
            text = row[3].strip()
            if text in used_texts:
                continue
            used_texts.add(text)
            selected.append(name)
            if len(selected) == PER_LABEL:
                break
        if len(selected) != PER_LABEL:
            raise ValueError("Not enough unique transcripts")
        names.extend(selected)
    # Alternate dataset labels without claiming distinct speaker identities.
    names = [name for pair in zip(names[:PER_LABEL], names[PER_LABEL:]) for name in pair]
    wanted = set(names)
    samples = {}
    with urllib.request.urlopen(BASE + "/audio/test.tar.gz", timeout=90) as response:
        with tarfile.open(fileobj=response, mode="r|gz") as archive:
            for member in archive:
                name = member.name.removeprefix("test/")
                if name not in wanted:
                    continue
                if name in samples or not member.isfile() or not 0 < member.size <= 10_000_000:
                    raise ValueError("Unexpected audio member")
                data = archive.extractfile(member).read()
                if len(data) != member.size:
                    raise ValueError("Incomplete audio member")
                (DEST / name).write_bytes(data)
                reference = rows[name][3].strip()
                samples[name] = {
                    "file": f"test-results/fleurs-ru-expanded/{name}",
                    "sha256": sha(data),
                    "reference": reference,
                    "referenceSha256": sha(reference.encode("utf-8")),
                    "datasetLabel": rows[name][6].strip(),
                }
                if set(samples) == wanted:
                    break
    if set(samples) != wanted:
        raise ValueError("Incomplete expanded corpus")
    manifest = {
        "source": "https://huggingface.co/datasets/google/fleurs",
        "revision": REVISION,
        "license": "CC-BY-4.0",
        "selection": "24 unique transcripts, 12 per dataset label, sorted filename within each label, alternating labels",
        "metadataSha256": sha(metadata),
        "samples": [samples[name] for name in names],
    }
    (DEST / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"status": "READY", "count": len(samples), "revision": REVISION,
                      "labels": dict(collections.Counter(s["datasetLabel"] for s in samples.values()))}))


if __name__ == "__main__":
    main()
