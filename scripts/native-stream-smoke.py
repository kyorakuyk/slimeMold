"""Linux native Foyer regression (Python 3, libXtst, WebKitGTK, dedicated Xvfb).

Run on a disposable test host with port 11434 free, no window manager, no DPI
scaling and the default 1280x800 app window. Never use a real desktop: this
test drives the mouse/keyboard. From the repo root, with the .deb installed:

    xvfb-run -a -s '-screen 0 1480x960x24' python3 scripts/native-stream-smoke.py --isolated-xvfb /usr/bin/slime-mold

The fixture only accepts the synthetic model and prompts. These checks
depend on the current Foyer layout and WebKitGTK's localStorage schema.
A socket close is not evidence of cancellation/billing at a remote provider.
"""
import argparse
import ctypes as ct
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import time


class Input:
    def __init__(self):
        self.x = ct.CDLL("libX11.so.6")
        self.test = ct.CDLL("libXtst.so.6")
        self.x.XOpenDisplay.restype = ct.c_void_p
        self.display = ct.c_void_p(self.x.XOpenDisplay(None))
        if not self.display:
            raise RuntimeError("Cannot open isolated X display")

    def flush(self, delay):
        self.x.XFlush(self.display)
        time.sleep(delay)

    def click(self, x, y):
        self.test.XTestFakeMotionEvent(self.display, 0, x, y, 0)
        for down in (1, 0):
            self.test.XTestFakeButtonEvent(self.display, 1, down, 0)
        self.flush(0.24)

    def key(self, key):
        sym = self.x.XStringToKeysym(key.encode())
        code = self.x.XKeysymToKeycode(self.display, sym)
        for down in (1, 0):
            self.test.XTestFakeKeyEvent(self.display, code, down, 0)
        self.flush(0.12)

    def submit(self, prompt):
        if prompt != "gamma":
            self.click(65, 252)  # New thread
        if prompt in ("alpha", "gamma"):
            self.click(1040, 740)
            self.key("Down")  # The isolated profile's only model
            self.key("Return")
        self.click(490, 683)
        for char in prompt:
            self.key(char)
        # Wait for the last WebKit input event to reach the controlled textarea.
        self.flush(0.35)
        self.click(1240, 742)


def storage_matches(data, expected):
    for db in (data / "com.slimemold/localstorage").glob("*.localstorage"):
        try:
            with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as conn:
                row = conn.execute(
                    "SELECT value FROM ItemTable WHERE key='slimemold.v3.threads.v1'"
                ).fetchone()
            if row:
                raw = row[0].decode("utf-16le") if isinstance(row[0], bytes) else row[0]
                turns = [turn for t in json.loads(raw)["threads"] for turn in t["turns"]]
                if [(t["prompt"], t["state"], t["answer"]) for t in turns] == expected:
                    return True
        except sqlite3.OperationalError:
            pass  # WebKit may still be opening the initial DB.
    return False


