# SL2-QA-05 — preregistration 06.12.2026

Frozen candidate 3a555898a1789549753112b407c8c4114f560de7; diagnostic branch based on e624374f33734008f9c40a02a2067d75da23d16e. Product code and all existing quality gates unchanged.

## Two targeted seams
Third PCM SHA-256 4210299df8db9e927107581554716e5250cec8fa5737c4b34a2dbd43f7948f84; manifest SHA-256 2d7f68c92b8037cb2927164978a7008b6723e8e358fb180062aef5ad4d3d0e7c. Recreate exact first four live windows at 0/23/46/69 s, not the historical full benchmark. Require actual reasons whole-utterance/7 and protected-disagreement/10 at 23 and 69 s. Abort on mismatch. Use identical Base/WASM configuration. Separate crop worker examines before/shared/after, +/-3 and +/-5 s; report exact segment timing, Unicode marks/critical categories, clip-level reference occurrences/edit distances, energy only. No raw text, audio or ASR variants in published outputs. Crop ASR, acoustic energy and full clip references cannot prove word-level truth. No automatic decision to trim a whole utterance or override critical protection.

## Fourth control — before any inference
Use same fixed public FLEURS revision and Russian test partition, first 12 eligible unique NFC reference texts for each source label by lexicographic filename, alternating labels. Exclude all earlier four/calibration/holdout/third records by filenames and NFC reference hash, reject any collision with prior or selected audio hashes; no substitutes after collision. Frozen metadata must equal third metadata SHA. Save manifest digest and 24 ordered source/reference hashes. No inference in freeze job. This is disjoint same-domain read speech, not a natural business meeting corpus. Freeze result must be verified and committed before a candidate is evaluated. If any selection/hash/integrity condition fails, stop; no alternative dataset chosen ad hoc.

## Acceptance remains unchanged
Original three gates WER and CER no worse than historical separately. Fourth same rule, no tuning after disclosure; additional untouched validation if tuned on it. Critical tokens and true repeats remain protected; no field admission until mandatory gates pass. Existing product and platform tests not rerun in this diagnostics-only branch. Public standard runners only, no paid services/deploy.
