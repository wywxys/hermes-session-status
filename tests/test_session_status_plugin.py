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
    assert data["version"] == "1.1.1"
    assert data["author"] == "Yashan Xiang (@wywxys)"
    assert data["license"] == "MIT"
    assert data["requires_hermes"] == ">=1.0.0"
    assert data["provides_tools"] == []
    assert data["requires_env"] == []
    assert data["provides_hooks"] == ["on_session_start", "pre_api_request", "post_api_request",
                                      "post_tool_call", "post_compaction"]
    desc = " ".join(data["description"].split())
    for phrase in ("file paths", "URLs", "search queries", "skill names", "shell commands",
                   "tool call counts", "Disclosure —", "No prompt text is stored",
                   "token and cache counts", "tool schema sizes", "$HERMES_HOME/plugin-data/session-status/",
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
    store.record_session_start("s", "m", "cli")
    store.record_tool_call("s", "web_search", {"query": "hi"})
    store.record_tool_call("s", "web_search", {"query": "hi"})
    payload = store.load("s")
    assert payload["turns"] == 0 and payload["total_tool_calls"] == 2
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
    assert store.load("a")["turns"] == 0 and store.load("a")["files"][0]["path"] == "/x"
    assert store.load("b")["files"][0]["path"] == "/y"


def test_hooks_never_raise(monkeypatch):
    class Boom:
        def record_tool_call(self, *a, **k):
            raise RuntimeError("x")

        record_session_start = record_pre_request = record_post_request = record_compaction = record_tool_call

    monkeypatch.setattr(plugin.materials, "_default_store", Boom())
    ctx = Ctx()
    plugin.register(ctx)
    ctx.hooks["on_session_start"](session_id="a")
    ctx.hooks["post_tool_call"](tool_name="t", args={}, result=None, session_id="a")
    ctx.hooks["post_tool_call"]()
    ctx.hooks["post_tool_call"](tool_name=None, args=object(), session_id=5)
    ctx.hooks["pre_api_request"](session_id="a", request={})
    ctx.hooks["post_api_request"](session_id="a", usage={})
    ctx.hooks["post_compaction"](session_id="b", old_session_id="a")


# ── dashboard API ──────────────────────────────────────────────────────────


def test_api_router_exports():
    from fastapi import APIRouter

    assert isinstance(api.router, APIRouter)


def test_api_health(client):
    r = client.get("/api/plugins/session-status/health")
    assert r.status_code == 200
    assert r.json() == {"ok": True, "plugin": "session-status", "version": "1.1.1"}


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


# ── v0.2.0: core-hook replay ───────────────────────────────────────────────

URL = "/api/plugins/session-status/materials"


def _tool(name, extra=""):
    return {"type": "function", "function": {"name": name, "description": extra, "parameters": {"type": "object"}}}


def _pre(sid, tools=None, truncated=False, tool_count=None, model="claude-x", turn="t1"):
    """Exact kwargs of agent/turn_api_request.py's pre_api_request fire site."""
    if truncated:
        request = {"method": "POST", "body": {"_truncated": True, "preview": "{...}"}}
    else:
        request = {"method": "POST", "body": {"model": model, "tools": tools or []}}
    return dict(session_id=sid, task_id="task-1", turn_id=turn, api_request_id="req-1", model=model,
                provider="anthropic", tool_count=len(tools or []) if tool_count is None else tool_count,
                approx_input_tokens=1000, request_char_count=5000, started_at=1700000000.0, request=request)


def _post(sid, inp, cached, turn="t1", model="claude-x", duration=1.45, ttfb=0.42, usage=None, **extra):
    """Exact kwargs of agent/turn_response_intake.py's post_api_request fire site."""
    kw = dict(session_id=sid, task_id="task-1", turn_id=turn, api_request_id="req-1", model=model,
              provider="anthropic", api_duration=duration, started_at=1700000000.0,
              ended_at=1700000000.0 + duration, first_chunk_at=1700000000.0 + ttfb,
              finish_reason="stop", context_length=200000,
              usage={"prompt_tokens": inp, "output_tokens": 50, "cache_read_tokens": cached,
                     "cache_write_tokens": 7} if usage is None else usage)
    kw.update(extra)
    return kw


@pytest.fixture
def hooks(store, monkeypatch):
    monkeypatch.setattr(plugin.materials, "_default_store", store)
    ctx = Ctx()
    plugin.register(ctx)
    return ctx.hooks


def _profile(store, sid):
    return store.load(sid)["cache_profile"]


def test_empty_payload_has_locked_cache_profile_shape(store):
    payload = store.load("nothing")
    assert set(payload) >= {"session_id"} - {"session_id"} | {"files", "media", "web", "skills", "shell",
                                                              "tools", "turns", "total_tool_calls",
                                                              "updated_at", "cache_profile"}
    cp = payload["cache_profile"]
    assert set(cp) == {"summary", "schema_groups", "recent_turns", "tool_latency"}
    assert cp["summary"] == {
        "api_calls": 0, "cache_hit_pct": 0.0, "latest_hit_pct": None, "latest_drop_reason": None,
        "total_input_tokens": 0, "total_cached_tokens": 0, "total_cache_write_tokens": 0,
        "schema_tokens": 0, "schema_tool_count": 0, "schema_changes": 0, "compactions": 0,
        "total_tool_ms": 0, "terminal_ms": 0, "terminal_share_pct": 0.0, "avg_ttfb_ms": None,
        "total_output_tokens": 0, "avg_tps": None, "latest_tps": None, "est_cost_usd": None}


def test_session_start_never_counts_turns(hooks, store):
    for _ in range(3):
        hooks["on_session_start"](session_id="s", model="m", platform="cli")
    assert store.load("s")["turns"] == 0


def test_turns_count_distinct_turn_ids(hooks, store):
    hooks["post_api_request"](**_post("s", 1000, 0, turn="t1"))
    hooks["post_api_request"](**_post("s", 1000, 0, turn="t1"))
    hooks["post_api_request"](**_post("s", 1000, 0, turn="t2"))
    hooks["post_api_request"](**_post("s", 1000, 0, turn=""))
    payload = store.load("s")
    assert payload["turns"] == 3
    assert payload["cache_profile"]["summary"]["api_calls"] == 4


def test_schema_attribution_groups_and_tokens(hooks, store):
    tools = [_tool("read_file"), _tool("terminal"), _tool("mcp_github__create_issue", "x" * 400),
             _tool("mcp_github__list_prs"), {"name": "mcp_slack__post"}, _tool("connectors__gmail__send")]
    hooks["pre_api_request"](**_pre("s", tools))
    cp = _profile(store, "s")
    groups = {g["group"]: g for g in cp["schema_groups"]}
    assert set(groups) == {"built-in", "mcp:github", "mcp:slack", "connectors:gmail"}
    assert groups["mcp:github"]["kind"] == "mcp" and groups["mcp:github"]["tool_count"] == 2
    assert groups["connectors:gmail"]["kind"] == "connector"
    assert groups["built-in"]["kind"] == "built-in"
    assert cp["schema_groups"][0]["group"] == "mcp:github"
    expected = sum(max(1, len(json.dumps(t, ensure_ascii=False, default=str)) // 4) for t in tools)
    assert cp["summary"]["schema_tokens"] == expected
    assert cp["summary"]["schema_tool_count"] == 6
    assert cp["summary"]["schema_changes"] == 0
    assert abs(sum(g["share_pct"] for g in cp["schema_groups"]) - 100) < 0.5


def test_schema_change_detected_and_stable_hash(hooks, store):
    base = [_tool("read_file"), _tool("mcp_a__x")]
    hooks["pre_api_request"](**_pre("s", base))
    hooks["pre_api_request"](**_pre("s", list(reversed(base))))
    assert _profile(store, "s")["summary"]["schema_changes"] == 0
    hooks["pre_api_request"](**_pre("s", base + [_tool("mcp_a__y")]))
    assert _profile(store, "s")["summary"]["schema_changes"] == 1


def test_truncated_request_keeps_groups_and_detects_count_change(hooks, store):
    tools = [_tool("read_file"), _tool("mcp_a__x")]
    hooks["pre_api_request"](**_pre("s", tools))
    before = _profile(store, "s")
    hooks["pre_api_request"](**_pre("s", truncated=True, tool_count=2))
    mid = _profile(store, "s")
    assert mid["schema_groups"] == before["schema_groups"]
    assert mid["summary"]["schema_tokens"] == before["summary"]["schema_tokens"]
    assert mid["summary"]["schema_changes"] == 0
    hooks["pre_api_request"](**_pre("s", truncated=True, tool_count=5))
    after = _profile(store, "s")
    assert after["schema_groups"] == before["schema_groups"]
    assert after["summary"]["schema_tokens"] == before["summary"]["schema_tokens"]
    assert after["summary"]["schema_changes"] == 1


def test_real_50k_payload_is_truncated_shape(hooks, store):
    hooks["pre_api_request"](**_pre("s", [_tool("read_file")]))
    big = _pre("s", [_tool("read_file")])
    big["request"] = {"_truncated": True, "preview": "x" * 500}
    hooks["pre_api_request"](**big)
    assert _profile(store, "s")["summary"]["schema_tool_count"] == 1


def test_cache_hit_and_totals(hooks, store):
    hooks["post_api_request"](**_post("s", 12000, 10000, turn="t1"))
    cp = _profile(store, "s")
    (t,) = cp["recent_turns"]
    assert t["call"] == 1 and t["turn_id"] == "t1" and t["hit_pct"] == 83.3
    assert t["input_tokens"] == 12000 and t["cached_tokens"] == 10000 and t["drop_reason"] is None
    assert t["llm_ms"] == 1450 and t["ttfb_ms"] == 420 and t["ts"] == 1700000001
    s = cp["summary"]
    assert s["cache_hit_pct"] == 83.3 and s["latest_hit_pct"] == 83.3
    assert s["total_cache_write_tokens"] == 7 and s["avg_ttfb_ms"] == 420


def test_usage_key_fallbacks_and_response_usage(hooks, store):
    hooks["post_api_request"](**_post("s", 0, 0, usage={
        "input_tokens": 1000, "cached_tokens": 500, "cache_creation_input_tokens": 9}))
    hooks["post_api_request"](**_post("s", 0, 0, usage={"input_tokens": 100, "cache_read_input_tokens": 50},
                                      turn="t2"))
    kw = _post("s", 0, 0, turn="t3", usage=None)
    kw["usage"] = None
    kw["response"] = {"usage": {"prompt_tokens": 200, "cache_read_tokens": 100}}
    hooks["post_api_request"](**kw)
    s = _profile(store, "s")["summary"]
    assert (s["total_input_tokens"], s["total_cached_tokens"], s["total_cache_write_tokens"]) == (1300, 650, 9)


def test_zero_input_is_zero_hit_and_missing_timing_is_none(hooks, store):
    kw = _post("s", 0, 0)
    kw.update(api_duration=None, first_chunk_at=None)
    hooks["post_api_request"](**kw)
    (t,) = _profile(store, "s")["recent_turns"]
    assert t["hit_pct"] == 0.0 and t["llm_ms"] is None and t["ttfb_ms"] is None
    kw2 = _post("s", 10, 5, turn="t2")
    kw2["first_chunk_at"] = kw2["started_at"] - 1
    hooks["post_api_request"](**kw2)
    assert _profile(store, "s")["recent_turns"][-1]["ttfb_ms"] is None


def _drop_session(hooks, second_model="claude-x"):
    hooks["post_api_request"](**_post("s", 10000, 9000, turn="t1"))
    hooks["post_api_request"](**_post("s", 10000, 1000, turn="t2", model=second_model))


def test_drop_ttl_or_prefix_miss(hooks, store):
    _drop_session(hooks)
    assert _profile(store, "s")["summary"]["latest_drop_reason"] == "ttl_or_prefix_miss"


def test_drop_model_changed(hooks, store):
    _drop_session(hooks, "other-model")
    assert _profile(store, "s")["summary"]["latest_drop_reason"] == "model_changed"


def test_drop_schema_changed_beats_model(hooks, store):
    hooks["pre_api_request"](**_pre("s", [_tool("a")]))
    hooks["post_api_request"](**_post("s", 10000, 9000, turn="t1"))
    hooks["pre_api_request"](**_pre("s", [_tool("a"), _tool("mcp_x__b")], turn="t2"))
    hooks["post_api_request"](**_post("s", 10000, 0, turn="t2", model="other"))
    assert _profile(store, "s")["summary"]["latest_drop_reason"] == "schema_changed"
    hooks["post_api_request"](**_post("s", 10000, 9500, turn="t3", model="other"))
    assert _profile(store, "s")["recent_turns"][-1]["drop_reason"] is None


def test_drop_compaction_beats_schema(hooks, store):
    hooks["pre_api_request"](**_pre("s", [_tool("a")]))
    hooks["post_api_request"](**_post("s", 10000, 9000, turn="t1"))
    hooks["pre_api_request"](**_pre("s", [_tool("a"), _tool("b")], turn="t2"))
    hooks["post_compaction"](session_id="s", old_session_id="", kind="in_place", reason="auto",
                             before_tokens=9000, after_tokens=3000, messages_removed=12)
    hooks["post_api_request"](**_post("s", 10000, 0, turn="t2"))
    cp = _profile(store, "s")
    assert cp["summary"]["latest_drop_reason"] == "compaction" and cp["summary"]["compactions"] == 1


def test_no_drop_flag_when_prev_low_or_drop_small(hooks, store):
    hooks["post_api_request"](**_post("s", 10000, 3000, turn="t1"))
    hooks["post_api_request"](**_post("s", 10000, 0, turn="t2"))
    hooks["post_api_request"](**_post("s", 10000, 9000, turn="t3"))
    hooks["post_api_request"](**_post("s", 10000, 6500, turn="t4"))
    assert [t["drop_reason"] for t in _profile(store, "s")["recent_turns"]] == [None] * 4


def test_recent_turns_and_schema_groups_bounded(hooks, store):
    for i in range(materials.MAX_RECENT_TURNS + 20):
        hooks["post_api_request"](**_post("s", 100, 50, turn=f"t{i}"))
    hooks["pre_api_request"](**_pre("s", [_tool(f"mcp_srv{i}__t") for i in range(materials.MAX_SCHEMA_GROUPS + 30)]))
    cp = _profile(store, "s")
    assert len(cp["recent_turns"]) == materials.MAX_RECENT_TURNS
    assert cp["recent_turns"][-1]["call"] == materials.MAX_RECENT_TURNS + 20
    assert len(cp["schema_groups"]) == materials.MAX_SCHEMA_GROUPS
    assert cp["summary"]["schema_tool_count"] == materials.MAX_SCHEMA_GROUPS + 30


def test_tool_latency_and_terminal_share(hooks, store):
    def call(tool, ms, **kw):
        hooks["post_tool_call"](tool_name=tool, args={"command": "ls"}, result="", task_id="task-1",
                                session_id="s", tool_call_id="c", turn_id="t1", conversation_id="",
                                duration_ms=ms, status="ok", error_type=None, **kw)

    call("terminal", 3000)
    call("terminal", 1000.4)
    call("read_file", 1000)
    call("read_file", -5)
    call("read_file", None)
    cp = _profile(store, "s")
    by = {t["tool"]: t for t in cp["tool_latency"]}
    assert by["terminal"] == {"tool": "terminal", "calls": 2, "total_ms": 4000, "avg_ms": 2000, "max_ms": 3000}
    assert by["read_file"]["calls"] == 1
    assert cp["tool_latency"][0]["tool"] == "terminal"
    s = cp["summary"]
    assert s["total_tool_ms"] == 5000 and s["terminal_ms"] == 4000 and s["terminal_share_pct"] == 80.0
    payload = store.load("s")
    assert payload["total_tool_calls"] == 5 and payload["shell"][0]["raw_command"] == "ls"


def test_rotating_compaction_lineage_continuity(hooks, store):
    hooks["on_session_start"](session_id="root", model="m", platform="cli")
    hooks["post_tool_call"](tool_name="read_file", args={"path": "/a"}, result="", session_id="root",
                            conversation_id="conv-9", duration_ms=10)
    hooks["post_api_request"](**_post("root", 10000, 9000, turn="t1"))
    hooks["post_compaction"](session_id="child1", old_session_id="root", kind="rotate", reason="auto",
                             before_tokens=9000, after_tokens=2000, messages_removed=20)
    hooks["post_api_request"](**_post("child1", 10000, 500, turn="t2"))
    hooks["post_tool_call"](tool_name="patch", args={"path": "/a"}, result="", session_id="child1",
                            conversation_id="conv-9", duration_ms=20)
    hooks["post_compaction"](session_id="child2", old_session_id="child1", kind="rotate", reason="auto",
                             before_tokens=9000, after_tokens=2000, messages_removed=20)
    hooks["post_tool_call"](tool_name="read_file", args={"path": "/b"}, result="", session_id="child2",
                            duration_ms=5)
    # compaction event repeated with same ids must not loop or break
    hooks["post_compaction"](session_id="root", old_session_id="root")
    for alias in ("root", "child1", "child2"):
        payload = store.load(alias)
        assert payload["total_tool_calls"] == 3
        assert {f["path"] for f in payload["files"]} == {"/a", "/b"}
        cp = payload["cache_profile"]
        assert cp["summary"]["api_calls"] == 2
        assert cp["summary"]["compactions"] >= 2
        assert cp["recent_turns"][1]["drop_reason"] == "compaction"
    assert store.load("root")["turns"] == 2
    lin = json.loads((store.root / "_lineage.json").read_text())
    assert lin["child1"] == "root" and lin["child2"] == "root" and lin["conv:conv-9"] == "root"
    # only the root record file (plus lineage) remains
    assert sorted(p.name for p in store.root.glob("*.json")) == sorted(
        [materials.session_filename("root"), "_lineage.json"])


def test_conversation_id_resolves_without_session_id(hooks, store):
    hooks["post_tool_call"](tool_name="read_file", args={"path": "/a"}, result="", session_id="root",
                            conversation_id="cv")
    hooks["post_tool_call"](tool_name="read_file", args={"path": "/b"}, session_id="", conversation_id="cv")
    assert store.load("root")["total_tool_calls"] == 2


def test_lineage_file_mode_and_bound(store):
    for i in range(materials.MAX_LINEAGE + 40):
        store.record_compaction(f"c{i}", f"p{i}")
    lin = json.loads((store.root / "_lineage.json").read_text())
    assert len(lin) == materials.MAX_LINEAGE
    assert "c%d" % (materials.MAX_LINEAGE + 39) in lin
    if os.name != "nt":
        assert stat.S_IMODE((store.root / "_lineage.json").stat().st_mode) == 0o600
        assert stat.S_IMODE(store.path_for("p%d" % (materials.MAX_LINEAGE + 39)).stat().st_mode) == 0o600


def test_lineage_cycle_is_safe(store):
    store.record_compaction("b", "a")
    store.record_compaction("a", "b")
    assert store.resolve_root("a") in ("a", "b")
    store.load("a", "b")


def test_prune_does_not_delete_lineage(tmp_path):
    st = materials.MaterialStore(tmp_path, max_sessions=2)
    st.record_compaction("c", "p")
    for i in range(5):
        st.record_tool_call(f"s{i}", "read_file", {"path": "/a"})
    assert (tmp_path / "_lineage.json").exists()


def test_api_alias_resolution_get_and_delete(client, store, hooks):
    hooks["post_tool_call"](tool_name="read_file", args={"path": "/a"}, result="", session_id="root",
                            conversation_id="cv")
    hooks["post_api_request"](**_post("root", 1000, 800))
    hooks["post_compaction"](session_id="kid", old_session_id="root")
    body = client.get(URL, params={"session_id": "kid"}).json()
    assert body["files"][0]["path"] == "/a"
    assert body["cache_profile"]["summary"]["api_calls"] == 1
    assert body["cache_profile"]["summary"]["compactions"] == 1
    assert client.get(URL, params={"session_id": "x", "stored_session_id": "kid"}).json()["files"]
    assert client.delete(URL, params={"session_id": "kid"}).json() == {"ok": True, "cleared": True}
    for sid in ("root", "kid"):
        assert client.get(URL, params={"session_id": sid}).json()["files"] == []
    assert json.loads((store.root / "_lineage.json").read_text()) == {}


def test_api_payload_is_backwards_compatible_superset(client, store):
    store.record_tool_call("s", "read_file", {"path": "/a"})
    body = client.get(URL, params={"session_id": "s"}).json()
    for key in ("files", "media", "web", "skills", "shell", "tools", "turns", "total_tool_calls",
                "updated_at", "cache_profile"):
        assert key in body


def test_no_prompt_text_stored(hooks, store):
    secret = "TOP-SECRET-PROMPT-TEXT"
    req = _pre("s", [_tool("read_file")])
    req["request"]["body"]["messages"] = [{"role": "user", "content": secret}]
    hooks["pre_api_request"](**req)
    hooks["post_api_request"](**_post("s", 100, 10))
    blob = "".join(p.read_text() for p in store.root.glob("*.json"))
    assert secret not in blob


def test_legacy_record_without_cache_loads(store):
    legacy = {"turns": 4, "total_tool_calls": 1, "tools": {"read_file": {"calls": 1, "errors": 0}},
              "files": [], "media": [], "web": [], "skills": [], "shell": [], "updated_at": 5.0}
    store.root.mkdir(parents=True, exist_ok=True)
    store.path_for("old").write_text(json.dumps(legacy))
    payload = store.load("old")
    assert payload["turns"] == 4 and payload["cache_profile"]["summary"]["api_calls"] == 0
    store.record_tool_call("old", "terminal", {"command": "x"}, duration_ms=3)
    assert store.load("old")["cache_profile"]["summary"]["terminal_ms"] == 3


# ── speed / cost / image media ─────────────────────────────────────────────


def test_tps_from_first_chunk_and_rolling_average(hooks, store):
    # _post: ended = start+1.45, first chunk = start+0.42 -> gen 1.03s; 50 tokens -> 48.5
    hooks["post_api_request"](**_post("s", 100, 0, turn="t1"))
    cp = _profile(store, "s")
    assert cp["recent_turns"][0]["tps"] == 48.5 and cp["recent_turns"][0]["output_tokens"] == 50
    assert cp["summary"]["latest_tps"] == 48.5 and cp["summary"]["avg_tps"] == 48.5
    assert cp["summary"]["total_output_tokens"] == 50
    for i in range(12):
        hooks["post_api_request"](**_post("s", 100, 0, turn=f"x{i}", duration=2.0, ttfb=1.0,
                                          usage={"prompt_tokens": 100, "completion_tokens": 100}))
    s = _profile(store, "s")["summary"]
    assert s["latest_tps"] == 100.0 and s["avg_tps"] == 100.0  # last 10 only
    assert s["total_output_tokens"] == 1250


def test_tps_fallbacks_and_none(hooks, store):
    kw = _post("s", 100, 0, duration=2.0)
    kw["first_chunk_at"] = None
    hooks["post_api_request"](**kw)  # falls back to api_duration
    assert _profile(store, "s")["recent_turns"][-1]["tps"] == 25.0
    kw = _post("s", 100, 0, turn="t2", duration=2.0)
    kw["first_chunk_at"] = kw["ended_at"] - 0.01  # window too small -> api_duration
    hooks["post_api_request"](**kw)
    assert _profile(store, "s")["recent_turns"][-1]["tps"] == 25.0
    # longest duration -> newest ts, so the merged-by-ts view keeps it last
    kw = _post("s", 100, 0, turn="t3", duration=3.0, usage={"prompt_tokens": 10, "output_tokens": 0})
    kw["first_chunk_at"] = None
    hooks["post_api_request"](**kw)
    assert _profile(store, "s")["recent_turns"][-1]["tps"] is None
    s = _profile(store, "s")["summary"]
    assert s["avg_tps"] == 25.0 and s["latest_tps"] == 25.0


def test_tps_started_plus_duration_when_no_ended_at(hooks, store):
    kw = _post("s", 100, 0, duration=2.0, ttfb=1.0)
    kw["ended_at"] = None
    hooks["post_api_request"](**kw)
    assert _profile(store, "s")["recent_turns"][-1]["tps"] == 50.0


@pytest.mark.parametrize("model,rates", [
    ("claude-opus-4", (15.0, 1.5, 18.75, 75.0)),
    ("claude-sonnet-4", (3.0, 0.30, 3.75, 15.0)),
    ("claude-3-haiku", (0.80, 0.08, 1.0, 4.0)),
    ("gemini-2.5-pro", (1.25, 0.31, 1.25, 10.0)),
    ("gemini-2.5-flash", (0.30, 0.075, 0.30, 2.50)),
    ("gpt-5", (2.50, 0.625, 2.50, 10.0)),
    ("claude-x", (2.50, 0.625, 2.50, 10.0)),
    ("gpt-4o-mini", (0.15, 0.075, 0.15, 0.60)),
    ("deepseek-v3", (0.27, 0.07, 0.27, 1.10)),
    ("some-other-model", (2.0, 0.50, 2.0, 8.0)),
])
def test_cost_rate_cards(model, rates):
    got = materials._estimate_call_cost_usd(model, 1_000_000, 1_000_000, 1_000_000, 1_000_000)
    assert got == pytest.approx(sum(rates))


def test_cost_empty_model_and_negative_inputs():
    assert materials._estimate_call_cost_usd("", 10, 10, 10, 10) == 0.0
    assert materials._estimate_call_cost_usd("sonnet", -5, None, "x", 0) == 0.0


def test_est_cost_accumulates_and_uncached_never_negative(hooks, store):
    # prompt_tokens includes cache read/write: uncached = 1_000_000 - 400_000 - 100_000
    hooks["post_api_request"](**_post("s", 1_000_000, 0, model="claude-sonnet-4", usage={
        "prompt_tokens": 1_000_000, "cache_read_tokens": 400_000, "cache_write_tokens": 100_000,
        "output_tokens": 10_000}))
    expect = 0.5 * 3.0 + 0.4 * 0.30 + 0.1 * 3.75 + 0.01 * 15.0
    assert _profile(store, "s")["summary"]["est_cost_usd"] == pytest.approx(expect, abs=1e-6)
    # inconsistent usage: cache exceeds prompt -> uncached clamps to 0
    hooks["post_api_request"](**_post("s", 0, 0, turn="t2", model="claude-sonnet-4", usage={
        "prompt_tokens": 100, "cache_read_tokens": 1_000_000}))
    assert _profile(store, "s")["summary"]["est_cost_usd"] == pytest.approx(expect + 0.30, abs=1e-6)


def test_vision_analyze_local_path_and_image_path_arg():
    rec = run("vision_analyze", {"image_url": "/tmp/shot.png"})
    assert rec["media"][0]["kind"] == "image" and rec["media"][0]["remote"] is False
    rec = run("other_tool", {"image_path": "/tmp/a.jpg", "image_url": "https://x.example.com/b.png"})
    assert {m["path"] for m in rec["media"]} == {"/tmp/a.jpg", "https://x.example.com/b.png"}
    assert all(m["kind"] == "image" for m in rec["media"])


def test_image_args_reject_data_uri():
    assert run("vision_analyze", {"image_url": "data:image/png;base64,AAAA"})["media"] == []
    assert run("x", {"image_path": "data:image/png;base64,AAAA"})["media"] == []


def test_preview_and_markdown_image_in_result():
    result = 'Here ::preview{file="/tmp/out/page.html"} and ::preview{file="/tmp/pic.png"} ' \
             '![chart](https://cdn.example.com/c?id=1) ![bad](javascript:alert(1))'
    rec = run("x_tool", {}, result)
    by = {m["path"]: m for m in rec["media"]}
    assert by["/tmp/pic.png"]["kind"] == "image" and by["/tmp/out/page.html"]["kind"] == "file"
    assert by["https://cdn.example.com/c?id=1"]["kind"] == "image"
    assert by["https://cdn.example.com/c?id=1"]["remote"] is True
    assert len(by) == 3


def test_legacy_cache_without_new_fields_loads_and_merges():
    cp = materials.cache_profile({"cache": {"api_calls": 1, "recent_turns": [{"hit_pct": 1.0, "drop_reason": None}]}})
    assert cp["summary"]["avg_tps"] is None and cp["summary"]["total_output_tokens"] == 0
    merged = materials.merge_cache({"output_tokens": 3, "est_cost_usd": 0.1}, {"output_tokens": 4, "est_cost_usd": 0.2})
    assert merged["output_tokens"] == 7 and merged["est_cost_usd"] == pytest.approx(0.3)


# ── adversarial-review regressions ─────────────────────────────────────────

def test_tool_call_wrapper_expands_inner_only_and_skill_ops_image_path():
    rec = materials.empty_record()
    materials.apply_tool_call(rec, "tool_call", {"calls": [
        {"name": "skill_manage", "arguments": {"operations": [{"name": "alpha"}, {"name": "beta"}]}},
        {"name": "vision_analyze", "arguments": {"image_path": "/tmp/p.png"}},
    ]}, now=1)
    assert rec["total_tool_calls"] == 2
    assert "tool_call" not in rec["tools"]
    assert {s["name"] for s in rec["skills"]} == {"alpha", "beta"}
    assert any(m["path"] == "/tmp/p.png" for m in rec["media"])
    assert any(f["path"] == "/tmp/p.png" for f in rec["files"])


def test_shell_command_trimmed_then_cut_to_500():
    long_cmd = "  " + "x" * 600 + "  "
    rec = run("terminal", {"command": long_cmd})
    assert rec["shell"][0]["raw_command"] == long_cmd.strip()[:500]


@pytest.mark.parametrize("model,rate", [
    ("claude-opus-4", (15.0, 1.5, 18.75, 75.0)),
    ("claude-sonnet-4", (3.0, 0.30, 3.75, 15.0)),
    ("claude-haiku", (0.80, 0.08, 1.0, 4.0)),
    ("gemini-2.5-pro", (1.25, 0.31, 1.25, 10.0)),
    ("gemini-flash", (0.30, 0.075, 0.30, 2.50)),
    ("gpt-5-mini", (0.15, 0.075, 0.15, 0.60)),
    ("deepseek-v3", (0.27, 0.07, 0.27, 1.10)),
    ("gpt-5", (2.50, 0.625, 2.50, 10.0)),
    ("o3", (2.50, 0.625, 2.50, 10.0)),
    ("o4", (2.50, 0.625, 2.50, 10.0)),
    ("llama", (2.0, 0.50, 2.0, 8.0)),
])
def test_rate_table_matches_js(model, rate):
    assert materials._rate_card(model) == rate
    js = (ROOT / "desktop" / "plugin.js").read_text(encoding="utf-8")
    for value in rate:
        assert re.search(r"\b" + re.escape(repr(value).rstrip("0").rstrip(".") if value != 0.30 else "0.3") + r"\b", js)
    assert materials._estimate_call_cost_usd("", 1000, 0, 0, 1000) == 0.0


def test_avg_tps_is_weighted_over_last_ten_calls():
    rec = materials.empty_record()
    # 1 slow call (10 tok / 10 s) then a fast one (100 tok / 1 s): weighted = 110/11 = 10.0, mean of tps = 55
    for out, dur in ((10, 10.0), (100, 1.0)):
        materials.apply_post_request(rec, None, "m", {"prompt_tokens": 5, "output_tokens": out},
                                     dur, None, None, None, 1.0)
    assert materials.cache_profile(rec)["summary"]["avg_tps"] == 10.0
    empty = materials.empty_record()
    materials.apply_post_request(empty, None, "m", {"prompt_tokens": 5, "output_tokens": 0},
                                 1.0, None, None, None, 1.0)
    assert materials.cache_profile(empty)["summary"]["avg_tps"] is None


def test_md_image_regex_is_bounded():
    import time
    t0 = time.time()
    materials._scan_embedded_media(materials.empty_record(), "![" * 65536, 1.0)
    assert time.time() - t0 < 1.0


def test_lineage_cache_and_throttled_prune(tmp_path, monkeypatch):
    st = materials.MaterialStore(tmp_path, max_sessions=2)
    st.record_session_start("a")
    st.record_compaction("b", "a")  # writes lineage
    reads = []
    real = json.loads
    monkeypatch.setattr(materials.json, "loads", lambda *a, **k: reads.append(1) or real(*a, **k))
    first = st._read_lineage()
    n = len(reads)
    assert st._read_lineage() == first and len(reads) == n  # served from cache
    # equal-size atomic replace in the same mtime_ns tick still invalidates via st_ino
    lp = tmp_path / materials.LINEAGE_FILE
    old_st = lp.stat()
    replacement = tmp_path / "replacement.json"
    replacement.write_text('{"x": "z"}', encoding="utf-8")
    os.utime(replacement, ns=(old_st.st_atime_ns, old_st.st_mtime_ns))
    os.replace(replacement, lp)
    assert st._read_lineage() == {"x": "z"}
    # non-dict JSON clears cached dict
    lp.write_text("[]", encoding="utf-8")
    assert st._read_lineage() == {} and st._lineage_cache is None
    # prune runs on a fresh store even when monotonic uptime < PRUNE_INTERVAL_S
    fresh = materials.MaterialStore(tmp_path, max_sessions=2)
    calls = []
    monkeypatch.setattr(fresh, "_prune", lambda root: calls.append(1))
    monkeypatch.setattr(materials.time, "monotonic", lambda: 5.0)
    fresh.record_session_start("a")  # existing file, first write on fresh store
    fresh.record_session_start("a")  # within interval
    assert calls == [1]
    fresh.record_session_start("brand-new")
    assert calls == [1, 1]
    monkeypatch.setattr(materials.time, "monotonic", lambda: 5.0 + materials.PRUNE_INTERVAL_S + 1)
    fresh.record_session_start("a")
    assert calls == [1, 1, 1]


def test_schema_hash_detects_equal_length_content_changes():
    t1 = [{"type": "function", "function": {"name": "op", "description": "read data", "parameters": {"type": "object"}}}]
    t2 = [{"type": "function", "function": {"name": "op", "description": "send data", "parameters": {"type": "object"}}}]
    s1 = materials.analyze_schema(t1)
    s2 = materials.analyze_schema(t2)
    assert s1["hash"] != s2["hash"]
    rec = materials.empty_record()
    materials.apply_pre_request(rec, "claude-5.5-sonnet", 1, {"body": {"tools": t1}}, 1.0)
    materials.apply_post_request(rec, "t1", "claude-5.5-sonnet", {"prompt_tokens": 5000, "cache_read_tokens": 4500, "output_tokens": 20}, 1.0, None, None, None, 1.0)
    materials.apply_pre_request(rec, "claude-5.5-sonnet", 1, {"body": {"tools": t2}}, 2.0)
    materials.apply_post_request(rec, "t2", "claude-5.5-sonnet", {"prompt_tokens": 5000, "cache_read_tokens": 100, "output_tokens": 20}, 1.0, None, None, None, 2.0)
    prof = materials.cache_profile(rec)
    assert prof["summary"]["schema_changes"] == 1
    assert prof["recent_turns"][-1]["drop_reason"] == "schema_changed"


def test_default_data_dir_does_not_cross_profiles_on_storage_error(monkeypatch, tmp_path):
    import types

    fake_storage = types.ModuleType("plugins.plugin_storage")

    def broken_dir(name):
        raise FileNotFoundError(f"removed profile for {name}")

    fake_storage.plugin_data_dir = broken_dir
    fake_pkg = types.ModuleType("plugins")
    fake_pkg.plugin_storage = fake_storage
    monkeypatch.setitem(sys.modules, "plugins", fake_pkg)
    monkeypatch.setitem(sys.modules, "plugins.plugin_storage", fake_storage)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    with pytest.raises(FileNotFoundError, match="removed profile"):
        materials.default_data_dir()
    assert not (tmp_path / "home" / ".hermes").exists()
