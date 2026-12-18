"""Tests for the session-status plugin."""

import importlib.util
import json
import os
import re
import stat
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


materials = _load("session_status_materials", ROOT / "materials.py")
plugin = _load("session_status_plugin_init", ROOT / "__init__.py")
api = _load("session_status_plugin_api", ROOT / "dashboard" / "plugin_api.py")


@pytest.fixture
def store(tmp_path):
    return materials.MaterialStore(tmp_path / "data")


@pytest.fixture
def client(store, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    monkeypatch.setattr(materials, "_default_store", store)
    app = FastAPI()
    app.include_router(api.router, prefix="/api/plugins/session-status")
    return TestClient(app)


def run(tool, args, result=None):
    return materials.extract_materials(tool, args, result, now=100.0)


# ── manifests ──────────────────────────────────────────────────────────────


def test_plugin_yaml():
    yaml = pytest.importorskip("hermes_yaml")
    data = yaml.safe_load((ROOT / "plugin.yaml").read_text())
    assert data["name"] == "session-status"
    assert data["version"] == "0.2.0"
    assert data["author"] == "Yashan Xiang (@wywxys)"
    assert data["license"] == "MIT"
    assert data["requires_hermes"] == ">=1.0.0"
    assert data["provides_tools"] == []
    assert data["requires_env"] == []
    assert data["provides_hooks"] == ["on_session_start", "post_tool_call"]
    desc = " ".join(data["description"].split())
    for phrase in ("file paths", "URLs", "search queries", "skill names", "shell commands",
                   "tool call counts", "$HERMES_HOME/plugin-data/session-status/",
                   "no network calls", "no API keys"):
        assert phrase in desc


def test_dashboard_manifest():
    data = json.loads((ROOT / "dashboard" / "manifest.json").read_text())
    assert data == {"name": "session-status", "api": "plugin_api.py"}
    assert (ROOT / "dashboard" / data["api"]).is_file()


# ── extraction ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize("tool,action", [
    ("read_file", "read"), ("write_file", "created"), ("patch", "edited"), ("search_files", "searched"),
])
def test_file_actions(tool, action):
    rec = run(tool, {"path": "/a/b/c.py"})
    (f,) = rec["files"]
    assert f["path"] == "/a/b/c.py" and f["name"] == "c.py"
    assert f["actions"] == [action] and f["count"] == 1 and f["last_seen"] == 100.0


def test_file_windows_and_merge_across_slashes():
    rec = materials.empty_record()
    materials.apply_tool_call(rec, "read_file", {"path": "C:\\proj\\src\\app.py"}, now=1)
    materials.apply_tool_call(rec, "patch", {"path": "C:/proj/src/app.py"}, now=2)
    assert len(rec["files"]) == 1
    f = rec["files"][0]
    assert f["name"] == "app.py" and f["count"] == 2 and f["last_seen"] == 2
    assert f["actions"] == ["edited", "read"]


def test_file_rejects_non_local_and_dot_search():
    assert run("read_file", {"path": "javascript:alert(1)"})["files"] == []
    assert run("read_file", {"path": "https://x.test/a"})["files"] == []
    assert run("search_files", {"path": "."})["files"] == []
    assert run("search_files", {"path": "src"})["files"][0]["actions"] == ["searched"]


def test_media_lines_and_urls():
    result = "done\nMEDIA:/tmp/out/chart.png\nsee https://cdn.example.com/a/report.pdf?x=1 ok"
    rec = run("terminal", {"command": "make"}, result)
    by_path = {m["path"]: m for m in rec["media"]}
    assert by_path["/tmp/out/chart.png"]["remote"] is False
    assert by_path["/tmp/out/chart.png"]["name"] == "chart.png"
    assert by_path["https://cdn.example.com/a/report.pdf?x=1"]["remote"] is True
    assert by_path["https://cdn.example.com/a/report.pdf?x=1"]["name"] == "report.pdf"


def test_media_in_json_result_and_rejects_bad_schemes():
    result = json.dumps({"out": "MEDIA:javascript:alert(1)", "more": "MEDIA:data:text/html,x",
                         "f": "MEDIA:file:///tmp/x.mp3", "ok": "MEDIA:C:\\out\\a.png"})
    rec = run("x_tool", {}, result)
    paths = {m["path"]: m["remote"] for m in rec["media"]}
    assert paths == {"file:///tmp/x.mp3": False, "C:\\out\\a.png": False}


def test_vision_analyze_image():
    rec = run("vision_analyze", {"image_url": "`https://i.example.com/p.png`"})
    assert rec["media"][0]["remote"] is True and rec["media"][0]["kind"] == "image"
    assert run("vision_analyze", {"image_url": "javascript:alert(1)"})["media"] == []


