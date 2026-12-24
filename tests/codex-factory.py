#!/usr/bin/env python3
"""Exercise the factory control seam with an offline Codex JSONL peer."""
import json
import os
from pathlib import Path
import subprocess
import sqlite3
import tempfile
import time

skills = Path(__file__).resolve().parents[1] / "plugins/junkd/skills"
bin_dir = skills / "ahandoff/bin"
default_model = "gpt-6.3-astra"
configured_model = "fixture/alternate-model"


def settings(env, *args, check=True):
    return subprocess.run([skills / "junkd/bin/junkd-cfg", "--codex", *args],
                          env=env, capture_output=True, text=True, timeout=10, check=check)


old = "11111111-1111-4111-8111-111111111111"
new = "22222222-2222-4222-8222-222222222222"
last = "33333333-3333-4333-8333-333333333333"
with tempfile.TemporaryDirectory() as tmp:
    project = Path(tmp)
    env = dict(os.environ, PATH=tmp + os.pathsep + os.environ["PATH"], CODEX_HOME=tmp + "/home")
    assert json.loads(settings(env, "list", "--json").stdout)["factory_model"] == default_model
    settings_file = Path(env["CODEX_HOME"]) / "junk-drawer/settings.json"
    settings_file.parent.mkdir(parents=True)
    settings_file.write_text('{"handoff_threshold": 300}')
    assert settings(env, "get", "factory_model").stdout.strip() == default_model
    settings(env, "set", "factory_model", configured_model)
    invalid = settings(env, "set", "factory_model=", check=False)
    assert invalid.returncode and "factory_model requires a non-empty value" in invalid.stderr
    assert settings(env, "get", "factory_model").stdout.strip() == configured_model
    settings(env, "reset", "factory_model")
    assert settings(env, "get", "factory_model").stdout.strip() == default_model
    settings(env, "set", f"factory_model={configured_model}")
    tasks = project / ".orch/tasks"
    tasks.mkdir(parents=True)
    (project / ".orch/config.md").write_text("---\nbackend: adhoc\ntasks_dir: .orch/tasks\n---\n")
    (tasks / "T1.md").write_text("---\nstatus: todo\n---\nselected task")
    fake = project / "codex"
    fake.write_text("""#!/usr/bin/env python3
import json, os, sys, time
from pathlib import Path
prompt = sys.stdin.read()
assert "$junkd:orch T1" in prompt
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
if phase == "noop":
    assert sys.argv[1:] == ["exec", "resume", "OLD", "--json", "-"]
    print(json.dumps({"type":"thread.started", "thread_id":"OLD"}), flush=True)
    print(json.dumps({"type":"turn.completed","usage":{"input_tokens":5}}), flush=True)
    sys.exit(0)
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
    Path(".orch/tasks/T1.md").write_text("---\\nstatus: done\\n---\\n")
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
    mode.write_text("noop")
    assert ctl("resume", "--foreground", check=False).returncode
    assert state()["phase"] == "WAITING_HUMAN" and state()["thread_id"] == old
    rejected = ctl("answer", "not an actual question", check=False)
    assert rejected.returncode and "completed worker turn reporting BACKLOG: WAITING" in rejected.stderr
    mode.write_text("error")
    assert ctl("resume", "--foreground", check=False).returncode
    assert state()["error"] == "approval required" and state()["thread_id"] == old
    rejected = ctl("answer", "approve", check=False)
    assert rejected.returncode and "completed worker turn reporting BACKLOG: WAITING" in rejected.stderr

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


# The supported backlog entry point must verify the designated checkout even when
# the main task store is stale. A cumulative token count alone must not rotate.
with tempfile.TemporaryDirectory() as tmp:
    project = Path(tmp).resolve()
    env = dict(os.environ, PATH=tmp + os.pathsep + os.environ["PATH"], CODEX_HOME=tmp + "/home")
    checkout = project / ".worktrees/orch"
    for root in (project, checkout):
        tasks = root / ".orch/tasks"
        tasks.mkdir(parents=True)
        (root / ".orch/config.md").write_text("---\nbackend: adhoc\ntasks_dir: .orch/tasks\n---\n")
        (tasks / "T1.md").write_text("---\nstatus: done\n---\n")
        (tasks / "T2.md").write_text("---\nstatus: todo\n---\n")
        (tasks / "T3.md").write_text("---\nstatus: todo\n---\n")
    fake = project / "codex"
    fake.write_text("""#!/usr/bin/env python3
import fcntl, json, os, shutil, subprocess, sys, time
from pathlib import Path
prompt = sys.stdin.read()
model = os.environ.get("EXPECTED_FACTORY_MODEL", "gpt-6.3-astra")
if sys.argv[1:] == ["exec", "--model", model, "resume", "OLD", "--json", "-"]:
    if "Operator answer:" in prompt:
        assert prompt.endswith("Operator answer:\\nUse $(touch unwanted); keep literal")
        assert "A: line" in prompt
        print(json.dumps({"type":"thread.started","thread_id":"OLD"}), flush=True)
        Path(".worktrees/orch/.orch/tasks/T2.md").write_text("---\\nstatus: done\\n---\\n")
        print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"BACKLOG: DRAINED"}}), flush=True)
        print(json.dumps({"type":"turn.completed","usage":{"input_tokens":5}}), flush=True)
        sys.exit(0)
    assert "Markdown handoff only" in prompt
    child_lock = open("detached-child", "a")
    fcntl.flock(child_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    print(json.dumps({"type":"thread.started","thread_id":"OLD"}), flush=True)
    print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"T2: pending review of task/T2, resume fix round 2"}}), flush=True)
    print(json.dumps({"type":"turn.completed","usage":{"input_tokens":999999999}}), flush=True)
    sys.exit(0)
