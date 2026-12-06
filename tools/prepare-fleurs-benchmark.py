"""Download four fixed public CC-BY-4.0 clips locally; never upload audio/text.

Source: https://huggingface.co/datasets/google/fleurs
Requires Python 3; no third-party packages. Stream stops after four selected files.
"""
import hashlib
import json
from pathlib import Path
import re
import tarfile
import urllib.request

REVISION = "70bb2e84b976b7e960aa89f1c648e09c59f894dd"
FILES = ["10000611681338527501.wav", "10002861505982796062.wav",
         "10008070632189747443.wav", "10011799110630615565.wav"]
ROOT = Path(__file__).resolve().parent.parent
DEST = ROOT / "test-results" / "fleurs-ru"
BASE = f"https://huggingface.co/datasets/google/fleurs/resolve/{REVISION}/data/ru_ru"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def main():
    DEST.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(BASE + "/test.tsv", timeout=60) as response:
        raw = response.read(2_000_001)
    if len(raw) > 2_000_000:
        raise ValueError("Unexpected metadata size")
    rows = {r[1]: r for line in raw.decode("utf-8").splitlines()
            if len(r := line.split("\t")) == 7}
    selected = {}
    with urllib.request.urlopen(BASE + "/audio/test.tar.gz", timeout=60) as response:
        with tarfile.open(fileobj=response, mode="r|gz") as archive:
            for member in archive:
                name = member.name.removeprefix("test/")
                if name not in FILES:
                    continue
                if not member.isfile() or not 0 < member.size <= 10_000_000:
                    raise ValueError("Unexpected audio member")
                row = rows[name]
                reference = row[3]  # normalized transcription; col 4 is character form
                if re.sub(r"[ |]", "", row[4]) != reference.replace(" ", ""):
                    raise ValueError("Unexpected reference column layout")
                data = archive.extractfile(member).read()
                (DEST / name).write_bytes(data)  # fixed allowlisted filename; no extractall
                selected[name] = {"file": f"test-results/fleurs-ru/{name}",
                                  "sha256": sha(data), "reference": reference,
                                  "referenceSha256": sha(reference.encode("utf-8"))}
                if len(selected) == len(FILES):
                    break
    if set(selected) != set(FILES):
        raise ValueError("Incomplete corpus; benchmark manifest not written")
    manifest = {"revision": REVISION, "license": "CC-BY-4.0",
                "samples": [selected[name] for name in FILES]}
    (DEST / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"status": "READY", "count": len(FILES), "revision": REVISION}))


if __name__ == "__main__":
    main()
