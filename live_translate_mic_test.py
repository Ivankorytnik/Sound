"""Chromium microphone fixture and mocked translation Worker; no model downloads."""
import functools
import http.server
import os
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parent
server = http.server.ThreadingHTTPServer(
    ("127.0.0.1", 0), functools.partial(http.server.SimpleHTTPRequestHandler, directory=root)
)
threading.Thread(target=server.serve_forever, daemon=True).start()

try:
    with sync_playwright() as p:
        executable = os.environ.get("CHROMIUM_PATH")
        browser = p.chromium.launch(executable_path=executable, args=[
            "--no-sandbox",
            "--use-fake-device-for-media-stream",
            "--use-fake-ui-for-media-stream",
        ])
        context = browser.new_context(accept_downloads=True)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.add_init_script("""
          window.micCalls = 0;
          window.denyMic = true;
          window.inferCalls = 0;
          window.nativeMicError = null;
          const devices = navigator.mediaDevices;
          const nativeMic = devices.getUserMedia.bind(devices);
          devices.getDisplayMedia = () => { throw Error('Unexpected display capture'); };
          devices.getUserMedia = async (constraints) => {
            window.micCalls++;
            if (constraints.video !== false || !constraints.audio) throw Error('Expected audio only');
            if (window.denyMic) throw new DOMException('Denied', 'NotAllowedError');
            let stream;
            try { stream = await nativeMic(constraints); } catch (e) { window.nativeMicError = e.name + ": " + e.message; throw e; }
            window.testMic = stream.getAudioTracks()[0];
            return stream;
          };
          window.Worker = class {
            postMessage(data) {
              if (data.type === 'init') {
                queueMicrotask(() => this.onmessage({data: {type: 'ready'}}));
              }
              if (data.type === 'infer') {
                window.inferCalls++;
                window.hasAudio ||= new Float32Array(data.audioBuffer).some(x => Math.abs(x) > 0.0001);
                const {session, index, start, end} = data;
                queueMicrotask(() => this.onmessage({data: {
                  type: 'segment', session, index, start, end,
                  en: 'We are discussing delivery.', ru: 'Мы обсуждаем поставки.'
                }}));
              }
            }
            terminate() {}
          };
        """)
        url = f"http://127.0.0.1:{server.server_port}"
        context.grant_permissions(["microphone"], origin=url)
        page.goto(url + "/live-translate.html")
        assert page.locator("#liveSource").input_value() == "tab"
        assert page.locator("#livePreview").is_visible()
        page.locator("#liveSource").select_option("mic")
        assert page.locator("#livePreview").is_hidden()
        assert page.evaluate("micCalls") == 0
        page.locator("#livePrepare").click()
        page.locator("#liveStart").click()
        page.wait_for_function("document.querySelector('#liveError').textContent.includes('Нет доступа')")
        assert page.locator("#liveSource").is_enabled()
        page.evaluate("denyMic = false")
        page.locator("#liveStart").click()
        page.wait_for_function("!document.querySelector('#liveStop').disabled || !document.querySelector('#liveError').hidden", timeout=10000)
        assert page.locator("#liveStop").is_enabled(), (page.locator("#liveError").text_content(), page.evaluate("nativeMicError"), errors)
        assert page.locator("#liveSource").is_disabled()
        page.wait_for_function("document.querySelector('[data-status=capture] .sl-value').textContent === 'Подключён'")
        assert page.locator('[data-status=capture] small').inner_text() == 'Микрофон'
        assert page.locator('[data-status=translate] .sl-value').inner_text() == 'Перевод идёт' 
        assert page.evaluate("testMic.readyState === 'live' && !document.querySelector('#liveVideo').srcObject")
        page.wait_for_function("window.hasAudio && document.querySelector('#liveRu').textContent.includes('поставки')", timeout=15000)
        with page.expect_download() as downloaded:
            page.locator("#liveSrt").click()
        assert downloaded.value.suggested_filename.endswith(".srt")
        assert "Мы обсуждаем поставки." in downloaded.value.path().read_text(encoding="utf-8")
        page.locator("#liveStop").click()
        page.wait_for_function("!document.querySelector('#liveSource').disabled")
        assert page.evaluate("testMic.readyState === 'ended'")
        page.locator("#liveStart").click()
        page.wait_for_function("!document.querySelector('#liveStop').disabled || !document.querySelector('#liveError').hidden", timeout=10000)
        assert page.locator("#liveStop").is_enabled(), (page.locator("#liveError").text_content(), page.evaluate("nativeMicError"), errors)
        page.evaluate("testMic.dispatchEvent(new Event('ended'))")
        page.wait_for_function("document.querySelector('#liveStatus').textContent === 'Микрофон отключён.'")
        assert page.evaluate("testMic.readyState === 'ended' && micCalls === 3")
        page.locator("#liveSource").select_option("tab")
        assert page.locator("#livePreview").is_visible()
        assert not errors, errors
        browser.close()
finally:
    server.shutdown()
print("Speech Lab Chromium microphone capture and subtitle UI (mock translation): PASS")
