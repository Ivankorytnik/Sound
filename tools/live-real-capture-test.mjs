// Actual AudioWorklet -> IndexedDB -> Whisper -> UI. Local synthetic English only.
import {chromium} from 'playwright';
import {serve,root} from './test-server.mjs';
import {mkdir,writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const {server,url}=await serve({port:8773});let browser;
try{
  browser=await chromium.launch({channel:process.env.CI?undefined:'chrome',headless:true,args:['--autoplay-policy=no-user-gesture-required']});
  const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(String(e)));
  await page.goto(url);await page.waitForSelector('#liveProcessingMode');
  const duration=await page.evaluate(async()=>{
    Object.defineProperty(navigator,'gpu',{value:undefined});
    const ctx=new AudioContext(),audio=await ctx.decodeAudioData(await (await fetch('./fixtures/speech-only/speech-normal.ogg')).arrayBuffer());
    const all=ctx.createBuffer(1,audio.length*5,audio.sampleRate);for(let n=0;n<5;n++)all.getChannelData(0).set(audio.getChannelData(0),n*audio.length);
    const source=ctx.createBufferSource(),dest=ctx.createMediaStreamDestination();source.buffer=all;source.connect(dest);
    await ctx.resume();window.realSource=source;window.realContext=ctx;window.audioEnded=false;source.onended=()=>{window.audioEnded=true;};
    navigator.mediaDevices.getUserMedia=async()=>dest.stream;return all.duration;
  });
  await page.locator('#advancedSettings').evaluate(e=>e.open=true);
  await page.selectOption('#modelSelect','onnx-community/whisper-tiny');await page.selectOption('#qualitySelect','accurate');
  await page.selectOption('#languageSelect','english');await page.selectOption('#cleanupSelect','standard');
  const begin=Date.now();await page.click('#startDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ИДЁТ ЗАПИСЬ');
  await page.evaluate(()=>realSource.start());
  await page.waitForFunction(()=>document.querySelector('#transcript').value.trim().length>0,null,{timeout:120000});
  const firstTextSeconds=(Date.now()-begin)/1000;
  assert.equal(await page.locator('#stopDictaphoneBtn').isVisible(),true);
  console.log('REAL first text while recording, seconds:',firstTextSeconds);
  await page.waitForFunction(()=>audioEnded,null,{timeout:90000});await page.waitForTimeout(500);
  await page.click('#stopDictaphoneBtn');const stoppedSeconds=(Date.now()-begin)/1000;
  await page.waitForFunction(()=>document.body.dataset.liveIncomplete==='false'&&document.querySelector('#dictaphoneStatusText').textContent==='ЗАПИСЬ ГОТОВА',null,{timeout:180000});
  const measured=await page.evaluate(()=>{
    const ref=Array(5).fill('Good morning everyone. We need to discuss the delivery schedule for next week. The new office will open in March.').join(' ');
    const words=t=>t.toLowerCase().replace(/[^a-z0-9 ]/g,'').split(/\s+/).filter(Boolean),a=words(ref),b=words(document.querySelector('#transcript').value);
    let row=Array.from({length:b.length+1},(_,i)=>i);for(let i=1;i<=a.length;i++){const next=[i];for(let j=1;j<=b.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+(a[i-1]===b[j-1]?0:1));row=next;}
    return {wer:row[b.length]/a.length,referenceWords:a.length,recognizedWords:b.length};
  });
  const result={duration,firstTextSeconds,stoppedSeconds,completedSeconds:(Date.now()-begin)/1000,...measured,errors,model:'whisper-tiny',backend:'wasm',profile:'accurate',limitations:'One synthetic English speaker; real audio capture path and real Whisper; not an actual conference.'};
  assert.deepEqual(errors,[]);await mkdir(`${root}/test-results`,{recursive:true});await writeFile(`${root}/test-results/real-capture.json`,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
}finally{await browser?.close();server.close();}
