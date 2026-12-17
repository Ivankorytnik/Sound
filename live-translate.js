(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const core = window.SpeechLiveCore;
  const ui = {
    input: $('liveSource'), inputHint: $('liveSourceHint'), preview: $('livePreview'),
    prepare: $('livePrepare'), start: $('liveStart'), stop: $('liveStop'),
    status: $('liveStatus'), error: $('liveError'), state: $('liveState'),
    duration: $('liveDuration'), dropped: $('liveDropped'), video: $('liveVideo'),
    filtered: $('liveFiltered'), speechOnly: $('liveSpeechOnly'),
    ru: $('liveRu'), en: $('liveEn'), log: $('liveLog'), diagnostic: $('liveDiagnostic'), copy: $('liveCopy'),
    txt: $('liveTxt'), srt: $('liveSrt'), clear: $('liveClear'), popout: $('livePopout'),
  };
  const FRAME_SECONDS = 6;
  const SAMPLE_RATE = 16000;
  // A final fragment shorter than this is mostly a cut-off syllable; Whisper hallucinates on it.
  const MIN_TAIL_SAMPLES = Math.round(0.25 * SAMPLE_RATE);
  // Maximum silence from the AI Worker while a fragment is in flight. Any worker message
  // (model progress, backend fallback) proves liveness and re-arms the timer.
  const WATCHDOG_MS = Number(window.SPEECHLAB_LIVE_WATCHDOG_MS) || 90 * 1000;
  const state = {
    ready: false, loading: false, active: false, starting: false, stopping: false, draining: false,
    stopPromise: null, drainResolve: null, resampler: null, worker: null,
    prepareTimer: null, watchdog: null,
    stream: null, context: null, source: null, processor: null, sink: null,
    samples: [], length: 0, session: 0, index: 0, inFlight: false,
    queue: null, dropped: 0, filtered: 0, started: 0, elapsed: 0, timer: null,
    segments: [], channel: null,
  };

  window.SpeechLabUiSnapshot = () => {
    const active = state.active, stopping = state.stopping, starting = state.starting;
    const audio = state.stream?.getAudioTracks().some(t=>t.readyState==='live' && !t.muted);
    const source = ui.input.value === 'mic' ? 'Микрофон' : 'Звук вкладки';
    return {locked:active||starting||stopping||state.loading,
      capture: stopping?['Завершение','amber',source]:starting?['Подключение','amber',source]:active&&audio?['Подключён','green',source]:active?['Нет сигнала','amber',source]:!ui.error.hidden?['Ошибка','red','Проверьте источник или модели']:['Не активен','neutral','Источник не подключён'],
      record:['Не ведётся','neutral','Медиа не сохраняются'],
      asr:active||stopping?['Обработка','green','Английская речь']:state.loading?['Подготовка','amber','Загрузка модели']:['Не активно','neutral','Английская речь'],
      translate:stopping?['Завершение','amber','Последние фрагменты']:active?['Перевод идёт','green','EN → RU']:state.loading?['Подготовка','amber','Модели']:state.ready?['Готов к запуску','green','EN → RU']:!ui.error.hidden?['Ошибка','red','Проверьте сообщение']:['Не начат','neutral','EN → RU']};
  };
  let pageGeneration = 0;
  function showSource() {
    const mic = ui.input.value === 'mic';
    ui.preview.hidden = mic;
    ui.inputHint.textContent = mic
      ? 'Разреши доступ к микрофону и говори по-английски. Захват экрана не нужен.'
      : 'Выбери вкладку Толка или видео и включи «Также передавать аудио вкладки».';
  }
  function status(message, label) {
    ui.status.textContent = message;
    if (label) ui.state.textContent = label;
  }
  function error(message) {
    ui.error.hidden = !message;
    ui.error.textContent = message || '';
  }
  function buttons() {
    ui.prepare.disabled = state.loading || state.active || state.ready;
    ui.start.disabled = !state.ready || state.active || state.starting || state.stopping;
    ui.input.disabled = state.active || state.starting || state.stopping;
    ui.stop.disabled = !state.active;
    const hasText = state.segments.length > 0;
    ui.copy.disabled = ui.txt.disabled = ui.srt.disabled = !hasText;
    ui.clear.disabled = !hasText || state.active || state.stopping;
  }
  function elapsed() {
    return state.elapsed + (state.active ? (performance.now() - state.started) / 1000 : 0);
  }
  function updateClock() {
    ui.duration.textContent = core.clock(elapsed());
    ui.dropped.textContent = String(state.dropped);
    ui.filtered.textContent = String(state.filtered);
  }
  function showError(message) {
    error(message);
    status('Ошибка: ' + message, 'ОШИБКА');
  }
  function updateCaptions(en, ru) {
    ui.en.textContent = en;
    ui.ru.textContent = ru;
    state.channel?.postMessage({ type: 'caption', en, ru });
  }
  function clearWatchdog() {
    clearTimeout(state.watchdog);
    state.watchdog = null;
  }
  function armWatchdog() {
    clearWatchdog();
    if (!state.inFlight) return;
    const worker = state.worker;
    state.watchdog = setTimeout(() => {
      failWorker(worker, 'AI-модель не отвечает. Перевод остановлен; подготовь модели снова.');
    }, WATCHDOG_MS);
  }
  // A dead, hung or permanently failing worker cannot complete queued audio.
  // Release it, account for lost fragments and finish the capture promptly.
  function failWorker(worker, message) {
    if (!worker || state.worker !== worker) { worker?.terminate(); return; }
    clearWatchdog();
    clearTimeout(state.prepareTimer);
    state.prepareTimer = null;
    if (state.active || state.draining) {
      state.dropped += Number(state.inFlight) + Number(Boolean(state.queue));
    }
    state.samples = [];
    state.length = 0;
    state.queue = null;
    state.inFlight = false;
    state.worker = null;
    state.ready = false;
    state.loading = false;
    worker.terminate();
    if (state.active) void stop(message);
    else if (state.draining) state.drainResolve?.();
    showError(message);
    updateClock();
    buttons();
  }
  function ensureWorker() {
    if (state.worker) return state.worker;
    const worker = new Worker('./live-translate-worker.js?build=20261123-speech', { type: 'module' });
    worker.onmessage = ({ data = {} }) => {
      if (worker !== state.worker) return;
      if (state.inFlight) armWatchdog();
      if (data.type === 'status') {
        if (!state.ready) status(data.message || 'Загружаю модели…', 'ЗАГРУЗКА');
      } else if (data.type === 'diagnostic') {
        // A successful model-load does not imply usable translation. Show actual local inference.
        const translated = String(data.ru || '').trim();
        if (translated) {
          ui.diagnostic.textContent = 'Проверка модели EN → RU: «' + String(data.en || '') + '» → «' + translated + '» (' + String(data.model || 'AI') + ').';
          ui.diagnostic.hidden = false;
        }
      } else if (data.type === 'vad') {
        // The detector is optional: without it speech-only still filters recognised text.
        const note = data.ok
          ? ' Детектор речи включён.'
          : ' Детектор речи недоступен: в режиме «Только речь» работает только фильтр текста.';
        ui.diagnostic.textContent = (ui.diagnostic.textContent || '') + note;
        ui.diagnostic.hidden = false;
      } else if (data.type === 'ready') {
        clearTimeout(state.prepareTimer);
        state.prepareTimer = null;
        state.loading = false;
        state.ready = true;
        status('Модели загружены. Теперь выбери вкладку Толка со звуком.', 'ГОТОВО');
        buttons();
      } else if (data.type === 'segment') {
        if ((!state.active && !state.draining) || data.session !== state.session) return;
        // Filtered fragments never reach captions, the log, TXT or SRT; only the counter.
        if (data.silent && data.filtered) { state.filtered += 1; updateClock(); }
        if (!data.silent && data.ru) appendSegment(data);
        next();
      } else if (data.type === 'failure') {
        if (data.phase === 'init') {
          clearTimeout(state.prepareTimer);
          state.prepareTimer = null;
          state.loading = false;
          state.ready = false;
          showError(data.message);
          worker.terminate();
          if (state.worker === worker) state.worker = null;
          buttons();
        } else if ((state.active || state.draining) && data.session === state.session) {
          if (data.fatal) {
            failWorker(worker, 'AI-модель несколько раз подряд не обработала звук: ' + data.message
              + ' Перевод остановлен; подготовь модели снова.');
            return;
          }
          state.dropped += 1;
          updateClock();
          error('Фрагмент не обработан: ' + data.message);
          next();
        }
      }
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      failWorker(worker, state.active || state.draining
        ? 'Ошибка AI Worker. Перевод прерван; подготовь модели снова.'
        : 'Не удалось загрузить или запустить AI Worker.');
    };
    state.worker = worker;
    return worker;
  }
  async function prepare() {
    if (state.active || state.loading || state.ready) return;
    state.loading = true;
    error('');
    ui.diagnostic.hidden = true;
    ui.diagnostic.textContent = '';
    status('Проверяю WebGPU и подготавливаю локальные модели…', 'ЗАГРУЗКА');
    buttons();
    const worker = ensureWorker();
    const webgpu = Boolean(await navigator.gpu?.requestAdapter?.().catch(() => null));
    state.prepareTimer = setTimeout(() => {
      if (!state.loading) return;
      worker.terminate();
      if (state.worker === worker) state.worker = null;
      state.loading = false;
      state.ready = false;
      showError('Модели не запустились за 15 минут. Проверь интернет, память и блокировку CDN/Hugging Face. Повтори подготовку моделей.');
      buttons();
    }, 15 * 60 * 1000);
    try { worker.postMessage({ type: 'init', webgpu }); }
    catch (e) {
      clearTimeout(state.prepareTimer);
      state.prepareTimer = null;
      state.loading = false;
      showError(String(e.message || e));
      buttons();
    }
  }
  function appendSegment(data) {
    const segment = { start: data.start, end: data.end, en: data.en, ru: data.ru };
    state.segments.push(segment);
    const line = document.createElement('div');
    line.className = 'live-line';
    const time = document.createElement('time');
    time.textContent = core.clock(segment.start) + ' — ' + core.clock(segment.end);
    const en = document.createElement('p');
    en.textContent = segment.en;
    const ru = document.createElement('strong');
    ru.textContent = segment.ru;
    line.append(time, en, ru);
    ui.log.append(line);
    ui.log.scrollTop = ui.log.scrollHeight;
    updateCaptions(segment.en, segment.ru);
    buttons();
  }
  function next() {
    state.inFlight = false;
    clearWatchdog();
    if ((state.active || state.draining) && state.queue) {
      const item = state.queue;
      state.queue = null;
      dispatch(item);
      return;
    }
    if (state.draining && state.drainResolve) state.drainResolve();
  }
  function dispatch(item) {
    if (!state.active && !state.draining) return;
    if (state.inFlight) {
      if (state.queue) state.dropped += 1;
      state.queue = item;
      updateClock();
      return;
    }
    if (!state.worker) {
      state.dropped += 1;
      updateClock();
      return;
    }
    state.inFlight = true;
    state.worker.postMessage({
      type: 'infer', session: state.session, index: item.index,
      start: item.start, end: item.end, audioBuffer: item.audio.buffer,
      speechOnly: ui.speechOnly.checked,
    }, [item.audio.buffer]);
    armWatchdog();
  }
  function flush() {
    if (!state.length) return;
    const audio = new Float32Array(state.length);
    let p = 0;
    for (const part of state.samples) { audio.set(part, p); p += part.length; }
    // Timecodes follow the captured audio itself, not the wall clock: frames are exactly
    // FRAME_SECONDS long, and the final partial frame ends where its samples end.
    const start = state.index * FRAME_SECONDS;
    const item = {
      index: state.index, start,
      end: start + audio.length / SAMPLE_RATE, audio,
    };
    state.index += 1;
    state.samples = [];
    state.length = 0;
    dispatch(item);
  }
  function collect(samples) {
    if (!state.active) return;
    let pos = 0;
    while (pos < samples.length) {
      const remaining = FRAME_SECONDS * SAMPLE_RATE - state.length;
      const count = Math.min(remaining, samples.length - pos);
      const slice = samples.slice(pos, pos + count);
      state.samples.push(slice);
      state.length += slice.length;
      pos += count;
      if (state.length >= FRAME_SECONDS * SAMPLE_RATE) flush();
    }
  }
  async function start() {
    if (!state.ready || state.active || state.starting || state.stopping) return;
    const mic = ui.input.value === 'mic';
    const generation = pageGeneration;
    state.starting = true;
    buttons();
    error('');
    let stream;
    let context;
    try {
      const devices = navigator.mediaDevices;
      if (mic) {
        if (!devices?.getUserMedia) {
          throw new Error('Микрофон недоступен. Открой страницу по HTTPS в Chrome или Edge.');
        }
        stream = await devices.getUserMedia({
          audio: { channelCount: { ideal: 1 }, echoCancellation: true, noiseSuppression: true },
          video: false,
        });
      } else {
        if (!devices?.getDisplayMedia) {
          throw new Error('Браузер не поддерживает захват вкладки. Используй настольный Chrome или Edge.');
        }
        stream = await devices.getDisplayMedia({
          video: { displaySurface: 'browser' },
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          preferCurrentTab: false, selfBrowserSurface: 'exclude',
          surfaceSwitching: 'exclude', systemAudio: 'include',
        });
      }
      if (generation !== pageGeneration) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      if (!stream.getAudioTracks().some((track) => track.readyState === 'live')) {
        throw new Error(mic ? 'Микрофон не передал звук. Проверь подключение и повтори запуск.'
          : 'Нет аудиодорожки. Повтори и выбери вкладку Толка с опцией «Также передавать аудио».');
      }
      context = new AudioContext();
      const source = context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
      const processor = context.createScriptProcessor(4096, 1, 1);
      const sink = context.createGain();
      sink.gain.value = 0;
      source.connect(processor);
      processor.connect(sink);
      sink.connect(context.destination);
      await context.resume();
      if (generation !== pageGeneration) {
        stream.getTracks().forEach((track) => track.stop());
        await context.close();
        return;
      }
      if (!stream.getAudioTracks().some((track) => track.readyState === 'live')) {
        throw new Error('Источник звука отключился во время подключения. Повтори запуск.');
      }

      state.stream = stream;
      state.context = context;
      state.resampler = core.createStreamingResampler(context.sampleRate);
      state.source = source;
      state.processor = processor;
      state.sink = sink;
      state.session += 1;
      state.active = true;
      state.starting = false;
      state.draining = false;
      state.stopping = false;
      // New capture is a new timed transcript; never concatenate incompatible sessions.
      state.segments = [];
      ui.log.replaceChildren();
      updateCaptions('', 'Ожидаю английскую речь…');
      state.elapsed = 0;
      state.started = performance.now();
      state.index = 0;
      state.inFlight = false;
      state.queue = null;
      state.dropped = 0;
      state.filtered = 0;
      state.samples = [];
      state.length = 0;
      processor.onaudioprocess = (event) => {
        if (!state.active) return;
        const input = event.inputBuffer.getChannelData(0);
        collect(state.resampler.push(input));
      };
      const current = state.session;
      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => {
          if (state.active && current === state.session) void stop(mic ? 'Микрофон отключён.' : 'Демонстрация вкладки закончена.');
        }, { once: true });
      }
      ui.video.srcObject = mic ? null : stream;
      state.timer = setInterval(updateClock, 500);
      status((mic ? 'Микрофон подключён.' : 'Звук вкладки подключён.') +
        ' Перевожу английскую речь фрагментами по 6 секунд.', 'ПЕРЕВОД');
      buttons();
    } catch (e) {
      stream?.getTracks().forEach((track) => track.stop());
      if (state.active) await stop('Подключение отменено.');
      else {
        try { await context?.close(); } catch (_) { /* best effort */ }
        if (generation !== pageGeneration) return;
        const micErrors = {
          NotAllowedError: 'Нет доступа к микрофону. Разреши его в настройках сайта и повтори запуск.',
          NotFoundError: 'Микрофон не найден. Подключи его и повтори запуск.',
          NotReadableError: 'Не удалось включить микрофон. Проверь настройки звука или закрой программу, которая его заняла.',
        };
        showError(mic ? (micErrors[e.name] || e.message)
          : (e.name === 'NotAllowedError' ? 'Браузер не получил разрешение на захват вкладки.' : e.message));
      }
    } finally {
      state.starting = false;
      buttons();
    }
  }
  async function stop(message = 'Перевод остановлен.') {
    if (state.stopPromise) return state.stopPromise;
    if (!state.active && !state.stream) return;
    state.stopping = true;
    state.draining = true;
    state.active = false;
    state.elapsed = (performance.now() - state.started) / 1000;
    clearInterval(state.timer);
    state.timer = null;
    if (state.processor) state.processor.onaudioprocess = null;
    try { state.source?.disconnect(); } catch (_) { /* cleanup */ }
    try { state.processor?.disconnect(); } catch (_) { /* cleanup */ }
    try { state.sink?.disconnect(); } catch (_) { /* cleanup */ }
    state.stream?.getTracks().forEach((track) => track.stop());
    ui.video.srcObject = null;
    const context = state.context;
    state.stream = state.context = state.source = state.processor = state.sink = state.resampler = null;
    state.stopPromise = (async () => {
      try {
        await context?.close().catch(() => {});
        // Process the last partial fragment instead of dropping the end of the meeting.
        if (state.length >= MIN_TAIL_SAMPLES) flush();
        if (state.inFlight || state.queue) {
          status('Останавливаю захват. Завершаю перевод последних фраз…', 'ЗАВЕРШЕНИЕ');
          const completed = await new Promise((resolve) => {
            let timer;
            state.drainResolve = () => { clearTimeout(timer); resolve(true); };
            timer = setTimeout(() => {
              state.drainResolve = null;
              resolve(false);
            }, 30000);
          });
          if (!completed) {
            state.dropped += Number(state.inFlight) + Number(Boolean(state.queue));
            state.worker?.terminate();
            state.worker = null;
            state.ready = false;
            error('Не все последние фразы обработаны. AI-модель остановлена; перед новым запуском подготовь модели снова.');
          }
        }
      } finally {
        clearWatchdog();
        state.session += 1;
        state.draining = false;
        state.queue = null;
        state.inFlight = false;
        state.samples = [];
        state.length = 0;
        state.drainResolve = null;
        state.stopping = false;
        state.stopPromise = null;
        status(message, 'ОСТАНОВЛЕНО');
        updateClock();
        buttons();
      }
    })();
    buttons();
    return state.stopPromise;
  }
  function transcript() {
    return state.segments.map((item) => '[' + core.clock(item.start) + ' – ' +
      core.clock(item.end) + ']\nEN: ' + item.en + '\nRU: ' + item.ru).join('\n\n');
  }
  function save(filename, content, type) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  ui.prepare.addEventListener('click', prepare);
  ui.input.addEventListener('change', showSource);
  ui.start.addEventListener('click', start);
  ui.stop.addEventListener('click', () => void stop());
  ui.copy.addEventListener('click', () => navigator.clipboard.writeText(transcript())
    .catch(() => showError('Не удалось скопировать текст.')));
  ui.txt.addEventListener('click', () => save('speechlab-talk-en-ru.txt', transcript(), 'text/plain;charset=utf-8'));
  ui.srt.addEventListener('click', () => save('speechlab-talk-ru.srt', core.toSrt(state.segments), 'text/plain;charset=utf-8'));
  ui.clear.addEventListener('click', () => {
    if (state.active || !confirm('Очистить текущий протокол?')) return;
    state.segments = [];
    ui.log.replaceChildren();
    updateCaptions('', 'После запуска здесь будет перевод английской речи.');
    buttons();
  });
  ui.popout.addEventListener('click', () => {
    window.open('./live-captions.html', 'speechlab-captions',
      'width=900,height=240,resizable=yes,scrollbars=yes');
  });
  window.addEventListener('pagehide', () => {
    pageGeneration += 1;
    clearTimeout(state.prepareTimer);
    clearWatchdog();
    if (state.active) void stop();
    state.worker?.terminate();
    state.channel?.close();
  });
  if (typeof BroadcastChannel !== 'undefined') {
    state.channel = new BroadcastChannel('speechlab-live-captions');
    state.channel.onmessage = ({ data = {} }) => {
      if (data.type === 'request') {
        state.channel.postMessage({ type: 'caption', en: ui.en.textContent, ru: ui.ru.textContent });
      }
    };
  }
  // Speech-only is on by default; the choice is a per-viewer convenience only.
  const SPEECH_ONLY_KEY = 'speechlab-live-speech-only';
  try {
    if (localStorage.getItem(SPEECH_ONLY_KEY) === 'off') ui.speechOnly.checked = false;
  } catch (_) { /* storage unavailable: keep the default */ }
  ui.speechOnly.addEventListener('change', () => {
    try { localStorage.setItem(SPEECH_ONLY_KEY, ui.speechOnly.checked ? 'on' : 'off'); } catch (_) { /* ignore */ }
  });

  // Chrome unloads tabs under memory pressure (observed at 97 % RAM on a 7.4 GB laptop while
  // models load). After such a reload explain the cause instead of a silent reset.
  if (document.wasDiscarded) {
    showError('Браузер выгрузил эту вкладку из-за нехватки памяти. Закрой лишние программы и вкладки, '
      + 'добавь сайт в исключения «Экономии памяти» Chrome и подготовь модели снова.');
  }
  showSource();
  buttons();
})();