def test_web_search_and_urls():
    rec = run("web_search", {"query": "  hermes   plugin\n docs "})
    assert rec["web"][0]["kind"] == "search" and rec["web"][0]["value"] == "hermes plugin docs"
    rec = run("web_extract", {"urls": ["https://a.test/x/y", "http://b.test/", "ftp://c.test/z"]})
    assert {w["value"] for w in rec["web"]} == {"https://a.test/x/y", "http://b.test/"}
    labels = {w["host"]: w["label"] for w in rec["web"]}
    assert labels == {"a.test": "a.test/x/y", "b.test": "b.test"}
    assert run("browser_navigate", {"url": "https://n.test/p"})["web"][0]["host"] == "n.test"


@pytest.mark.parametrize("bad", [
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>1</script>",
    "file:///etc/passwd", "vbscript:x", "//evil.test", "https://", "not a url", "",
])
def test_web_rejects_unsafe_urls(bad):
    assert run("web_extract", {"urls": [bad], "url": bad})["web"] == []
    assert run("browser_navigate", {"url": bad})["web"] == []


def test_skills():
    rec = materials.empty_record()
    materials.apply_tool_call(rec, "skill_view", {"name": "Docx"}, now=1)
    materials.apply_tool_call(rec, "skill_view", {"name": "docx"}, now=2)
    materials.apply_tool_call(rec, "skill_manage", {"operations": [{"name": "a"}, {"name": "b"}]}, now=3)
    got = {(s["name"], s["action"]): s["count"] for s in rec["skills"]}
    assert got == {("Docx", "viewed"): 2, ("a", "managed"): 1, ("b", "managed"): 1}


def test_shell_bounded_and_status():
    long_cmd = "echo " + "x" * 900
    rec = run("terminal", {"command": long_cmd, "env": {"TOKEN": "secret"}},
              json.dumps({"exit_code": 2, "status": "error"}))
    (s,) = rec["shell"]
    assert len(s["raw_command"]) == 500 and s["command"].endswith("…") and len(s["command"]) <= 160
    assert s["exit_code"] == 2 and s["status"] == "error" and s["error"] is True
    assert "secret" not in json.dumps(rec) and "TOKEN" not in json.dumps(rec)
    assert rec["failed_tool_calls"] == 1


def test_shell_ignores_empty_command():
    assert run("terminal", {"command": "  "})["shell"] == []


def test_tool_counts_and_wrapper():
    rec = materials.empty_record()
    for _ in range(3):
        materials.apply_tool_call(rec, "read_file", {"path": "/a"}, now=1)
    materials.apply_tool_call(rec, "tool_call", {"calls": [
        {"name": "web_search", "arguments": {"query": "q"}},
        {"name": "terminal", "arguments": json.dumps({"command": "ls"})},
    ]}, now=2)
    assert rec["total_tool_calls"] == 5
    assert rec["tools"]["read_file"]["calls"] == 3
    assert "tool_call" not in rec["tools"]
    assert rec["web"][0]["value"] == "q" and rec["shell"][0]["raw_command"] == "ls"


def test_args_as_json_string_and_garbage():
    assert run("read_file", json.dumps({"path": "/z.txt"}))["files"][0]["name"] == "z.txt"
    for junk in (None, "", "not json", "[1]", 5):
        assert run("read_file", junk)["files"] == []
    assert run("", {})["total_tool_calls"] == 0


def test_item_cap_per_category():
    rec = materials.empty_record()
    for i in range(materials.MAX_ITEMS + 30):
        materials.apply_tool_call(rec, "read_file", {"path": f"/f/{i}"}, now=float(i))
    assert len(rec["files"]) == materials.MAX_ITEMS
    assert {f["path"] for f in rec["files"]} >= {f"/f/{materials.MAX_ITEMS + 29}"}


def test_payload_has_no_internal_key_and_sorted():
    rec = materials.empty_record()
    materials.apply_tool_call(rec, "read_file", {"path": "/old"}, now=1)
    materials.apply_tool_call(rec, "read_file", {"path": "/new"}, now=9)
    payload = materials.to_payload(rec)
    assert [f["path"] for f in payload["files"]] == ["/new", "/old"]
    assert all("key" not in f for f in payload["files"])
    assert payload["tools"] == [{"name": "read_file", "calls": 2, "errors": 0}]


# ── storage ────────────────────────────────────────────────────────────────


def test_filename_is_hashed_and_traversal_safe(store):
    import hashlib

    sid = "../../etc/passwd"
    name = materials.session_filename(sid)
    assert name == hashlib.sha256(sid.encode()).hexdigest()[:24] + ".json"
    store.record_tool_call(sid, "read_file", {"path": "/a"})
    assert store.path_for(sid).parent == store.root
    assert [p.name for p in store.root.iterdir()] == [name]