assert sys.argv[1:] == ["exec", "--model", model, "--json", "-"]
assert os.environ["JUNKD_FACTORY_WORKER"] == "1" and os.environ["JUNK_DRAWER_RUNTIME"] == "codex"
task = Path(".worktrees/orch/.orch/tasks/T2.md")
third = task.with_name("T3.md")
if Path("scenario").exists():
    assert "$junkd:orch all --base release" in prompt
    outcome = Path("scenario").read_text()
    print(json.dumps({"type":"thread.started","thread_id":"OLD"}), flush=True)
    if outcome == "FAILED":
        print(json.dumps({"type":"turn.failed","error":{"message":"connection failed"}}), flush=True)
        sys.exit(1)
    if outcome == "INVALID":
        task.write_text("---\\nstatus: done\\n---\\n")
        outcome = "REMAINING; resume: /junkd:orch all --base release --skip implement"
    if outcome == "MISSING":
        shutil.rmtree(task.parent.parent)
        outcome = "DRAINED"
    if outcome == "EMPTY":
        for entry in task.parent.glob("*.md"):
            entry.unlink()
        outcome = "DRAINED"
    print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"BACKLOG: "+outcome}}), flush=True)
    print(json.dumps({"type":"turn.completed","usage":{"input_tokens":5}}), flush=True)
    sys.exit(0)
lock = open("live-worker", "a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
if "Factory context rotation" in prompt:
    assert "$junkd:orch all --base release" in prompt
    assert "OLD" in prompt and "in_progress" in prompt and "resume fix round 2" in prompt
    assert task.read_text().splitlines()[1] == "status: in_progress"
    print(json.dumps({"type":"thread.started","thread_id":"NEW"}), flush=True)
    task.write_text("---\\nstatus: done\\n---\\n")
    print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"BACKLOG: REMAINING — 1 (T3); resume: /junkd:orch all --base task/T2 --no-auto-merge --skip ui --with test-plan"}}), flush=True)
    print(json.dumps({"type":"turn.completed","usage":{"input_tokens":999999999}}), flush=True)
    sys.exit(0)
if "status: done" in task.read_text():
    assert "$junkd:orch all --base task/T2 --no-auto-merge --skip ui --with test-plan" in prompt
    assert "status: todo" in third.read_text()
    print(json.dumps({"type":"thread.started","thread_id":"LAST"}), flush=True)
    third.write_text("---\\nstatus: done\\n---\\n")
    print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"BACKLOG: DRAINED"}}), flush=True)
    print(json.dumps({"type":"turn.completed","usage":{"input_tokens":10}}), flush=True)
    sys.exit(0)
