"""Independent Vosk probe. Public frozen FLEURS only; numerical evidence only.
No product code, no grammar bias, no raw text/audio artifact, no quality gate.
"""
import array
import base64
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import unicodedata
import urllib.request
import zipfile

RATE = 16000
MODEL = "vosk-model-small-ru-0.22"
PCM = "4210299df8db9e927107581554716e5250cec8fa5737c4b34a2dbd43f7948f84"
RANGES = [(18, 50), (61.49, 78)]

def sha(data):
    return hashlib.sha256(data).hexdigest()

def tokens(text):
    # Diagnostic normalization only: preserve digits and yo/e distinction.
    return re.findall(r"[^\W_]+", unicodedata.normalize("NFC", text).casefold())

def distance(a, b):
    row = list(range(len(b)+1))
    for i, x in enumerate(a, 1):
        next_row = [i]
        for j, y in enumerate(b, 1):
            next_row.append(min(row[j]+1, next_row[-1]+1, row[j-1]+(x != y)))
        row = next_row
    return row[-1]

def region(start, end, a, b):
    if end <= a:
        return "before"
    if start >= b:
        return "after"
    if start >= a and end <= b:
        return "inside"
    return "crossing"

def phrase_evidence(words, phrase, a, b):
    # Compare windows of len(phrase) +/- 2 words; report all regions,
    # including empty ones, not only favorable matches.
    if not phrase:
        raise ValueError("Empty comparison phrase")
    result = {k: {"minEdits": None, "ties": 0, "exact": 0, "examples": []}
              for k in ("before", "inside", "crossing", "after")}
    for i in range(len(words)):
        for length in range(max(1, len(phrase)-2), len(phrase)+3):
            part = words[i:i+length]
            if len(part) != length:
                continue
            start, end = part[0]["start"], part[-1]["end"]
            d = distance([p["token"] for p in part], phrase)
            r = result[region(start,end,a,b)]
            if d == 0:
                r["exact"] += 1
            if r["minEdits"] is None or d < r["minEdits"]:
                r.update(minEdits=d, ties=0, examples=[])
            if d == r["minEdits"]:
                r["ties"] += 1
                if len(r["examples"]) < 4:
                    r["examples"].append({"start": start, "end": end, "words": length,
                        "minConfidence": min(p["confidence"] for p in part)})
    return result

def pcm16(raw, gain):
    samples = array.array("f")
    samples.frombytes(raw)
    if sys.byteorder != "little":
        samples.byteswap()
    if not samples or not all(math.isfinite(x) and abs(x) <= 1.01 for x in samples):
        raise ValueError("Invalid source PCM")
    rms = math.sqrt(sum(x*x for x in samples)/len(samples))
    scale = min(4.0, max(1.0, 0.03/max(rms,1e-12))) if gain else 1.0
    out = array.array("h", (max(-32768,min(32767,round(x*scale*32768))) for x in samples))
    if sys.byteorder != "little":
        out.byteswap()
    return out.tobytes(), rms, scale

def decode(model, data, offset):
    from vosk import KaldiRecognizer
    rec = KaldiRecognizer(model, RATE)
    rec.SetWords(True)
    rows = []
    def add(payload):
        parsed = json.loads(payload)
        for word in parsed.get("result", []):
            norm = tokens(word["word"])
            start = float(word["start"]) + offset
            end = float(word["end"]) + offset
            conf = float(word["conf"])
            if len(norm) != 1 or not all(math.isfinite(v) for v in (start,end,conf)):
                raise ValueError("Unsupported decoded word shape")
            if start < offset-0.05 or end < start or end > offset+len(data)/(2*RATE)+0.1 or not 0 <= conf <= 1:
                raise ValueError("Invalid decoded interval")
            if rows and start < rows[-1]["end"]-0.05:
                raise ValueError("Nonmonotonic decoded intervals")
            rows.append({"token": norm[0], "start": round(start,4),
                         "end": round(end,4), "confidence": round(conf,4)})
    for i in range(0,len(data),8000):
        if rec.AcceptWaveform(data[i:i+8000]):
            add(rec.Result())
    add(rec.FinalResult())
    return rows

def compare(words, reference, conflict):
    a,b = conflict["from"], conflict["to"]
    left,right = tokens(conflict["left"]),tokens(conflict["right"])
    if len(left)!=conflict["n"] or len(right)!=conflict["n"]:
        raise ValueError("Unexpected normalized phrase length")
    result = {"seam": a, "sharedEnd": b,
              "left": phrase_evidence(words,left,a,b),
              "right": phrase_evidence(words,right,a,b),
              "differences": []}
    for i,(l,r) in enumerate(zip(left,right)):
        if l == r:
            continue
        def occurrences(t):
            return [{"start":w["start"],"end":w["end"],"confidence":w["confidence"],
                     "region":region(w["start"],w["end"],a,b)} for w in words if w["token"] == t]
        result["differences"].append({"index":i,"leftReferenceCount":reference.count(l),
            "rightReferenceCount":reference.count(r),"leftOccurrences":occurrences(l),"rightOccurrences":occurrences(r)})
    return result

