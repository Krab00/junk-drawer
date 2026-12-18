"""Exercise the published Codex hook in a throwaway local hello-world project."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import re
import shlex
from pathlib import Path
import subprocess
import tempfile
import threading


class Model(BaseHTTPRequestHandler):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(request)
        n = len(self.server.requests)
        item = self.next_item(request)
        events = [
            {"type": "response.created", "response": {"id": str(n)}},
            {"type": "response.output_item.done", "item": item},
            {"type": "response.completed", "response": {"id": str(n), "usage": {
                "input_tokens": 0, "input_tokens_details": None, "output_tokens": 0,
                "output_tokens_details": None, "total_tokens": 0}}},
        ]
        body = "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


    def next_item(self, request):
        def call(name, call_id, arguments, namespace=None):
            item = {"type": "function_call", "call_id": call_id, "name": name,
                    "arguments": json.dumps(arguments)}
            if namespace:
                item["namespace"] = namespace
            return item

        messages = request["input"]
        outputs = {item.get("call_id") for item in messages
                   if item["type"] in ("function_call_output", "custom_tool_call_output")}
        user_messages = [message for message in messages if message.get("role") == "user"]
        latest_prompt = json.dumps(user_messages[-1]) if user_messages else ""
        if request.get("client_metadata", {}).get("x-openai-subagent") == "collab_spawn":
            if "child-read" not in outputs:
                return call("exec_command", "child-read", {"cmd": "cat hello.txt"})
        elif "Check again" in latest_prompt:
            if "second-shell" not in outputs:
                return call("exec_command", "second-shell", {"cmd": "touch second-turn.txt"})
        elif "Session helpers" in latest_prompt:
            for call_id, command in self.server.session_commands.items():
                if call_id not in outputs:
                    return call("exec_command", call_id, {"cmd": command})
        elif "Load checkpoint" in latest_prompt:
            if "load-checkpoint" not in outputs:
                return call("exec_command", "load-checkpoint", {"cmd": self.server.load_command})
        else:
            if "root-read" not in outputs:
                return call("exec_command", "root-read", {"cmd": "cat hello.txt"})
            if "root-patch" not in outputs:
                return {"type": "custom_tool_call", "call_id": "root-patch", "name": "apply_patch",
                        "input": "*** Begin Patch\n*** Add File: greeting.txt\n+hello world\n*** End Patch"}
            if "Ordinary trusted prompt" in latest_prompt:
                if "root-spawn" not in outputs:
                    return call("spawn_agent", "root-spawn", {
                        "message": "fixture-child-read", "task_name": "fixture_child", "fork_turns": "none",
                    }, "collaboration")
                if "root-wait" not in outputs:
                    return call("wait_agent", "root-wait", {"timeout_ms": 10000}, "collaboration")
        return {"type": "message", "role": "assistant", "id": "done",
                "content": [{"type": "output_text", "text": "Done"}]}


def review(project, env, trust):
    proc = subprocess.Popen(["codex", "app-server", "--stdio"], cwd=project, env=env,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    req_id = 0

    def rpc(method, **params):
        nonlocal req_id
        req_id += 1
        print(json.dumps({"id": req_id, "method": method, "params": params}), file=proc.stdin, flush=True)
        for line in proc.stdout:
            reply = json.loads(line)
            if reply.get("id") == req_id:
                return reply["result"]
        raise RuntimeError(f"server exited during {method}")

    def hooks():
        result = rpc("hooks/list", cwds=[str(project)])
        return [h for h in result["data"][0]["hooks"] if "orch-codex-hook" in h["command"]]

    try:
        rpc("initialize", clientInfo={"name": "junkd-orch-test", "version": "1"},
            capabilities={"experimentalApi": True})
        selected = hooks()
        assert [h["eventName"] for h in selected] == ["preToolUse"]
        assert all(h["trustStatus"] == "untrusted" for h in selected)
        if trust:
            # This is the test client's explicit native review action in the throwaway home only.
            reviewed = {h["key"]: {"trusted_hash": h["currentHash"]} for h in selected}
            rpc("config/batchWrite", edits=[{"keyPath": "hooks.state", "value": reviewed,
                                            "mergeStrategy": "upsert"}], reloadUserConfig=True)
            assert all(h["trustStatus"] == "trusted" for h in hooks())
    finally:
        proc.terminate()
        proc.wait(timeout=10)


def check(base, model):
    home = base / "home"
    codex = base / "codex (cache) & 東京"
    project = base / "client (archive) R&D 東京"
    for directory in (home, codex, project):
        directory.mkdir()
    env = {"HOME": str(home), "CODEX_HOME": str(codex), "PATH": os.environ["PATH"]}
    config = codex / "config.toml"
    # The fixed offline fixture uses a throwaway project. CI may have no functional OS sandbox.
    config.write_text(
        'approval_policy="never"\nsandbox_mode="danger-full-access"\n'
        'model_provider="fixture"\nmodel="gpt-6.2-astra"\n'
        '[features]\nmulti_agent_v2=true\n'
        '[model_providers.fixture]\nname="offline"\n'
        f'base_url="http://127.0.0.1:{model.server_port}/v1"\n'
        'wire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n'
    )
    repo = Path(__file__).resolve().parents[1]
    for args in (["marketplace", "add", str(repo)], ["add", "junkd@junk-drawer"]):
        subprocess.run(["codex", "plugin", *args], cwd=project, env=env, check=True,
                       stdout=subprocess.PIPE, timeout=30)
    path = project / "hello.txt"
    path.write_text("hello world\n")
    greeting = project / "greeting.txt"
    deny_reason = "Command blocked by PreToolUse hook: orch: delegate implementation"

    def run(*args):
        process = subprocess.run(
            ["codex", "exec", *args], cwd=project, env=env, stdin=subprocess.DEVNULL,
            capture_output=True, text=True, timeout=30
        )
        assert process.returncode == 0, (process.stdout, process.stderr)
        return [json.loads(line) for line in process.stdout.splitlines()]

    def output(call_id):
        # Codex repeats history on each request. The latest one carrying this output is sufficient.
        for request in reversed(model.requests):
            for item in request["input"]:
                if item.get("call_id") == call_id and item["type"] in (
                    "function_call_output", "custom_tool_call_output"
                ):
                    return item["output"]
        raise AssertionError(f"Missing native result for {call_id}")

    review(project, env, trust=False)
    before = config.read_bytes()
    run("--skip-git-repo-check", "--json", "Ordinary untrusted prompt")
    assert "hello world" in output("root-read")
    assert greeting.read_text() == "hello world\n"
    assert config.read_bytes() == before

    review(project, env, trust=True)
    before = config.read_bytes()
    greeting.unlink()
    model.requests.clear()
    [thread] = [item["thread_id"] for item in run("--skip-git-repo-check", "--json", "Ordinary trusted prompt")
                if item["type"] == "thread.started"]
    assert deny_reason in output("root-read")
    assert deny_reason in output("root-patch")
    assert not greeting.exists()
    assert json.loads(output("root-spawn"))["task_name"] == "/root/fixture_child"
    assert "hello world" in output("child-read")
    assert json.loads(output("root-wait"))["timed_out"] is False

    run("resume", "--skip-git-repo-check", "--json", thread, "Check again")
    assert deny_reason in output("second-shell")
    assert not (project / "second-turn.txt").exists()
    assert config.read_bytes() == before

    [bundle] = (codex / "plugins/cache/junk-drawer/junkd").iterdir()
    skills = bundle / "skills"
    controller = " ".join(shlex.quote(str(arg)) for arg in (
        skills / "ahandoff/bin/ahandoff-ctl", "--repo", project,
    ))
    checkpoint = shlex.quote(str(skills / "ahandoff/bin/codex-handoff"))
    context = shlex.quote(str(skills / "ctx-tokens/bin/ctx-tokens"))
    settings = shlex.quote(str(skills / "junkd/bin/junkd-cfg"))
    model.session_commands = {
        "arm": f"{controller} arm",
        "armed-status": f"{controller} interactive status",
        "usage": f"{context} --codex --json",
        "save-checkpoint": f"{checkpoint} save <<'JUNKD_CHECKPOINT'\n# Checkpoint $literal\nJUNKD_CHECKPOINT",
        "factory-start": f"{controller} start",
        "chained-status": f"{controller} status; touch chained.txt",
        "disarm": f"{controller} disarm",
        "disarmed-status": f"{controller} interactive status",
        "settings-get": f"{settings} --codex get orch_guard",
    }
    run("resume", "--skip-git-repo-check", "--json", thread, "Session helpers")
    assert re.search(r"^armed$", output("arm"), re.M)
    assert re.search(r"^armed$", output("armed-status"), re.M)
    assert '"context_tokens":' in output("usage"), output("usage")
    assert deny_reason in output("factory-start")
    assert deny_reason in output("chained-status")
    assert not (project / "chained.txt").exists()
    assert re.search(r"^disarmed$", output("disarm"), re.M)
    assert re.search(r"^disarmed$", output("disarmed-status"), re.M)
    assert re.search(r"^fable$", output("settings-get"), re.M)

    saved = re.search(r"^ah-[a-f0-9]{32}$", output("save-checkpoint"), re.M)
    assert saved, output("save-checkpoint")
    loader = shlex.quote(str(skills / "handon/bin/handoff-load"))
    model.load_command = f"{loader} {saved[0]}"
    run("--skip-git-repo-check", "--json", "Load checkpoint")
    assert "# Checkpoint $literal" in output("load-checkpoint"), output("load-checkpoint")

    model.session_commands = {
        "disable-guard": f"{settings} --codex set orch_guard=off",
        "read-after-off": "cat hello.txt",
    }
    run("--skip-git-repo-check", "--json", "Session helpers opt out")
    assert "hello world" in output("read-after-off")
    assert config.read_bytes() == before


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp, HTTPServer(("127.0.0.1", 0), Model) as server:
        server.requests = []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            check(Path(temp).resolve(), server)
        finally:
            server.shutdown()
            thread.join(timeout=10)
    print("Native Codex guard passed trust, root denial across turns, child delegation, and session helper checks")