assert "$junkd:orch all --base release" in prompt
print(json.dumps({"type":"thread.started","thread_id":"OLD"}), flush=True)
sessions = Path(os.environ["CODEX_HOME"]) / "sessions"
sessions.mkdir(parents=True)
transcript = sessions / "rollout-OLD.jsonl"
def sample(last):
    event = {"type":"event_msg","payload":{"type":"token_count","info":{
        "total_token_usage":{"input_tokens":999999999},
        "last_token_usage":{"input_tokens":last}}}}
    with transcript.open("a") as out:
        print(json.dumps(event), file=out)
transcript.write_text(json.dumps({"type":"session_meta","payload":{"id":"OLD","cwd":str(Path.cwd())}})+"\\n")
sample(20)
subprocess.Popen([sys.executable, "-c",
    "import fcntl,time; from pathlib import Path; lock=open('detached-child','a'); "
    "fcntl.flock(lock,fcntl.LOCK_EX); Path('child-ready').touch(); time.sleep(30)"],
    start_new_session=True)
while not Path("child-ready").exists():
    time.sleep(.05)
Path("started").touch()
time.sleep(2)
task.write_text("---\\nstatus: in_progress\\n---\\n")
sample(300000)
time.sleep(30)
""".replace("OLD", old).replace("NEW", new).replace("LAST", last))
    fake.chmod(0o755)

    host_env = {k: v for k, v in env.items() if k not in (
        "JUNK_DRAWER_RUNTIME", "CLAUDECODE", "KIMI_PLUGIN_ROOT", "OPENCODE", "OPENCODE_PID",
        "ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_LS_ADDRESS",
        "PLUGIN_DATA", "AHANDOFF_AGY_BIN", "PLUGIN_ROOT")}
    host_env.update(HOME=tmp + "/shell-home", JD_DATA=tmp + "/agy")
    env = {**host_env, "CODEX_THREAD_ID": old}

    def ctl(*args, check=True, cwd=project, override=None):
        return subprocess.run([bin_dir / "ahandoff-ctl", *args], cwd=cwd, env=env if override is None else override,
                              capture_output=True, text=True, timeout=15, check=check)

    def state():
        return json.loads(ctl("status").stdout)

    assert json.loads(ctl().stdout)["phase"] == "IDLE"
    assert json.loads(ctl("factory", "status").stdout)["phase"] == "IDLE"
    assert ctl("--base", "release", check=False).returncode
    assert state()["phase"] == "IDLE" and not (project / "started").exists()
    ctl("arm")
    assert ctl("interactive", "status").stdout.strip() == "armed"
    assert state()["interactive"] == {"thread_id": old, "project": str(project), "armed": True}
    ctl("disarm")
    assert not state()["interactive"]["armed"]
    subdir = project / "subdir"
    subdir.mkdir()
    ctl("arm", "--repo", str(subdir))
    assert ctl("interactive", "status", cwd=subdir).stdout.strip() == "armed"
    assert json.loads(ctl("status", "--repo", str(subdir)).stdout)["interactive"] == {
        "thread_id": old, "project": str(subdir), "armed": True}
    ctl("disarm", cwd=subdir)

    # A profile alone and explicit other harness markers must preserve the
    # Antigravity status route rather than starting or inspecting Codex.
    plain = {k: v for k, v in host_env.items() if k != "CODEX_THREAD_ID"}
    agy = {**env, "ANTIGRAVITY_CONVERSATION_ID": "agy-current", "JD_DATA": tmp + "/agy"}
    for other in (plain, agy, {**env, "JUNK_DRAWER_RUNTIME": "agy"},
                  {**env, "JUNK_DRAWER_RUNTIME": "unknown"}):
        assert "supervisor_alive" in json.loads(ctl("status", "--json", override=other).stdout)
    assert json.loads(ctl("status", override={**agy, "JUNK_DRAWER_RUNTIME": "codex"}).stdout)["phase"] == "IDLE"
    assert json.loads(ctl("status", override={**env, "ANTIGRAVITY_CONVERSATION_ID": ""}).stdout)["task"] == "all"
    assert "supervisor_alive" in json.loads(ctl("status", "--json", "--session", "agy-current").stdout)
    assert not (project / "started").exists()

    settings(env, "set", f"factory_model={configured_model}")
    env["EXPECTED_FACTORY_MODEL"] = configured_model
    ctl("start", "--base", "release")
    for _ in range(80):
        if (project / "started").exists() and state().get("used_tokens") == 20:
            break
        time.sleep(.05)
    assert state()["used_tokens"] == 20 and state()["thread_id"] == old
    assert ctl("start", check=False, cwd=checkout).returncode
    for _ in range(200):
        if state()["phase"] in ("DRAINED", "FAILED", "WAITING_HUMAN", "BLOCKED"):
            break
        time.sleep(.05)
    final = state()
    assert final["phase"] == "DRAINED" and final["thread_id"] == last, final
    assert final["handoff_count"] == 1 and final["canonical_checkout"] == str(checkout)
    assert final["base"] == "release" and final["resume_args"] == [
        "--base", "task/T2", "--no-auto-merge", "--skip", "ui", "--with", "test-plan"]
    assert (project / ".orch/tasks/T2.md").read_text().splitlines()[1] == "status: todo"
    assert not final.get("checkpoint")
    with sqlite3.connect(Path(env["CODEX_HOME"]) / "junk-drawer/codex-handoff.sqlite3") as db:
        source, markdown, recipient = db.execute(
            "SELECT source, markdown, recipient FROM checkpoint JOIN receipt USING(id)").fetchone()
    assert source == old and recipient == new and "resume fix round 2" in markdown

    # A report is not sufficient to drain the queue. WAITING stays distinct even
    # with blocked tasks, and renderer/worker failures have their own outcome.
    env.pop("EXPECTED_FACTORY_MODEL")
    task = checkout / ".orch/tasks/T2.md"
    (checkout / ".orch/tasks/T3.md").write_text("---\nstatus: done\n---\n")
    for outcome, task_status, expected in (
        ("DRAINED", "todo", "WAITING_HUMAN"),
        ("WAITING", "blocked", "WAITING_HUMAN"),
        ("BLOCKED", "blocked", "BLOCKED"),
        ("FAILED", "todo", "FAILED"),
        ("INVALID", "todo", "FAILED"),
    ):
        (project / "scenario").write_text(outcome)
        task.write_text(f"---\nstatus: {task_status}\n---\n")
        env["CODEX_HOME"] = tmp + "/case-" + outcome
        ctl("start", "--base", "release", "--foreground", check=False)
        assert state()["phase"] == expected, state()
        if outcome == "WAITING":
            assert state()["worker_report"] == "BACKLOG: WAITING"
            settings(env, "set", f"factory_model={configured_model}")
            env["EXPECTED_FACTORY_MODEL"] = configured_model
            ctl("answer", "Use $(touch unwanted); keep literal", "--foreground")
            env.pop("EXPECTED_FACTORY_MODEL")
            assert state()["phase"] == "DRAINED" and state()["thread_id"] == old
            assert not (project / "unwanted").exists()
        elif expected == "WAITING_HUMAN":
            assert ctl("answer", "not a question", check=False).returncode

    # Previously unfinished IDs and the designated checkout must remain available.
    for entry in (project / ".orch/tasks").glob("*.md"):
        entry.write_text("---\nstatus: done\n---\n")
    for outcome in ("EMPTY", "MISSING"):
        (project / "scenario").write_text(outcome)
        task.write_text("---\nstatus: todo\n---\n")
        env["CODEX_HOME"] = tmp + "/case-" + outcome
        ctl("start", "--base", "release", "--foreground", check=False)
        assert state()["phase"] == "FAILED", state()


# A real Git orchestration worktree without a tracked .orch uses the local store.
# Once .orch is tracked, the same fallback would read stale task files.
with tempfile.TemporaryDirectory() as tmp:
    project = Path(tmp).resolve()
    env = dict(os.environ, PATH=tmp + os.pathsep + os.environ["PATH"], CODEX_HOME=tmp + "/home")
    def git(*args):
        return subprocess.run(["git", *args], cwd=project, env=env, capture_output=True, check=True)

    git("init", "-q")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "base")
    git("worktree", "add", ".worktrees/orch", "-b", "orch/run")
    tasks = project / ".orch/tasks"
    tasks.mkdir(parents=True)
    (project / ".orch/config.md").write_text("---\nbackend: adhoc\ntasks_dir: .orch/tasks\n---\n")
    task = tasks / "T1.md"
    task.write_text("---\nstatus: todo\n---\n")
    fake = project / "codex"
    fake.write_text("""#!/usr/bin/env python3