def obtain_model(temp):
    # Official versioned model; first observed SHA recorded, not claimed
    # to be a pre-existing checksum from upstream.
    url = "https://alphacephei.com/vosk/models/"+MODEL+".zip"
    archive = temp/(MODEL+".zip")
    with urllib.request.urlopen(url,timeout=120) as response:
        if not response.geturl().startswith("https://"):
            raise ValueError("Unexpected model redirect")
        raw = response.read(100_000_001)
    if not 0 < len(raw) <= 100_000_000:
        raise ValueError("Unexpected model archive size")
    archive.write_bytes(raw)
    digest = sha(raw)
    with zipfile.ZipFile(archive) as z:
        members = z.infolist()
        if len(members)>500 or sum(m.file_size for m in members)>300_000_000:
            raise ValueError("Unexpected expanded model size")
        for m in members:
            p = PurePosixPath(m.filename)
            if p.is_absolute() or ".." in p.parts or not p.parts or p.parts[0]!=MODEL or "\\" in m.filename or stat.S_ISLNK(m.external_attr>>16):
                raise ValueError("Unsafe model archive member")
        z.extractall(temp)
    return temp/MODEL, digest, len(raw)

def main():
    from vosk import Model, SetLogLevel
    SetLogLevel(-1)
    temp = Path(os.environ["RUNNER_TEMP"])
    source = temp/"sl2-acoustic-input.json"
    if source.stat().st_size>30_000_000:
        raise ValueError("Unexpected input size")
    inp = json.loads(source.read_text())
    if inp["pcmSha256"]!=PCM or inp["externalNetwork"]["uploads"]!=0 or inp["candidate"]!=os.environ["GITHUB_SHA"]:
        raise ValueError("Input provenance mismatch")
    if [(c["from"],c["to"],c["n"],c["reason"]) for c in inp["conflicts"]]!=[(23,27,7,"whole-utterance"),(69,73,10,"protected-disagreement")]:
        raise ValueError("Seams did not reproduce")
    if len(inp["clips"])<4 or len(inp["clips"])>8:
        raise ValueError("Unexpected targeted clip count")
    path, digest, size = obtain_model(temp)
    model = Model(str(path))
    reports = []
    previous_end = -1
    for clip in inp["clips"]:
        start,end = clip["startSample"],clip["endSample"]
        if not (isinstance(start,int) and isinstance(end,int) and previous_end<=start<end<=16000*257 and
                any(end/RATE>a and start/RATE<b for a,b in RANGES)):
            raise ValueError("Unexpected clip bounds")
        previous_end = end
        raw = base64.b64decode(clip["pcmBase64"],validate=True)
        if len(raw)!=(end-start)*4 or sha(raw)!=clip["sha256"]:
            raise ValueError("Clip integrity mismatch")
        reference = tokens(clip["reference"])
        if not reference:
            raise ValueError("Missing clip reference")
        row = {"start":start/RATE,"end":end/RATE,"pcmSha256":clip["sha256"],
               "referenceWords":len(reference),"modes":[]}
        for gain in (False,True):
            data,rms,scale = pcm16(raw,gain)
            words = decode(model,data,start/RATE)
            hypothesis = [w["token"] for w in words]
            edits = distance(reference,hypothesis)
            related = [c for c,(a,b) in zip(inp["conflicts"],RANGES) if end/RATE>a and start/RATE<b]
            row["modes"].append({"mode":"gain" if gain else "raw","gain":scale,"rms":rms,
                "pcm16Sha256":sha(data),"decodedWords":len(words),"referenceEdits":edits,
                "referenceWER":edits/len(reference),
                "wordIntervals":[{k:w[k] for k in ("start","end","confidence")} for w in words],
                "comparisons":[compare(words,reference,c) for c in related]})
        reports.append(row)
    result = {"candidate":inp["candidate"],"pcmSha256":PCM,"browserUploads":0,
        "voskVersion":importlib.metadata.version("vosk"),"model":MODEL,
        "modelArchiveSha256":digest,"modelArchiveBytes":size,
        "scope":"Diagnostic only. Unconstrained independent ASR, not forced alignment or human ground truth. Raw and fixed gain are two modes of the same model. Missing matches do not establish absence of speech. No product gate or fourth inference.",
        "clips":reports}
    out = Path("test-results/metrics/sl2-vosk-evidence.json")
    out.parent.mkdir(parents=True,exist_ok=True)
    out.write_text(json.dumps(result,indent=2)+"\n")
    print(json.dumps(result))

if __name__ == "__main__":
    main()
