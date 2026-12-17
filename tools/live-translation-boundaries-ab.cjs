'use strict';
// Compares segmentation only. No ASR, translation, model downloads, or invented scores.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {findSpeechCut} = require('../live-translate-core.js');
const dir = process.argv[2];
const spec = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const bytes = fs.readFileSync(path.join(dir, 'business-en.pcm'));
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
assert.equal(sha(bytes), spec.pcm_sha256);
assert.equal(bytes.length, spec.samples * 2);
const rate = spec.sample_rate;
const max = rate * 6;
const guard = Math.round(rate * .08);
const pcm = Float32Array.from({length: spec.samples}, (_, i) => bytes.readInt16LE(i * 2) / 32768);
function rms(start, end) {
  let sum = 0;
  for (let i = start; i < end; i++) sum += pcm[i] ** 2;
  return Math.sqrt(sum / (end - start));
}
function compare(adaptive) {
  const edges = [], pieces = [];
  let start = 0;
  while (start < pcm.length) {
    const end = Math.min(start + max, pcm.length);
    const size = adaptive && end - start === max ? findSpeechCut(pcm.subarray(start, end), rate) : end - start;
    assert.ok(size > 0 && size <= max);
    start += size;
    pieces.push(bytes.subarray((start - size) * 2, start * 2));
    if (start < pcm.length) edges.push(start);
  }
  assert.equal(sha(Buffer.concat(pieces)), spec.pcm_sha256, 'PCM must be bit-identical');
  const inPhrase = edges.filter(e => spec.cases.some(x =>
    e > x.start_sample + guard && e < x.end_sample - guard));
  const acrossAudio = inPhrase.filter(e => rms(e - guard, e) >= .008 && rms(e, e + guard) >= .008);
  return {chunks: pieces.length, boundaries: edges.length, within_utterance: inPhrase.length,
    within_utterance_audible_both_sides: acrossAudio.length, sample_loss: 0,
    max_chunk_s: Math.max(...pieces.map(p => p.length)) / 2 / rate,
    active_cut_seconds: acrossAudio.map(x => Number((x/rate).toFixed(3)))};
}
console.log(JSON.stringify({cases: spec.cases.length, seconds: spec.samples/rate,
  pcm_sha256: spec.pcm_sha256, fixed: compare(false), pause: compare(true)}, null, 2));
