#!/usr/bin/env python3
"""Exercise the factory control seam with an offline Codex JSONL peer."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

bin_dir = Path(__file__).resolve().parents[1] / "plugins/junkd/skills/ahandoff/bin"
old = "11111111-1111-4111-8111-111111111111"
new = "22222222-2222-4222-8222-222222222222"
with tempfile.TemporaryDirectory() as tmp:
    project = Path(tmp)
    env = dict(os.environ, PATH=tmp + os.pathsep + os.environ["PATH"], CODEX_HOME=tmp + "/home")
    tasks = project / ".orch/tasks"
    tasks.mkdir(parents=True)
    (tasks / "T1.md").write_text("selected task")
    fake = project / "codex"
    fake.write_text("""#!/usr/bin/env python3
import json, os, sys, time
from pathlib import Path
prompt = sys.stdin.read()
phase = Path("mode").read_text()
if phase == "crash":
    assert sys.argv[1:] == ["exec", "resume", "OLD", "--json", "-"]
    print("malformed complete record", flush=True)
    print(json.dumps({"type":"thread.started", "thread_id":"OLD"}), flush=True)
    Path("peer-running").touch()
    time.sleep(30)
if phase == "partial":
    sys.stdout.write('{"type":"thread.st')
    sys.exit(1)
if phase == "error":
    assert sys.argv[1:] == ["exec", "resume", "OLD", "--json", "-"]
    print(json.dumps({"type":"thread.started", "thread_id":"OLD"}), flush=True)
    print(json.dumps({"type":"turn.failed","error":{"message":"approval required"}}), flush=True)
    sys.exit(1)
assert sys.argv[1:] == ["exec", "--json", "-"]
assert ("checkpoint text" if phase == "fresh" else ".orch/tasks/T1.md") in prompt
event = json.dumps({"type":"thread.started","thread_id":"NEW" if phase == "fresh" else "OLD"})
sys.stdout.write(event[:8])
sys.stdout.flush()
time.sleep(.2)
print(event[8:], flush=True)
if phase == "start":
    time.sleep(20)
if phase == "fresh":
    print(json.dumps({"type":"error","message":"reconnecting"}), flush=True)
print(json.dumps({"type":"turn.completed","usage":{"input_tokens":999999999}}), flush=True)
""".replace("OLD", old).replace("NEW", new))
    fake.chmod(0o755)
    mode = project / "mode"
    mode.write_text("start")

    def ctl(cmd, *extra, check=True):
        return subprocess.run([bin_dir / "ahandoff-ctl", "codex", cmd, "--task", "T1", *extra],
                              cwd=tmp, env=env, capture_output=True, text=True, timeout=10, check=check)

    def state():
        return json.loads(ctl("status").stdout)

    mode.write_text("partial")
    assert ctl("start", "--foreground", check=False).returncode
    assert state()["phase"] == "WAITING_HUMAN" and not state().get("thread_id")
    assert ctl("resume", check=False).returncode
    mode.write_text("start")
    ctl("start")
    for _ in range(60):
        if state().get("thread_id") == old:
            break
        time.sleep(.05)
    assert state()["thread_id"] == old
    assert ctl("start", check=False).returncode
    ctl("pause")
    for _ in range(60):
        if state()["phase"] == "PAUSED":
            break
        time.sleep(.05)
    assert state()["phase"] == "PAUSED"
    assert ctl("start", check=False).returncode
    mode.write_text("crash")
    runner = subprocess.Popen([bin_dir / "ahandoff-ctl", "codex", "resume", "--task", "T1", "--foreground"],
                              cwd=tmp, env=env)
    try:
        for _ in range(60):
            if (project / "peer-running").exists():
                break
            time.sleep(.05)
        assert (project / "peer-running").exists()
        runner.kill()
        runner.wait(timeout=5)
        ctl("pause")
        for _ in range(60):
            if state()["phase"] == "PAUSED":
                break
            time.sleep(.05)
        assert state()["phase"] == "PAUSED" and state()["thread_id"] == old
        assert "invalid worker event" in state()["error"]
    finally:
        if runner.poll() is None:
            runner.kill()
    mode.write_text("error")
    assert ctl("resume", "--foreground", check=False).returncode
    assert state()["error"] == "approval required" and state()["thread_id"] == old

    def handoff(cmd, thread, *args, content=None):
        return subprocess.run([bin_dir / "codex-handoff", cmd, *args], input=content, capture_output=True,
                              text=True, cwd=tmp, env=dict(env, CODEX_THREAD_ID=thread))

    wrong = handoff("save", new, content="wrong").stdout.strip()
    assert ctl("resume", "--fresh", wrong, check=False).returncode
    checkpoint = handoff("save", old, content="checkpoint text").stdout.strip()
    mode.write_text("partial")
    assert ctl("resume", "--fresh", checkpoint, "--foreground", check=False).returncode
    assert state()["thread_id"] == old
    mode.write_text("fresh")
    ctl("resume", "--fresh", checkpoint, "--foreground")
    assert state()["phase"] == "DONE" and state()["thread_id"] == new
    assert handoff("load", new, checkpoint).returncode
    assert ctl("resume", "--fresh", checkpoint, check=False).returncode