def run(binary, ui, root, phase):
    seen = {key: threading.Event() for key in ("alpha", "beta", "finish", "done", "closed")}
    disconnected = []
    requests = []
    resumed = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def token(self, text):
            frame = {"choices": [{"delta": {"content": text}}]}
            self.wfile.write(("data: " + json.dumps(frame) + "\n\n").encode())
            self.wfile.flush()

        def do_POST(self):
            self.close_connection = True
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            name = body["messages"][-1]["content"]
            requests.append(name)
            print("requested", repr(name), body.get("model"), body.get("stream"))
            if (self.path != "/v1/chat/completions" or body.get("model") != "fixture"
                    or not body.get("stream") or name not in ("alpha", "beta", "gamma")):
                self.send_error(400)
                return
            if name == "gamma":
                if [(m["role"], m["content"]) for m in body["messages"]] != [
                        ("user", "beta"), ("assistant", "beta-first-finished"), ("user", "gamma")]:
                    self.send_error(400, "Wrong conversation history after restart")
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                self.end_headers()
                self.token("restored")
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
                resumed.set()
                return
            if name == "beta" or phase == "body":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                self.end_headers()
                self.token(name + "-first")
            seen[name].set()
            if name == "beta":
                if seen["finish"].wait(20):
                    self.token("-finished")
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()
                    seen["done"].set()
                return
            # Never send Alpha another byte. Only the client can end this wait.
            self.connection.settimeout(20)
            try:
                if self.connection.recv(1):
                    raise RuntimeError("Unexpected extra request bytes")
            except ConnectionResetError:
                pass
            disconnected.append(time.monotonic())
            seen["closed"].set()

    data = root / "data"
    config = data / "com.slimemold/com.slimemold/global-agents.json"
    config.parent.mkdir(parents=True)
    config.write_text(json.dumps([{
        "id": "fixture", "name": "LocalFixture", "protocol": "openai",
        "baseUrl": "http://127.0.0.1:11434/v1", "model": "fixture",
    }]))
    runtime = root / "runtime"
    runtime.mkdir(mode=0o700)
    env = dict(os.environ, HOME=str(root), XDG_DATA_HOME=str(data),
               XDG_CACHE_HOME=str(root / "cache"), XDG_CONFIG_HOME=str(root / "config"),
               XDG_RUNTIME_DIR=str(runtime), XDG_STATE_HOME=str(root / "state"),
               GDK_BACKEND="x11", GDK_SCALE="1", WEBKIT_DISABLE_DMABUF_RENDERER="1",
               NO_PROXY="127.0.0.1,localhost", no_proxy="127.0.0.1,localhost")
    if "XAUTHORITY" not in env:
        raise RuntimeError("Use a dedicated Xvfb with XAUTHORITY")
    with ThreadingHTTPServer(("127.0.0.1", 11434), Handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        app = subprocess.Popen([binary], env=env)
        try:
            time.sleep(3)
            if app.poll() is not None:
                raise RuntimeError("Desktop failed to start")
            ui.click(1210, 59)  # Foyer
            for name in ("alpha", "beta"):
                ui.submit(name)
                if not seen[name].wait(5):
                    raise RuntimeError(f"Missing {name} request: check app launch, model and layout")
                time.sleep(0.4)
            ui.click(65, 410)  # Select Alpha; both requests must still be active.
            started = time.monotonic()
            ui.click(1240, 742)  # Stop generation
            if not seen["closed"].wait(2) or disconnected[0] < started:
                raise RuntimeError(f"{phase}: Alpha did not disconnect in response to Stop")
            seen["finish"].set()
            if not seen["done"].wait(3):
                raise RuntimeError("Beta was interrupted")
            expected = [("alpha", "paused", "alpha-first" if phase == "body" else ""),
                        ("beta", "complete", "beta-first-finished")]
            for _ in range(50):
                if storage_matches(data, expected):
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError("Unexpected persisted Foyer state, or unsupported WebKit storage")
            print(f"{phase}: Alpha closed in {(disconnected[0]-started)*1000:.1f} ms; Beta completed")
            if phase == "body":
                # Real process exit, same isolated profile. No retry on relaunch.
                app.terminate()
                app.wait(5)
                app = subprocess.Popen([binary], env=env)
                time.sleep(3)
                if app.poll() is not None:
                    raise RuntimeError("Desktop did not restart")
                ui.click(1210, 59)
                time.sleep(0.5)
                if requests != ["alpha", "beta"]:
                    raise RuntimeError("Unexpected automatic request on startup")
                ui.submit("gamma")  # Explicit follow-up on the last (Beta) thread.
                if not resumed.wait(5):
                    raise RuntimeError("Beta did not recover its own context")
                for _ in range(50):
                    if storage_matches(data, [*expected, ("gamma", "complete", "restored")]):
                        break
                    time.sleep(0.1)
                else:
                    raise RuntimeError("Relaunch lost the paused or completed discussion")
                if requests != ["alpha", "beta", "gamma"]:
                    raise RuntimeError("Unexpected additional model request")
                print("restart: Alpha still paused, Beta history restored, no automatic retries")
        finally:
            seen["finish"].set()
            app.terminate()
            try:
                app.wait(4)
            except subprocess.TimeoutExpired:
                app.kill()
                app.wait()
            server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--isolated-xvfb", required=True, action="store_true")
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    display = Input()
    for case in ("body", "before-headers"):
        with tempfile.TemporaryDirectory(prefix="slimemold-native-") as tmp:
            run(args.binary.resolve(strict=True), display, Path(tmp), case)
