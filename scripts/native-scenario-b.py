"""Linux native Scenario B regression; run ONLY in the isolated Xvfb described
in native-stream-smoke.py. Requires libgtk-3 (clipboard) and the default Chinese
UI layout. No production provider or user data; never edits storage directly.

    xvfb-run -a -s '-screen 0 1480x960x24' python3 scripts/native-scenario-b.py --isolated-xvfb /usr/bin/slime-mold
"""
import argparse
import ctypes as ct
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import tempfile
import threading
import time

Input = runpy.run_path(str(Path(__file__).with_name("native-stream-smoke.py")))["Input"]
BRIEF = "先分析执行器的性能问题，同时研究 PostgreSQL 是否适合未来的存储层。另外，我想继续昨天讨论的前端设计，先不要改代码。"
PROMPTS = ["先分析执行器的性能问题，先不要改代码。",
           "研究 PostgreSQL 是否适合未来的存储层，先不要改代码。",
           "我想继续昨天讨论的前端设计，先不要改代码。"]
SOURCE = "design"
DECISION = "Keep the read-only graph."
FOLLOW = "check"
TRACE = "trace"


def paste(ui, text):
    # Set the clipboard solely on our disposable display. XTest text
    # input alone cannot reliably type Chinese on the default Xvfb keyboard.
    gtk = ct.CDLL("libgtk-3.so.0")
    gtk.gtk_init(None, None)
    gtk.gtk_clipboard_get.restype = ct.c_void_p
    gtk.gdk_atom_intern_static_string.restype = ct.c_void_p
    atom = ct.c_void_p(gtk.gdk_atom_intern_static_string(b"CLIPBOARD"))
    clipboard = ct.c_void_p(gtk.gtk_clipboard_get(atom))
    gtk.gtk_clipboard_set_text(clipboard, text.encode("utf-8"), -1)
    ctrl = ui.x.XKeysymToKeycode(ui.display, ui.x.XStringToKeysym(b"Control_L"))
    ui.test.XTestFakeKeyEvent(ui.display, ctrl, 1, 0)
    ui.key("v")
    ui.test.XTestFakeKeyEvent(ui.display, ctrl, 0, 0)
    ui.flush(0.1)
    deadline = time.monotonic() + 1
    while time.monotonic() < deadline:
        while gtk.gtk_events_pending():
            gtk.gtk_main_iteration_do(False)
        time.sleep(0.01)


def load_threads(data):
    for db in (data / "com.slimemold/localstorage").glob("*.localstorage"):
        try:
            with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as conn:
                row = conn.execute(
                    "SELECT value FROM ItemTable WHERE key='slimemold.v3.threads.v1'"
                ).fetchone()
            if row:
                raw = row[0].decode("utf-16le") if isinstance(row[0], bytes) else row[0]
                return json.loads(raw)["threads"]
        except sqlite3.OperationalError:
            pass
    return []


def wait_until(test, diagnosis, timeout=6):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if test():
            return
        time.sleep(0.1)
    raise RuntimeError(diagnosis)


def stop(app):
    app.terminate()
    try:
        app.wait(timeout=5)
    except subprocess.TimeoutExpired:
        app.kill()
        app.wait()