import json, uuid
from pathlib import Path
print(json.dumps({"type":"thread.started","thread_id":str(uuid.uuid4())}), flush=True)
for task in Path(".orch/tasks").glob("*.md"):
    if "status: todo" in task.read_text():
        task.write_text("---\\nstatus: done\\n---\\n")
print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"BACKLOG: DRAINED"}}), flush=True)
print(json.dumps({"type":"turn.completed","usage":{"input_tokens":5}}), flush=True)
""".replace("OLD", old))
    fake.chmod(0o755)

    def ctl(cmd, *extra):
        return subprocess.run([bin_dir / "ahandoff-ctl", "codex", cmd, *extra], cwd=project, env=env,
                              capture_output=True, text=True, timeout=15)
    assert ctl("start", "--foreground").returncode == 0
    first = json.loads(ctl("status").stdout)
    assert first["phase"] == "DRAINED"
    # A Git subdirectory shares the factory root, while interactive hooks
    # preserve their exact invocation cwd and thread key.
    env["CODEX_THREAD_ID"] = old
    subdir = project / "subdir"
    subdir.mkdir()
    assert ctl("arm", "--repo", str(subdir)).returncode == 0
    subdir_status = json.loads(ctl("status", "--repo", str(subdir)).stdout)
    assert subdir_status["thread_id"] == first["thread_id"]
    assert subdir_status["interactive"] == {"thread_id": old, "project": str(subdir), "armed": True}
    assert ctl("disarm", "--repo", str(subdir)).returncode == 0
    second_task = task.with_name("T2.md")
    second_task.write_text("---\nstatus: todo\n---\n")
    assert ctl("start", "--foreground", "--base", "next-release").returncode == 0
    second = json.loads(ctl("status").stdout)
    assert second["phase"] == "DRAINED" and second["thread_id"] != first["thread_id"]
    assert second["base"] == "next-release" and not second.get("resume_args") and not second.get("checkpoint")
    assert second_task.read_text().splitlines()[1] == "status: done"
    second_task.unlink()
    git("add", ".orch")
    env["CODEX_HOME"] = tmp + "/tracked-home"
    assert ctl("start", "--foreground").returncode
    assert json.loads(ctl("status").stdout)["phase"] == "FAILED"

    # A genuine orch/run sibling with a different queue is stale for a main
    # checkout launch, even though all of the sibling's tasks are done.
    task.write_text("---\nstatus: todo\n---\n")
    git("add", ".orch")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "launch queue")
    sibling = project / ".worktrees/orch"
    (sibling / ".orch/tasks").mkdir(parents=True)
    (sibling / ".orch/config.md").write_text("---\nbackend: adhoc\ntasks_dir: .orch/tasks\n---\n")
    (sibling / ".orch/tasks/OLD-QUEUE.md").write_text("---\nstatus: done\n---\n")
    env["CODEX_HOME"] = tmp + "/stale-home"
    assert ctl("start", "--foreground").returncode == 0
    stale = json.loads(ctl("status").stdout)
    assert stale["phase"] == "DRAINED", stale
    isolated = Path(stale["factory_checkout"])
    assert isolated != sibling and isolated.parent == sibling.parent
    assert stale["worker_cwd"] == stale["canonical_checkout"] == str(isolated)
    assert (isolated / ".orch/tasks/T1.md").read_text().splitlines()[1] == "status: done"
    assert task.read_text().splitlines()[1] == "status: todo"
    assert (sibling / ".orch/tasks/OLD-QUEUE.md").read_text().splitlines()[1] == "status: done"
    assert not (sibling / ".orch/tasks/T1.md").exists()
    # A prior run with the same task ID marked done is still stale when that
    # task was changed/reopened on the launch branch after the prior fork.
    sibling_task = sibling / ".orch/tasks/T1.md"
    sibling_task.write_text("---\nstatus: done\n---\nold task text\n")
    git("-C", str(sibling), "add", ".orch")
    git("-C", str(sibling), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "old queue")
    env["CODEX_HOME"] = tmp + "/reopened-home"
    assert ctl("start", "--foreground").returncode == 0
    reopened = json.loads(ctl("status").stdout)
    assert reopened["phase"] == "DRAINED" and Path(reopened["factory_checkout"]) != sibling
    assert task.read_text().splitlines()[1] == "status: todo"
    assert sibling_task.read_text().endswith("old task text\n")
    env["CODEX_HOME"] = tmp + "/explicit-sibling"
    assert ctl("start", "--foreground", "--repo", str(sibling)).returncode == 0
    assert json.loads(ctl("status").stdout)["phase"] == "DRAINED"


# A percent handoff_threshold is of the worker's real window: each sample reads model_context_window from the transcript
# and recomputes the threshold (50% of 400k = 200k, threshold_window 400000; before the first sample it is of the
# assumed 1M). A later absolute threshold drops the percent fields.
with tempfile.TemporaryDirectory() as tmp:
    project = Path(tmp).resolve()
    checkout = project / ".worktrees/orch"
    for root in (project, checkout):
        tasks = root / ".orch/tasks"
        tasks.mkdir(parents=True)
        (root / ".orch/config.md").write_text("---\nbackend: adhoc\ntasks_dir: .orch/tasks\n---\n")
        (tasks / "T1.md").write_text("---\nstatus: todo\n---\n")
    fake = project / "codex"
    fake.write_text("""#!/usr/bin/env python3
