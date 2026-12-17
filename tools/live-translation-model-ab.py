"""One real Speech Lab run on a frozen WAV; call once with each checkout.
Uses synthetic microphone audio and the actual browser Worker, not a mock model.
Run with approval to download the CURRENT browser models into a test profile.
"""
import argparse
import functools
import http.server
import json
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright


p = argparse.ArgumentParser(description=__doc__)
p.add_argument("--site", required=True, type=Path, help="Checkout containing live-translate.html")
p.add_argument("--fixture", required=True, type=Path, help="Directory with the generated business-en.wav and manifest.json")
p.add_argument("--output", required=True, type=Path)
p.add_argument("--profile", required=True, type=Path, help="Separate test browser profile, not a personal Chrome profile")
p.add_argument("--channel", default="chrome")
p.add_argument("--executable", type=Path)
p.add_argument("--allow-model-download", action="store_true", required=True)
args = p.parse_args()
assert (args.site / "live-translate.html").is_file()
wav = (args.fixture / "business-en.wav").read_bytes()
meta = json.loads((args.fixture / "manifest.json").read_text(encoding="utf-8"))


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path == "/__synthetic_business.wav":
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(wav)))
            self.end_headers()
            self.wfile.write(wav)
            return
        return super().do_GET()


bridge = """async () => {
  const pcm = await (await fetch('/__synthetic_business.wav')).arrayBuffer();
  const context = new AudioContext();
  const buffer = await context.decodeAudioData(pcm);
  const destination = context.createMediaStreamDestination();
  const audio = context.createBufferSource();
  audio.buffer = buffer;
  audio.connect(destination);
  let played = false;
  audio.onended = () => { window.benchEnded = true; };
  const observer = new MutationObserver(() => {
    if (!played && document.querySelector('#liveState')?.textContent === 'ПЕРЕВОД') {
      played = true;
      observer.disconnect();
      window.benchTime = performance.now() + 120;
      audio.start(context.currentTime + 0.12);
    }
  });
  observer.observe(document.querySelector('#liveState'), {childList:true});
  navigator.mediaDevices.getUserMedia = async () => {
    await context.resume();
    return destination.stream;
  };
}"""
init = """
  window.benchSegments = [];
  const WorkerImpl = window.Worker;
  window.Worker = class extends WorkerImpl {
    constructor(url, options) {
      super(url, options);
      this.addEventListener('message', ({data}) => {
        if (data?.type === 'segment') {
          const {en, ru, start, end, filtered, silent} = data;
          window.benchSegments.push({en, ru, start, end, filtered, silent, received: performance.now()});
        }
      });
    }
  };
"""
server = http.server.ThreadingHTTPServer(
    ("127.0.0.1", 0), functools.partial(Handler, directory=str(args.site.resolve())))
threading.Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as pw:
        browser = ({"executable_path": str(args.executable)} if args.executable
                   else {"channel": args.channel})
        context = pw.chromium.launch_persistent_context(
            str(args.profile.resolve()), args=["--autoplay-policy=no-user-gesture-required"], **browser)
        page = context.new_page()
        page.add_init_script(init)
        page.goto(f"http://127.0.0.1:{server.server_port}/live-translate.html")
        page.evaluate(bridge)
        page.locator("#liveSource").select_option("mic")
        page.locator("#livePrepare").click()
        page.wait_for_function(
            "!document.querySelector('#liveStart').disabled || document.querySelector('#liveState').textContent === 'ОШИБКА'",
            timeout=15*60*1000)
        if page.locator("#liveStart").is_disabled():
            raise RuntimeError(page.locator("#liveError").inner_text())
        page.locator("#liveStart").click()
        page.wait_for_function("window.benchEnded === true", timeout=int(1000 * meta["samples"]/meta["sample_rate"] + 45000))
        page.locator("#liveStop").click()
        page.wait_for_function("!document.querySelector('#liveSource').disabled", timeout=45000)
        data = page.evaluate("""() => ({
            segments: window.benchSegments,
            playback_zero_ms: window.benchTime,
            dropped: Number(document.querySelector('#liveDropped').textContent),
            filtered: Number(document.querySelector('#liveFiltered').textContent),
            diagnostic: document.querySelector('#liveDiagnostic').textContent,
            error: document.querySelector('#liveError').textContent,
        })""")
        if not any(row.get("en") and row.get("ru") for row in data["segments"]):
            raise RuntimeError(f"No real bilingual captions: {data}")
        args.output.write_text(json.dumps({"pcm_sha256": meta["pcm_sha256"], **data},
                                        ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        context.close()
finally:
    server.shutdown()