def run(binary, ui, root):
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
    receipts = []
    active = [threading.Event() for _ in range(3)]
    closed = threading.Event()
    finish = threading.Event()
    routes = {
        SOURCE: [("user", SOURCE)],
        PROMPTS[0]: [("user", PROMPTS[0])],
        PROMPTS[1]: [("user", PROMPTS[1])],
        PROMPTS[2]: [("user", SOURCE), ("assistant", DECISION), ("user", PROMPTS[2])],
        TRACE: [("user", SOURCE), ("assistant", DECISION), ("user", TRACE)],
        FOLLOW: [("user", SOURCE), ("assistant", DECISION), ("user", PROMPTS[2]),
                 ("assistant", "lane3-ok"), ("user", FOLLOW)],
    }

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def token(self, text):
            frame = {"choices": [{"delta": {"content": text}}]}
            self.wfile.write(("data: " + json.dumps(frame) + "\n\n").encode())
            self.wfile.flush()

        def do_POST(self):
            self.close_connection = True
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            messages = [(m["role"], m["content"]) for m in body["messages"]]
            prompt = messages[-1][1]
            receipts.append(prompt)
            print("request", repr(prompt))
            if (self.path != "/v1/chat/completions" or body.get("model") != "fixture"
                    or not body.get("stream") or routes.get(prompt) != messages):
                self.send_error(400, "Unexpected prompt or inherited history")
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            if prompt in PROMPTS:
                i = PROMPTS.index(prompt)
                self.token(f"lane{i+1}")
                active[i].set()
                if i == 0:
                    self.connection.settimeout(25)
                    try:
                        if self.connection.recv(1):
                            raise RuntimeError("Unexpected extra data")
                    except ConnectionResetError:
                        pass
                    closed.set()
                    return
                if not finish.wait(25):
                    return
                self.token("-ok")
            else:
                self.token({SOURCE: DECISION, FOLLOW: "resumed", TRACE: "traced"}[prompt])
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

    def launch():
        app = subprocess.Popen([binary], env=env)
        # Cold WebKitGTK startup can lag while other native fixtures run.
        time.sleep(5)
        if app.poll() is not None:
            raise RuntimeError("Desktop failed to start")
        ui.click(1210, 59)
        time.sleep(0.5)
        return app

    def choose_model():
        ui.click(1040, 740)
        ui.key("Down")
        ui.key("Return")

    with ThreadingHTTPServer(("127.0.0.1", 11434), Handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        app = launch()
        try:
            ui.click(65, 252)
            choose_model()
            ui.click(490, 683)
            for ch in SOURCE:
                ui.key(ch)
            ui.flush(0.4)
            ui.click(1240, 742)
            wait_until(lambda: any(t["turns"] and t["turns"][-1]["answer"] == DECISION
                                   for t in load_threads(data)), "Prior decision not persisted")
            stop(app)
            app = launch()
            ui.click(65, 252)
            choose_model()
            ui.click(490, 683)
            paste(ui, BRIEF)

            ui.click(1148, 742)

            ui.click(595, 633)
            ui.key("End")
            ui.key("Return")

            if receipts != [SOURCE]:
                raise RuntimeError("Unexpected dispatch before confirmation")
            ui.click(445, 714)

            wait_until(lambda: all(event.is_set() for event in active),
                       f"Expected three overlapping requests, got {receipts}")
            ui.flush(0.5)
            if closed.is_set():
                raise RuntimeError("First request ended before Pause")
            ui.click(1240, 742)
            wait_until(closed.is_set, "Pause did not cancel exactly the selected stream")
            finish.set()
            wait_until(lambda: [th["turns"][-1]["state"] for th in load_threads(data)
                                if th["turns"]] == ["complete", "paused", "complete", "complete"],
                       "Unexpected persisted states")
            source, a, b, c = load_threads(data)
            if [t["turns"][-1]["answer"] for t in [a, b, c]] != ["lane1", "lane2-ok", "lane3-ok"]:
                raise RuntimeError("Unexpected persisted answers")
            if c["origin"] != {"threadId": source["id"], "turnId": source["turns"][0]["id"]}:
                raise RuntimeError("Missing origin identity")
            dispatches = [t["turns"][-1]["dispatch"] for t in [a, b, c]]
            if (any(d["brief"] != BRIEF or d["count"] != 3 for d in dispatches)
                    or [d["index"] for d in dispatches] != [1, 2, 3]
                    or len({d["id"] for d in dispatches}) != 1):
                raise RuntimeError("Dispatch provenance lost")
            if sorted(receipts) != sorted([SOURCE, *PROMPTS]):
                raise RuntimeError("Unexpected requests")
            print("Three isolated concurrent lanes, selected history only, one paused and two completed")
            stop(app)
            app = launch()

            if len(receipts) != 4:
                raise RuntimeError("Unexpected automatic request on restart")
            choose_model()
            ui.click(490, 683)
            for ch in FOLLOW:
                ui.key(ch)
            ui.flush(0.4)
            ui.click(1240, 742)
            wait_until(lambda: FOLLOW in receipts, "No explicit follow-up reached the local fixture")
            wait_until(lambda: load_threads(data)[-1]["turns"][-1]["answer"] == "resumed",
                       "Branch lost context on restart")
            if len(receipts) != 5 or receipts[-1] != FOLLOW:
                raise RuntimeError("Unexpected additional request")
            print("Relaunch: no automatic send, explicit continuation with original history and branch only")
            # Open the inherited answer's exact source, then verify the receiving
            # thread by its actual outgoing history, not merely by the UI title.
            ui.click(437, 356)
            ui.click(490, 683)
            for ch in TRACE:
                ui.key(ch)
            ui.flush(0.4)
            ui.click(1240, 742)
            wait_until(lambda: load_threads(data)[0]["turns"][-1]["answer"] == "traced",
                       "Source jump did not target the original thread")
            if len(receipts) != 6 or receipts[-1] != TRACE:
                raise RuntimeError("Unexpected additional request after source jump")
            print("Source: inherited answer traced back to its independent original thread")
        finally:
            finish.set()
            stop(app)
            server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--isolated-xvfb", required=True, action="store_true")
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    if not os.environ.get("XAUTHORITY") or not os.environ.get("DISPLAY"):
        raise RuntimeError("Use an isolated Xvfb with XAUTHORITY")
    with tempfile.TemporaryDirectory(prefix="slimemold-scenario-b-") as tmp:
        run(args.binary.resolve(strict=True), Input(), Path(tmp))
