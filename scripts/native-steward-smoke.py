"""Fresh Linux Desk -> interface agreement -> real local Git worktrees.

Use a disposable Xvfb, no window manager, default UI scale and Chinese locale,
and GTK's default file picker with Home as the second sidebar item. Drives
real mouse/keyboard events. Never run on a human's display. No model required.

    xvfb-run -a -s '-screen 0 1480x960x24' python3 scripts/native-steward-smoke.py --isolated-xvfb /usr/bin/slime-mold
"""
import argparse
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import time

native = runpy.run_path(str(Path(__file__).with_name("native-scenario-b.py")))


def run(binary, ui, root):
    runtime = root / "runtime"
    runtime.mkdir(mode=0o700)
    env = dict(os.environ, HOME=str(root), XDG_DATA_HOME=str(root / "data"),
               XDG_CACHE_HOME=str(root / "cache"), XDG_CONFIG_HOME=str(root / "config"),
               XDG_RUNTIME_DIR=str(runtime), XDG_STATE_HOME=str(root / "state"),
               GDK_BACKEND="x11", GDK_SCALE="1", WEBKIT_DISABLE_DMABUF_RENDERER="1",
               GIT_CONFIG_NOSYSTEM="1", GSETTINGS_BACKEND="memory")
    repo = root / "project"
    meta = repo / ".slimemold"
    (meta / "workflows").mkdir(parents=True)
    (meta / "workflows/wf1.json").write_text(json.dumps({
        "version": 1, "name": "M2", "nodes": [], "edges": [], "agents": [], "roles": []
    }))
    (meta / "project.json").write_text(json.dumps({
        "version": 1, "kind": "project", "id": "m2fixture", "name": "M2 Fixture",
        "createdAt": "2026-12-14T00:00:00Z", "updatedAt": "2026-12-14T00:00:00Z",
        "activeId": "wf1",
    }))
    (repo / "ui.ts").write_text("export const ui = 1;\n")
    (repo / "api.ts").write_text("export const api = 1;\n")
    (repo / "shared.test.ts").write_text(
        "import { expect, it } from 'vitest';\nimport { api } from './api';\n"
        "it('contract', () => expect(api).toBe(1));\n")
    (repo / ".gitignore").write_text(".slimemold/\n")

    def git(*args, cwd=repo):
        return subprocess.check_output(["git", *args], cwd=cwd, env=env, text=True).strip()

    git("init", "-q")
    git("add", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "-qm", "local contract")
    base = git("rev-parse", "HEAD")
    manifest = meta / "ownership.manifest.json"

    def read():
        return json.loads(manifest.read_text()) if manifest.is_file() else {}

    def wait_revision(n, description):
        native["wait_until"](lambda: read().get("revision") == n, description)
        print(description, "OK")
        ui.flush(0.45)

    def bottom():
        ui.test.XTestFakeMotionEvent(ui.display, 0, 1100, 526, 0)
        for _ in range(16):
            for down in (1, 0):
                ui.test.XTestFakeButtonEvent(ui.display, 5, down, 0)
            ui.flush(0.07)
        ui.flush(0.35)

    def fill(value):
        code = ui.x.XKeysymToKeycode(ui.display, ui.x.XStringToKeysym(b"Control_L"))
        ui.test.XTestFakeKeyEvent(ui.display, code, 1, 0)
        ui.key("a")
        ui.test.XTestFakeKeyEvent(ui.display, code, 0, 0)
        ui.flush(0.25)
        for ch in value:
            ui.key("period" if ch == "." else ch)
        ui.flush(0.25)
        ui.key("Tab")

    def register(name):
        ui.click(212, 397)
        fill(name)
        ui.key("Tab")  # Keep human assignment
        fill("member")
        fill(name)
        fill(name + ".ts")
        ui.key("Return")

    app = subprocess.Popen([binary], env=env)
    try:
        time.sleep(3)
        ui.click(1210, 59)  # Foyer
        ui.click(146, 103)  # Desk
        ui.flush(0.6)
        ui.click(985, 257)  # Open must be enabled, even on first launch
        ui.flush(0.7)
        ui.click(55, 60)    # GTK Home
        ui.flush(0.8)
        ui.click(198, 160)  # project (disposable HOME)
        ui.click(1040, 801)
        ui.flush(1.3)
        bottom()
        ui.click(273, 634)  # Read ownership without a prior acceptance log
        ui.flush(0.85)
        bottom()
        if manifest.exists() or (meta / "acceptance/records.jsonl").exists():
            raise RuntimeError("Read created an ownership manifest or acceptance log")
        register("ui")
        wait_revision(1, "Fresh Desk open, read and register UI")
        bottom()
        ui.click(184, 702)  # Reopen registration
        bottom()
        register("api")
        wait_revision(2, "Register API")
        bottom()
        ui.click(180, 702)  # Interface request
        bottom()
        ui.click(732, 387)
        for value in ["one", "api", "fixed", "shared.test.ts", "add", "export"]:
            fill(value)
        ui.key("Return")
        wait_revision(3, "Issue UI -> API request")
        bottom()
        proposal = read()["contracts"][0]
        if (proposal["status"] != "requested" or proposal["need"]["requester"] != "ui"
                or proposal["need"]["owner"] != "api" or read()["attempts"]
                or git("worktree", "list", "--porcelain").count("worktree ") != 1):
            raise RuntimeError("Unexpected proposal or worktree before approval")
        ui.click(238, 633)  # Confirm contract + bind
        wait_revision(4, "Approve and allocate")
        receipt = read()
        if receipt["contracts"][0]["status"] != "active" or len(receipt["attempts"]) != 2:
            raise RuntimeError("Missing active binding")
        targets = set()
        for attempt, name in zip(receipt["attempts"], ["ui", "api"]):
            tree = root / "project-workers" / attempt["worktree"]
            snapshot = attempt["snapshot"]
            if (attempt["status"] != "active" or attempt["leases"] != [name + ".ts"]
                    or snapshot["projectId"] != "m2fixture" or snapshot["stewardId"] != name
                    or snapshot["changeSetId"] != proposal["id"] or snapshot["sourceCommit"] != base
                    or git("rev-parse", "HEAD", cwd=tree) != base
                    or git("branch", "--show-current", cwd=tree) != "worker/" + attempt["worktree"]
                    or git("status", "--porcelain", cwd=tree)):
                raise RuntimeError("Incorrect isolated binding: " + name)
            targets.add(tree.resolve())
        if len(targets) != 2 or git("status", "--porcelain") or git("rev-parse", "HEAD") != base:
            raise RuntimeError("Base project modified or worktree shared")
        print("Two clean independent Git branches; disjoint leases; base unchanged")
    finally:
        native["stop"](app)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--isolated-xvfb", required=True, action="store_true")
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    if not os.environ.get("XAUTHORITY") or not os.environ.get("DISPLAY"):
        raise RuntimeError("Use an isolated Xvfb with XAUTHORITY")
    with tempfile.TemporaryDirectory(prefix="slimemold-steward-") as tmp:
        run(args.binary.resolve(strict=True), native["Input"](), Path(tmp))
