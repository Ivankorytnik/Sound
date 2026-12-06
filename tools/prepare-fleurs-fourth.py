"""Freeze a FOURTH untouched public FLEURS Russian control partition BEFORE inference.

Same preregistered selection as the third partition; additionally excludes every
third-partition file, reference and audio hash. Registered 06.12.2026 before any
inference on it, after the third partition was observed (SL2-QA-05).

Never publish audio or transcripts. Verify exclusions against numerical evidence
from the actual preceding historical job; do not rerun or resample old partitions.
"""
import collections
import hashlib
import json
from pathlib import Path
import re
import tarfile
import unicodedata
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
DEST = ROOT / "test-results" / "fleurs-ru-expanded"
REVISION = "70bb2e84b976b7e960aa89f1c648e09c59f894dd"
BASE = f"https://huggingface.co/datasets/google/fleurs/resolve/{REVISION}/data/ru_ru"
PER_LABEL = 12

def sha(data):
    return hashlib.sha256(data).hexdigest()

def norm(text):
    return unicodedata.normalize("NFC", text.strip())

def refhash(text):
    return sha(norm(text).encode("utf-8"))

def main():
    DEST.mkdir(parents=True, exist_ok=True)
    exclusions_bytes = (ROOT / "docs/speechlab-third-exclusions.json").read_bytes().replace(bytes([13,10]), bytes([10]))
    exclusions = json.loads(exclusions_bytes)
    if exclusions["revision"] != REVISION or len(exclusions["earlierFour"]) != 4 or any(
        len(exclusions[p]["samples"]) != 24 for p in ("calibration", "holdout")
    ):
        raise ValueError("Invalid frozen exclusions")
    third_bytes = (ROOT / "docs/speechlab-third-manifest-evidence.json").read_bytes().replace(bytes([13,10]), bytes([10]))
    third = json.loads(third_bytes)
    if third["manifestSha256"] != "2d7f68c92b8037cb2927164978a7008b6723e8e358fb180062aef5ad4d3d0e7c" or len(third["samples"]) != 24:
        raise ValueError("Invalid frozen third evidence")
    prior = exclusions["earlierFour"] + exclusions["calibration"]["samples"] + exclusions["holdout"]["samples"] + third["samples"]
    with urllib.request.urlopen(BASE + "/test.tsv", timeout=90) as response:
        metadata = response.read(2_000_001)
    if len(metadata) > 2_000_000:
        raise ValueError("Unexpected metadata size")
    all_rows = {}
    groups = collections.defaultdict(list)
    excluded = collections.Counter()
    for line in metadata.decode("utf-8").splitlines():
        row = line.split("\t")
        if len(row) != 7 or not re.fullmatch(r"[0-9]+\.wav", row[1]):
            excluded["invalid_shape"] += 1
            continue
        if row[1] in all_rows:
            raise ValueError("Ambiguous duplicate metadata filename")
        all_rows[row[1]] = row
        label = row[6].strip().lower()
        if label not in {"female", "male"}:
            excluded["other_label"] += 1
            continue
        reference, graphemes = norm(row[3]), norm(row[4])
        if not reference or re.sub(r"[\s|]", "", graphemes) != re.sub(r"\s", "", reference):
            excluded["reference_graphemes_mismatch"] += 1
            continue
        groups[label].append(row[1])
    prior_files, prior_refs, prior_audio = set(), set(), set()
    for sample in prior:
        name = Path(sample["file"]).name
        if name not in all_rows:
            raise ValueError("Missing excluded file metadata")
        reference = all_rows[name][3]
        if sample["referenceSha256"] not in (sha(reference.encode("utf-8")), sha(reference.strip().encode("utf-8")), refhash(reference)):
            raise ValueError("Frozen excluded reference hash mismatch")
        prior_files.add(name)
        prior_refs.add(refhash(reference))
        prior_audio.add(sample["sha256"])
    if set(groups) != {"female", "male"}:
        raise ValueError("Missing dataset label")
    used_refs = set(prior_refs)
    selected_groups = []
    for label in sorted(groups):
        names = []
        for name in sorted(groups[label]):
            digest = refhash(all_rows[name][3])
            if name in prior_files or digest in used_refs:
                continue
            names.append(name)
            used_refs.add(digest)
            if len(names) == PER_LABEL:
                break
        if len(names) != PER_LABEL:
            raise ValueError("Not enough disjoint transcripts")
        selected_groups.append(names)
    ordered = [name for pair in zip(*selected_groups) for name in pair]
    wanted = set(ordered)
    if len(wanted) != 24 or wanted & prior_files or len(used_refs - prior_refs) != 24:
        raise ValueError("Fourth partition is not disjoint")
    samples, audio_hashes = {}, set()
    with urllib.request.urlopen(BASE + "/audio/test.tar.gz", timeout=90) as response:
        with tarfile.open(fileobj=response, mode="r|gz") as archive:
            for member in archive:
                name = member.name.removeprefix("test/")
                if name not in wanted:
                    continue
                if name in samples or not member.isfile() or not 0 < member.size <= 10_000_000:
                    raise ValueError("Unexpected audio member")
                data = archive.extractfile(member).read()
                digest = sha(data)
                if len(data) != member.size or digest in prior_audio or digest in audio_hashes:
                    raise ValueError("Incomplete or overlapping audio; do not substitute")
                audio_hashes.add(digest)
                (DEST / name).write_bytes(data)
                reference = norm(all_rows[name][3])
                samples[name] = {"file": f"test-results/fleurs-ru-expanded/{name}",
                    "sha256": digest, "reference": reference, "referenceSha256": refhash(reference),
                    "datasetLabel": all_rows[name][6].strip().lower()}
                if set(samples) == wanted:
                    break
    if set(samples) != wanted:
        raise ValueError("Incomplete fourth partition")
    manifest = {"source": "https://huggingface.co/datasets/google/fleurs", "revision": REVISION,
        "license": "CC-BY-4.0", "partition": "fourth",
        "selection": "first 12 unique NFC transcripts per label by filename, alternating labels; exclude frozen earlier 4/calibration/holdout/third by filename and normalized reference; reject audio overlap",
        "metadataSha256": sha(metadata), "exclusionsSha256": sha(exclusions_bytes), "thirdEvidenceSha256": sha(third_bytes),
        "samples": [samples[name] for name in ordered]}
    raw = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
    (DEST / "fourth-manifest.json").write_bytes(raw)
    public = {k: v for k, v in manifest.items() if k != "samples"}
    public.update({"status": "READY_NO_INFERENCE", "manifestSha256": sha(raw), "priorDistinctFiles": len(prior_files),
        "priorDistinctNormalizedReferences": len(prior_refs), "priorDistinctAudioHashes": len(prior_audio),
        "labels": dict(collections.Counter(s["datasetLabel"] for s in samples.values())),
        "samples": [{k: v for k, v in samples[name].items() if k != "reference"} for name in ordered]})
    metrics = ROOT / "test-results" / "metrics"
    metrics.mkdir(parents=True, exist_ok=True)
    (metrics / "fourth-manifest-evidence.json").write_text(json.dumps(public, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(public, indent=2))

if __name__ == "__main__":
    main()
