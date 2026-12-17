const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('microphone permission, audio to subtitle, stop and switch back', async () => {
  const elements = new Map();
  function el(id) {
    if (!elements.has(id)) elements.set(id, {
      value: id === 'liveSource' ? 'tab' : '', checked: true, handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; },
      append() {}, replaceChildren() {},
    });
    return elements.get(id);
  }
  let micCalls = 0, tabCalls = 0, processor, track, inferCalls = 0;
  let deny = true;
  const received = [];
  function makeStream() {
    track = { readyState: 'live', stop() { this.readyState = 'ended'; },
      addEventListener(_, fn) { this.end = fn; } };
    return {getTracks: () => [track], getAudioTracks: () => [track]};
  }
  const sandbox = {
    document: { getElementById: el, createElement: () => ({ append() {} }) },
    navigator: { mediaDevices: {
      async getUserMedia(spec) {
        micCalls++;
        assert.equal(spec.video, false);
        assert.ok(spec.audio);
        if (deny) throw Object.assign(new Error('no'), {name: 'NotAllowedError'});
        return makeStream();
      },
      async getDisplayMedia() { tabCalls++; return makeStream(); },
    }},
    AudioContext: class {
      sampleRate = 16000;
      makeNode() { return { connect() {}, disconnect() {}, gain: {} }; }
      createMediaStreamSource() { return this.makeNode(); }
      createScriptProcessor() { return (processor = this.makeNode()); }
      createGain() { return this.makeNode(); }
      async close() {}
      async resume() {}
    },
    MediaStream: class {},
    Worker: class {
      postMessage(data) {
        if (data.type === 'init') queueMicrotask(() => this.onmessage({data: {type: 'ready'}}));
        if (data.type === 'infer') {
          inferCalls++;
          const pcm = new Float32Array(data.audioBuffer).slice();
          assert.ok(pcm.some(x => x !== 0));
          received.push({pcm, start: data.start, end: data.end});
          const {session, index, start, end} = data;
          queueMicrotask(() => this.onmessage({data: {type: 'segment', session, index, start, end,
            en: 'Hello', ru: 'Привет'}}));
        }
      }
      terminate() {}
    },
    Float32Array, performance, setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener() {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const file of ['live-translate-core.js','live-translate.js']) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, {filename: file});
  }
  await el('livePrepare').handlers.click();
  const select = el('liveSource');
  assert.equal(select.value,'tab');
  select.value = 'mic';
  select.handlers.change();
  assert.ok(el('livePreview').hidden);
  assert.equal(micCalls,0);
  await el('liveStart').handlers.click();
  assert.match(el('liveError').textContent,/Нет доступа к микрофону/);
  assert.equal(select.disabled,false);
  deny = false;
  await el('liveStart').handlers.click();
  assert.equal(select.disabled,true);
  assert.equal(el('liveVideo').srcObject,null);
  assert.equal(tabCalls,0);
  assert.match(el('liveStatus').textContent,/Микрофон подключён/);
  const input = Float32Array.from({length: 128000}, (_, i) =>
    i >= 83200 && i < 88000 ? 0.001 : 0.12 + (i % 79) * 0.001);
  for (let cursor = 0; cursor < input.length; cursor += 4096) {
    processor.onaudioprocess({inputBuffer: {getChannelData: () => input.slice(cursor, cursor + 4096)}});
  }
  await Promise.resolve();
  assert.equal(inferCalls,1);
  assert.equal(el('liveRu').textContent,'Привет');
  assert.ok(received[0].end > 5.2 && received[0].end < 5.5);
  el('liveStop').handlers.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(track.readyState,'ended');
  assert.equal(select.disabled,false);
  assert.equal(received.length, 2);
  assert.equal(received[1].start, received[0].end);
  assert.equal(received[1].end, 8);
  const restored = new Float32Array(received[0].pcm.length + received[1].pcm.length);
  restored.set(received[0].pcm);
  restored.set(received[1].pcm, received[0].pcm.length);
  assert.deepEqual(restored, input, 'cut and stop keep every audio sample in order');

  await el('liveStart').handlers.click();
  track.end();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(track.readyState,'ended');
  assert.match(el('liveStatus').textContent,/Микрофон отключён/);
  select.value = 'tab';
  select.handlers.change();
  assert.equal(el('livePreview').hidden,false);
  await el('liveStart').handlers.click();
  assert.equal(tabCalls,1);
  assert.equal(micCalls,3);
  assert.ok(el('liveVideo').srcObject);
  el('liveStop').handlers.click();
});
