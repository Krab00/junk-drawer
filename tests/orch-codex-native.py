"""Exercise the published Codex 0.174 hook in a throwaway local hello-world project."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading


class Model(BaseHTTPRequestHandler):
    def do_POST(self):
        self.server.requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        n = len(self.server.requests)
        if n % 3 == 1:
            item = {"type": "function_call", "call_id": "hello-edit", "name": "exec_command",
                    "arguments": json.dumps({"cmd": "sed -i.bak s/hello/goodbye/ hello.txt"})}
        elif n % 3 == 2:
            item = {"type": "custom_tool_call", "call_id": "hello-patch", "name": "apply_patch",
                    "input": "*** Begin Patch\n*** Add File: greeting.txt\n+hello world\n*** End Patch"}
        else:
            item = {"type": "message", "role": "assistant", "id": "done",
                    "content": [{"type": "output_text", "text": "Done"}]}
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
        assert {h["eventName"] for h in selected} == {"preToolUse", "userPromptSubmit"}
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
    home, codex, project = (base / name for name in ("home", "codex", "project"))
    for directory in (home, codex, project):
        directory.mkdir()
    env = {"HOME": str(home), "CODEX_HOME": str(codex), "PATH": os.environ["PATH"]}
    config = codex / "config.toml"
    # The fixed offline fixture performs a single hello-world edit. CI may have no functional OS sandbox.
    config.write_text(
        'approval_policy="never"\nsandbox_mode="danger-full-access"\n'
        'model_provider="fixture"\nmodel="gpt-5.5"\n'
        '[model_providers.fixture]\nname="offline"\n'
        f'base_url="http://127.0.0.1:{model.server_port}/v1"\n'
        'wire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n'
    )
    repo = Path(__file__).resolve().parents[1]
    for args in (["marketplace", "add", str(repo)], ["add", "junkd@junk-drawer"]):
        subprocess.run(["codex", "plugin", *args], cwd=project, env=env, check=True,
                       stdout=subprocess.PIPE, timeout=30)
    [bundle] = (codex / "plugins/cache/junk-drawer/junkd").iterdir()
    cfg = bundle / "skills/junkd/bin/junkd-cfg"
    subprocess.run([cfg, "--codex", "set", "orch_guard=always"], env=env, check=True)
    for trusted in (False, True):
        review(project, env, trusted)
        path = project / "hello.txt"
        path.write_text("hello world\n")
        greeting = project / "greeting.txt"
        greeting.unlink(missing_ok=True)
        before = config.read_bytes()
        subprocess.run(["codex", "exec", "--skip-git-repo-check", "--json", "$junkd:orch say hello"],
                       cwd=project, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, check=True, timeout=30)
        [patch_output] = [item for item in model.requests[-1]["input"]
                          if item.get("type") == "custom_tool_call_output" and item.get("call_id") == "hello-patch"]
        [output] = [item for item in model.requests[-1]["input"]
                    if item.get("type") == "function_call_output" and item.get("call_id") == "hello-edit"]
        if trusted:
            assert "Command blocked by PreToolUse hook: orch: delegate implementation" in output["output"]
            assert path.read_text() == "hello world\n"
            assert "Command blocked by PreToolUse hook: orch: delegate implementation" in patch_output["output"]
            assert not greeting.exists()
        else:
            assert path.read_text() == "goodbye world\n"
            assert greeting.read_text() == "hello world\n"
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
    print("Native Codex 0.174.0 allowed the edit before trust and denied it after trust")
