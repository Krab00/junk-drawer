"""Codex 0.174.0 integration probe. All config and model traffic are local fixtures."""
import json
import os
from pathlib import Path
import subprocess
import tempfile


def dispatch(server, request_id, method, params):
    print(json.dumps({"id": request_id, "method": method, "params": params}),
          file=server.stdin, flush=True)
    for line in server.stdout:
        message = json.loads(line)
        if message.get("id") == request_id:
            return message["result"]
    raise RuntimeError(f"server exited during {method}")


def check_settings_package(project, env):
    codex = Path(env["CODEX_HOME"])
    [bundle] = (codex / "plugins/cache/junk-drawer/junkd").iterdir()
    junkd = bundle / "skills/junkd/bin"
    state = bundle / "skills/task-draft/bin/task-draft-state"
    agy = codex.parent / "agy"
    agy.mkdir()
    (agy / "settings.json").write_text('{"egm_enabled":true,"egm_answers":"auto"}')
    egm = codex.parent / "egm"
    (egm / "skills/egm-draft").mkdir(parents=True)
    (egm / "skills/egm-draft/SKILL.md").touch()
    conflicting = {**env, "JD_HOST": "agy", "JD_DATA": str(agy), "EGM_ROOT": str(egm)}

    def run(*args):
        return subprocess.check_output(args, cwd=project, env=conflicting, text=True, timeout=10)

    assert run(state, "settings", "--host", "codex") == (
        "enabled=false\nmodels=false\nanswers=manual\nhost=codex\n"
    )
    run(junkd / "junkd-cfg", "--codex", "set", "egm_enabled=true")
    assert run(state, "settings", "--host", "codex") == (
        "enabled=true\nmodels=false\nanswers=manual\nhost=codex\n"
    )
    assert run(state, "egm", "--host", "codex") == f"egm: installed\nroot={egm}\n"
    assert run(state, "models", "--host", "codex") == ""
    out = run(junkd / "junkd-doctor", "--codex")
    assert "junkd plugin hooks listed in working-directory inventory" in out
    assert "untrusted:" in out
    assert "unknown" not in out
    assert (agy / "settings.json").read_text() == '{"egm_enabled":true,"egm_answers":"auto"}'


def check(project, env):
    proc = subprocess.Popen(["codex", "app-server", "--stdio"], cwd=project, env=env,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        rpc_id = 0

        def rpc(method, **params):
            nonlocal rpc_id
            rpc_id += 1
            return dispatch(proc, rpc_id, method, params)

        rpc("initialize", clientInfo={"name": "junkd-test", "version": "1"},
            capabilities={"experimentalApi": True})
        config = Path(env["CODEX_HOME"]) / "config.toml"
        for trusted in (False, True):
            hooks = rpc("hooks/list", cwds=[str(project)])["data"][0]["hooks"]
            selected = [h for h in hooks if "codex-handoff" in h["command"]]
            assert {h["eventName"] for h in selected} == {"userPromptSubmit", "preCompact"}
            assert all(h["trustStatus"] == ("trusted" if trusted else "untrusted") for h in selected)
            before = config.read_bytes()
            thread = rpc("thread/start", cwd=str(project))
            assert thread["approvalPolicy"] == "on-request"
            assert thread["sandbox"] == {"type": "readOnly", "networkAccess": False}
            tid = thread["thread"]["id"]
            plugin = Path(selected[0]["sourcePath"]).parents[1]
            subprocess.run([plugin / "skills/ahandoff/bin/codex-handoff", "arm"], check=True,
                           cwd=project, env={**env, "CODEX_THREAD_ID": tid}, stdout=subprocess.PIPE)
            rpc("thread/compact/start", threadId=tid)
            completed = []
            for line in proc.stdout:
                message = json.loads(line)
                if message.get("method") == "hook/completed":
                    completed.append(message["params"]["run"])
                if message.get("method") == "turn/completed":
                    break
            else:
                raise RuntimeError("no compaction result")
            if trusted:
                run, = completed
                assert run["eventName"] == "preCompact" and run["status"] == "completed"
                assert "$junkd:handoff checkpoint" in run["entries"][0]["text"]
            else:
                assert not completed
            assert config.read_bytes() == before
            if not trusted:
                # The test client performs the native review action only in this throwaway home.
                reviewed = {h["key"]: {"trusted_hash": h["currentHash"]} for h in selected}
                rpc("config/batchWrite", edits=[{"keyPath": "hooks.state", "value": reviewed,
                                                "mergeStrategy": "upsert"}], reloadUserConfig=True)
    finally:
        proc.terminate()
        proc.wait(timeout=10)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp).resolve()
        home, codex, project = (base / name for name in ("home", "codex", "project"))
        for directory in (home, codex, project):
            directory.mkdir()
        env = {"HOME": str(home), "CODEX_HOME": str(codex), "PATH": os.environ["PATH"]}
        (codex / "config.toml").write_text(
            'approval_policy="on-request"\nsandbox_mode="read-only"\n'
            'model_provider="fixture"\nmodel="gpt-5.3-codex"\n'
            '[model_providers.fixture]\nname="offline"\nbase_url="http://127.0.0.1:1/v1"\n'
            'wire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n')
        repo = Path(__file__).resolve().parents[1]
        for args in (["marketplace", "add", str(repo)], ["add", "junkd@junk-drawer"]):
            subprocess.run(["codex", "plugin", *args], env=env, cwd=project,
                           check=True, stdout=subprocess.PIPE, timeout=30)
        check_settings_package(project, env)
        check(project, env)
        print("Native Codex 0.174.0 withheld the untrusted hook and dispatched the approved hook")