@pytest.mark.skipif(os.name == "nt", reason="POSIX modes")
def test_file_mode_0600_and_no_temp_leftovers(store):
    store.record_tool_call("s", "read_file", {"path": "/a"})
    path = store.path_for("s")
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert [p.name for p in store.root.iterdir()] == [path.name]


def test_store_roundtrip_and_turns(store):
    store.record_session_start("s")
    store.record_tool_call("s", "web_search", {"query": "hi"})
    store.record_tool_call("s", "web_search", {"query": "hi"})
    payload = store.load("s")
    assert payload["turns"] == 1 and payload["total_tool_calls"] == 2
    assert payload["web"][0]["count"] == 2


def test_corrupt_file_reads_as_empty(store):
    store.record_tool_call("s", "read_file", {"path": "/a"})
    store.path_for("s").write_text("{nope")
    assert store.load("s")["files"] == []
    store.record_tool_call("s", "read_file", {"path": "/b"})
    assert store.load("s")["files"][0]["path"] == "/b"


def test_session_pruning_oldest_first(tmp_path):
    store = materials.MaterialStore(tmp_path, max_sessions=3)
    for i in range(5):
        store.record_tool_call(f"s{i}", "read_file", {"path": "/a"})
        os.utime(store.path_for(f"s{i}"), (1000 + i, 1000 + i))
    store.record_tool_call("s5", "read_file", {"path": "/a"})
    remaining = {p.name for p in tmp_path.glob("*.json")}
    assert len(remaining) == 3
    assert materials.session_filename("s5") in remaining
    assert materials.session_filename("s0") not in remaining


def test_default_store_uses_plugin_data_dir(monkeypatch, tmp_path):
    import types

    seen = []
    mod = types.ModuleType("plugins.plugin_storage")
    mod.plugin_data_dir = lambda name: seen.append(name) or tmp_path
    monkeypatch.setitem(sys.modules, "plugins.plugin_storage", mod)
    monkeypatch.setitem(sys.modules, "plugins", types.ModuleType("plugins"))
    sys.modules["plugins"].plugin_storage = mod
    assert materials.MaterialStore().root == tmp_path
    assert seen == ["session-status"]


def test_merge_of_two_ids(store):
    store.record_tool_call("live", "read_file", {"path": "/a"})
    store.record_tool_call("stored", "read_file", {"path": "/a"})
    store.record_tool_call("stored", "patch", {"path": "/a"})
    payload = store.load("live", "stored", "")
    (f,) = payload["files"]
    assert f["count"] == 3 and f["actions"] == ["edited", "read"]
    assert payload["total_tool_calls"] == 3


def test_threaded_writes(store):
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(8) as pool:
        list(pool.map(lambda _: store.record_tool_call("s", "read_file", {"path": "/a"}), range(40)))
    assert store.load("s")["total_tool_calls"] == 40


# ── hooks ──────────────────────────────────────────────────────────────────


class Ctx:
    def __init__(self):
        self.hooks = {}

    def register_hook(self, name, fn):
        self.hooks[name] = fn


def test_register_matches_provides_hooks():
    yaml = pytest.importorskip("hermes_yaml")
    declared = yaml.safe_load((ROOT / "plugin.yaml").read_text())["provides_hooks"]
    ctx = Ctx()
    plugin.register(ctx)
    assert sorted(ctx.hooks) == sorted(declared)


def test_hooks_record_with_session_or_task_id(store, monkeypatch):
    monkeypatch.setattr(plugin.materials, "_default_store", store)
    ctx = Ctx()
    plugin.register(ctx)
    ctx.hooks["on_session_start"](session_id="a")
    ctx.hooks["post_tool_call"](tool_name="read_file", args={"path": "/x"}, result="", session_id="a")
    ctx.hooks["post_tool_call"](tool_name="read_file", args={"path": "/y"}, result="", task_id="b")
    assert store.load("a")["turns"] == 1 and store.load("a")["files"][0]["path"] == "/x"
    assert store.load("b")["files"][0]["path"] == "/y"


def test_hooks_never_raise(monkeypatch):
    class Boom:
        def record_tool_call(self, *a, **k):
            raise RuntimeError("x")

        record_session_start = record_tool_call

    monkeypatch.setattr(plugin.materials, "_default_store", Boom())
    ctx = Ctx()
    plugin.register(ctx)
    ctx.hooks["on_session_start"](session_id="a")
    ctx.hooks["post_tool_call"](tool_name="t", args={}, result=None, session_id="a")
    ctx.hooks["post_tool_call"]()
    ctx.hooks["post_tool_call"](tool_name=None, args=object(), session_id=5)


