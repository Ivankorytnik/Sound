"""Generate frozen synthetic business audio with FFmpeg's bundled flite voices."""
import hashlib
import json
import subprocess
import sys
import tempfile
import wave
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
OUT = Path(sys.argv[1]).resolve()
OUT.mkdir(parents=True, exist_ok=True)
RATE = 16000
cases = json.loads((ROOT / "fixtures/live-translation-ab/cases.json").read_text(encoding="utf-8"))
manifest = []
full = bytearray(bytes(RATE // 2 * 2))
for identifier, en, ru, voice, pause_ms in cases:
    with tempfile.TemporaryDirectory() as work:
        Path(work, "line.txt").write_text(en, encoding="utf-8")
        command = ["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                   f"flite=textfile=line.txt:voice={voice}", "-af",
                   "silenceremove=start_periods=1:start_duration=0.01:start_threshold=-48dB,areverse,"
                   "silenceremove=start_periods=1:start_duration=0.01:start_threshold=-48dB,areverse",
                   "-ar", str(RATE), "-ac", "1", "-f", "s16le", "-"]
        pcm = subprocess.check_output(command, cwd=work)
    if not pcm or len(pcm) % 2:
        raise RuntimeError(f"No valid PCM for {identifier}")
    start = len(full) // 2
    full.extend(pcm)
    manifest.append({"id": identifier, "start_sample": start, "end_sample": len(full) // 2,
                     "speaker": voice, "en": en, "ru": ru})
    full.extend(bytes(RATE * pause_ms // 1000 * 2))
with wave.open(str(OUT / "business-en.wav"), "wb") as w:
    w.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
    w.writeframes(full)
(OUT / "business-en.pcm").write_bytes(full)
(OUT / "manifest.json").write_text(json.dumps({
    "sample_rate": RATE, "pcm_sha256": hashlib.sha256(full).hexdigest(),
    "ffmpeg": subprocess.check_output(["ffmpeg","-version"], text=True).splitlines()[0],
    "samples": len(full)//2, "cases": manifest,
}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(f"{len(manifest)} utterances, {len(full) / RATE / 2:.2f} s")