import json, os, sys, time
from pathlib import Path
sys.stdin.read()
if Path("run2").exists():
    print(json.dumps({"type":"thread.started","thread_id":"NEW"}), flush=True)
    Path(".worktrees/orch/.orch/tasks/T1.md").write_text("---\\nstatus: done\\n---\\n")
    print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"BACKLOG: DRAINED"}}), flush=True)
    print(json.dumps({"type":"turn.completed","usage":{"input_tokens":5}}), flush=True)
    sys.exit(0)
print(json.dumps({"type":"thread.started","thread_id":"OLD"}), flush=True)
sessions = Path(os.environ["CODEX_HOME"]) / "sessions"
sessions.mkdir(parents=True, exist_ok=True)
with (sessions / "rollout-OLD.jsonl").open("w") as out:
    print(json.dumps({"type":"session_meta","payload":{"id":"OLD","cwd":str(Path.cwd())}}), file=out)
    print(json.dumps({"type":"event_msg","payload":{"type":"token_count","info":{
        "last_token_usage":{"input_tokens":150000},"model_context_window":400000}}}), file=out)
for _ in range(300):
    if Path("go").exists():
        break
    time.sleep(.05)
print(json.dumps({"type":"turn.failed","error":{"message":"connection failed"}}), flush=True)
sys.exit(1)
""".replace("OLD", old).replace("NEW", new))
    fake.chmod(0o755)
    env = {k: v for k, v in os.environ.items() if k not in (
        "JUNK_DRAWER_RUNTIME", "CLAUDECODE", "KIMI_PLUGIN_ROOT", "OPENCODE", "OPENCODE_PID",
        "ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_LS_ADDRESS",
        "PLUGIN_DATA", "AHANDOFF_AGY_BIN", "PLUGIN_ROOT")}
    env.update(PATH=tmp + os.pathsep + os.environ["PATH"], CODEX_HOME=tmp + "/home", HOME=tmp + "/shell-home",
               JD_DATA=tmp + "/agy", CODEX_THREAD_ID=old)

    def ctl(cmd, *extra, check=True):
        return subprocess.run([bin_dir / "ahandoff-ctl", "codex", cmd, *extra], cwd=project, env=env,
                              capture_output=True, text=True, timeout=15, check=check)

    def state():
        return json.loads(ctl("status").stdout)

    settings(env, "set", "handoff_threshold", "50")
    ctl("start")
    for _ in range(100):
        if state().get("used_tokens") == 150000:
            break
        time.sleep(.05)
    live = state()
    assert live["threshold"] == 200000 and live["threshold_window"] == 400000 and live["threshold_percent"] == 50, live
    (project / "go").touch()
    for _ in range(200):
        if state()["phase"] != "RUNNING":
            break
        time.sleep(.05)
    assert state()["phase"] == "FAILED", state()
    settings(env, "set", "handoff_threshold", "300")
    (project / "run2").touch()
    assert ctl("resume", "--foreground").returncode == 0
    final = state()
    assert final["phase"] == "DRAINED" and final["threshold"] == 300000, final
    assert "threshold_percent" not in final and "threshold_window" not in final, final
