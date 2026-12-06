import {chromium} from 'playwright';
import {serve,root} from './test-server.mjs';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const {server,url}=await serve({mock:true,port:8774});let browser;
try{
  browser=await chromium.launch({channel:process.env.CI?undefined:'chrome',headless:true});const page=await browser.newPage({acceptDownloads:true});
  page.on('requestfailed',r=>console.log('EXPORT resource failure',r.url(),r.failure()?.errorText));
  await page.goto(url);await page.waitForSelector('#liveProcessingMode');await page.click('#fileModeBtn');
  await page.locator('#fileInput').setInputFiles(`${root}/fixtures/live-en-sample.wav`);
  await page.click('#transcribeBtn');await page.waitForFunction(()=>document.querySelector('#statusText').textContent==='ГОТОВО');
  await page.click('#segmentsViewBtn');
  await page.locator('.segment-speaker').first().selectOption('Мария');
  await page.click('#textViewBtn');
  const expected=await page.locator('#transcript').inputValue();assert.ok(expected.length>20);
  const event=page.waitForEvent('download',{timeout:60000});await page.click('#downloadExcelBtn');
  let download;try{download=await event;}catch(e){console.log('EXPORT status',await page.locator('#toast').textContent());throw e;}
  const bytes=await readFile(await download.path());assert.equal(bytes.subarray(0,2).toString(),'PK');
  const parsed=await page.evaluate(array=>{
    const wb=XLSX.read(new Uint8Array(array),{type:'array'});
    return {sheets:wb.SheetNames,text:XLSX.utils.sheet_to_json(wb.Sheets['Текст'],{header:1}),segments:XLSX.utils.sheet_to_json(wb.Sheets['Сегменты'],{header:1})};
  },Array.from(bytes));
  assert.deepEqual(parsed.sheets,['Текст','Сегменты']);assert.ok(parsed.text.some(row=>row[0]===expected));assert.equal(parsed.segments[1][3],'Мария');
  const result={format:'XLSX real SheetJS ZIP roundtrip',sheets:parsed.sheets,segmentRows:parsed.segments.length-1,speakerLabelPreserved:true,bytes:bytes.length,status:'PASS',asr:'mocked'};
  await mkdir(`${root}/test-results`,{recursive:true});await writeFile(`${root}/test-results/export.json`,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
}finally{await browser?.close();server.close();}