# ── dashboard API ──────────────────────────────────────────────────────────


def test_api_router_exports():
    from fastapi import APIRouter

    assert isinstance(api.router, APIRouter)


def test_api_health(client):
    r = client.get("/api/plugins/session-status/health")
    assert r.status_code == 200
    assert r.json() == {"ok": True, "plugin": "session-status", "version": "0.2.0"}


def test_api_materials_empty(client):
    r = client.get("/api/plugins/session-status/materials")
    assert r.status_code == 200
    body = r.json()
    for key in ("files", "media", "web", "skills", "shell", "tools"):
        assert body[key] == []
    assert body["total_tool_calls"] == 0


def test_api_materials_get_and_fallback(client, store):
    store.record_tool_call("stored-1", "read_file", {"path": "/a.py"})
    only_stored = client.get("/api/plugins/session-status/materials",
                             params={"session_id": "live-1", "stored_session_id": "stored-1"}).json()
    assert only_stored["files"][0]["path"] == "/a.py"
    store.record_tool_call("live-1", "web_search", {"query": "q"})
    both = client.get("/api/plugins/session-status/materials",
                      params={"session_id": "live-1", "stored_session_id": "stored-1"}).json()
    assert both["total_tool_calls"] == 2 and both["web"] and both["files"]


def test_api_delete(client, store):
    store.record_tool_call("s", "read_file", {"path": "/a"})
    r = client.delete("/api/plugins/session-status/materials", params={"session_id": "s"})
    assert r.status_code == 200 and r.json()["cleared"] is True
    assert client.get("/api/plugins/session-status/materials", params={"session_id": "s"}).json()["files"] == []
    again = client.delete("/api/plugins/session-status/materials", params={"session_id": "s"})
    assert again.json()["cleared"] is False
    assert client.delete("/api/plugins/session-status/materials").status_code == 422


@pytest.mark.parametrize("sid", ["../../x", "..\\..\\x", "/etc/passwd", "a/../../b", "%2e%2e%2f"])
def test_api_path_traversal_ids(client, store, sid):
    marker = store.root.parent / "outside.json"
    marker.write_text("keep")
    store.record_tool_call(sid, "read_file", {"path": "/a"})
    got = client.get("/api/plugins/session-status/materials", params={"session_id": sid}).json()
    assert got["files"][0]["path"] == "/a"
    assert client.delete("/api/plugins/session-status/materials", params={"session_id": sid}).json()["cleared"]
    assert marker.read_text() == "keep"
    assert all(re.fullmatch(r"[0-9a-f]{24}\.json", p.name) for p in store.root.iterdir())


def test_api_rejects_oversized_ids(client):
    r = client.get("/api/plugins/session-status/materials", params={"session_id": "x" * 600})
    assert r.status_code == 422


def test_api_delete_only_clears_requested_session(client, store):
    store.record_tool_call("a", "read_file", {"path": "/a"})
    store.record_tool_call("b", "read_file", {"path": "/b"})
    r = client.delete("/api/plugins/session-status/materials", params={"session_id": "a"})
    assert r.json() == {"ok": True, "cleared": True}
    assert store.load("a")["files"] == []
    assert store.load("b")["files"][0]["path"] == "/b"
    assert not store.path_for("a").exists()
    assert store.path_for("b").exists()


def test_api_delete_unknown_id_is_harmless(client, store):
    store.record_tool_call("keep", "read_file", {"path": "/a"})
    r = client.delete("/api/plugins/session-status/materials", params={"session_id": "never-seen"})
    assert r.status_code == 200
    assert r.json() == {"ok": True, "cleared": False}
    assert store.load("keep")["files"][0]["path"] == "/a"


def test_api_delete_missing_or_empty_id(client, store):
    store.record_tool_call("keep", "read_file", {"path": "/a"})
    url = "/api/plugins/session-status/materials"
    assert client.delete(url).status_code == 422
    r = client.delete(url, params={"session_id": ""})
    assert r.status_code == 200 and r.json()["cleared"] is False
    assert store.load("keep")["files"][0]["path"] == "/a"


def test_api_delete_oversized_id_rejected(client):
    r = client.delete("/api/plugins/session-status/materials", params={"session_id": "x" * 600})
    assert r.status_code == 422


def test_api_delete_then_record_again(client, store):
    url = "/api/plugins/session-status/materials"
    store.record_tool_call("s", "read_file", {"path": "/a"})
    assert client.delete(url, params={"session_id": "s"}).json()["cleared"] is True
    store.record_tool_call("s", "read_file", {"path": "/b"})
    got = client.get(url, params={"session_id": "s"}).json()
    assert [f["path"] for f in got["files"]] == ["/b"]
    assert got["total_tool_calls"] == 1
