import test from "node:test";
import assert from "node:assert/strict";
import {nextWindow,mergeWindow,wavHeader,pcm16} from "./live-transcription-core.mjs";
const p={chunk:28,overlap:3};
const s={profile:p,nextStart:0,coveredEnd:0,capturedSamples:447999,captureEnded:false};
test("Full window, exact step and final partial without redundant overlap",()=>{
  assert.equal(nextWindow(s),null);
  assert.deepEqual(nextWindow({...s,capturedSamples:448000}),{start:0,end:448000,nextStart:400000});
  assert.equal(nextWindow({...s,nextStart:400000,coveredEnd:448000,capturedSamples:448000,captureEnded:true}),null);
  assert.deepEqual(nextWindow({...s,nextStart:400000,coveredEnd:448000,capturedSamples:450000,captureEnded:true}),{start:400000,end:450000,nextStart:800000});
});
test("Trim only adjacent temporal overlap; preserve non-overlap repetition",()=>{
  const a={start:0,end:448000,text:"мы обсудили новые условия договора",precision:"window",chunks:[{text:"мы обсудили новые условия договора",timestamp:[0,28]}]};
  const b={start:400000,end:848000,text:"новые условия договора согласованы",precision:"window",chunks:[{text:"новые условия договора согласованы",timestamp:[25,53]}]};
  const x=mergeWindow(a,b);
  assert.equal(x.text,"согласованы");
  assert.equal(x.chunks[0].text,"согласованы");
  assert.equal(mergeWindow(a,{...b,start:448000,end:896000}).text,b.text);
});
test("WAV PCM header and saturation",()=>{
  assert.equal(new DataView(wavHeader(16000)).getUint32(40,true),32000);
  assert.equal(new DataView(pcm16(new Float32Array([-1,1]))).getInt16(0,true),-32768);
});
