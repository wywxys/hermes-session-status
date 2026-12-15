"""Extract and store what a session touched: files, media, web, skills, shell, tools.

Pure Python, standard library only. The extraction rules follow the desktop app's
``session-materials.ts``. Records live in ``<hermes home>/plugin-data/session-status/``,
one JSON file per session, named by a hash of the session id so an id can never
become a path.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

PLUGIN_NAME = "session-status"
MAX_SESSIONS = 100
MAX_ITEMS = 200
SHELL_RAW_MAX = 500
PREVIEW_MAX = 160
FILE_MODE = 0o600

FILE_ACTION_ORDER = ("created", "edited", "read", "searched")
FILE_TOOLS = {
    "read_file": "read",
    "patch": "edited",
    "write_file": "created",
    "search_files": "searched",
}
CATEGORIES = ("files", "media", "web", "skills", "shell")
WRAPPER_TOOL = "tool_call"

_SCHEME = re.compile(r"^([a-z][a-z0-9+.-]*):", re.I)
_WINDOWS_DRIVE = re.compile(r"^[a-z]:[\\/]", re.I)
_MEDIA_LINE = re.compile(r"MEDIA:[ \t]*([^\r\n\"'<>`]+)")
_URL = re.compile(r"https?://[^\s\"'<>`\\)\]}]+", re.I)
_OUTPUT_EXT = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".mp3", ".wav", ".ogg",
    ".mp4", ".mov", ".webm", ".pdf", ".csv", ".xlsx", ".docx", ".pptx", ".zip", ".json",
    ".txt", ".md", ".html",
}
_IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp"}


# ── helpers ────────────────────────────────────────────────────────────────


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _collapse(text: str, limit: int) -> str:
    flat = " ".join(text.split())
    return flat if len(flat) <= limit else flat[: limit - 1] + "…"


def base_name(path: str) -> str:
    trimmed = re.sub(r"[\\/]+$", "", path)
    return re.split(r"[\\/]", trimmed)[-1] or path


def canonical(value: str) -> str:
    """Trim whitespace and enclosing Markdown backticks."""
    return value.strip().strip("`").strip()


def safe_http_url(raw: Any) -> Optional[str]:
    """Return the URL only if its scheme is exactly http or https."""
    text = _text(raw)
    if not text:
        return None
    try:
        parts = urlsplit(text)
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
        return None
    return text


def media_origin(value: str) -> Optional[str]:
    """``"remote"`` for http(s), ``"local"`` for a path or file: URL, ``None`` for anything else."""
    text = canonical(value)
    if not text:
        return None
    if _WINDOWS_DRIVE.match(text):
        return "local"
    match = _SCHEME.match(text)
    if not match:
        return "local"
    scheme = match.group(1).lower()
    if scheme in ("http", "https"):
        return "remote" if safe_http_url(text) else None
    return "local" if scheme == "file" else None


def _parse_args(value: Any) -> dict:
    if isinstance(value, dict):
        return value
    if isinstance(value, str) and value.strip():
        try:
            parsed = json.loads(value)
        except ValueError:
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return {}


def _parse_result(result: Any) -> Any:
    if isinstance(result, str):
        stripped = result.strip()
        if stripped[:1] in ("{", "["):
            try:
                return json.loads(stripped)
            except ValueError:
                pass
    return result


def _strings(value: Any, depth: int = 0):
    if depth > 6:
        return
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _strings(item, depth + 1)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _strings(item, depth + 1)


def empty_record() -> dict:
    return {
        "turns": 0,
        "total_tool_calls": 0,
        "failed_tool_calls": 0,
        "tools": {},
        "files": [],
        "media": [],
        "web": [],
        "skills": [],
        "shell": [],
        "updated_at": 0.0,
    }


def _upsert(items: list, match: Callable[[dict], bool], create: dict, now: float) -> dict:
    for item in items:
        if match(item):
            item["count"] = int(item.get("count", 0)) + 1
            item["last_seen"] = now
            return item
    create.update(count=1, last_seen=now)
    items.append(create)
    return create


# ── per-category extraction ────────────────────────────────────────────────


def _touch_file(rec: dict, raw_path: Any, action: str, now: float) -> None:
    path = canonical(_text(raw_path))
    if not path or (action == "searched" and path == ".") or media_origin(path) != "local":
        return
    key = path.replace("\\", "/").rstrip("/") or path
    item = _upsert(
        rec["files"],
        lambda i: i.get("key") == key,
        {"key": key, "path": path, "name": base_name(path), "actions": []},
        now,
    )
    if action not in item["actions"]:
        item["actions"].append(action)
    item["actions"].sort(key=FILE_ACTION_ORDER.index)


def _add_media(rec: dict, kind: str, raw: str, now: float) -> None:
    value = canonical(raw)
    origin = media_origin(value)
    if not origin:
        return
    _upsert(
        rec["media"],
        lambda i: i.get("path") == value and i.get("kind") == kind,
        {
            "kind": kind,
            "path": value,
            "name": base_name(re.split(r"[?#]", value)[0] or value),
            "remote": origin == "remote",
        },
        now,
    )


def _touch_web(rec: dict, kind: str, value: str, label: str, host: str, now: float) -> None:
    item = _upsert(
        rec["web"],
        lambda i: i.get("kind") == kind and i.get("value") == value,
        {"kind": kind, "value": value, "label": label},
        now,
    )
    if host:
        item["host"] = host


def _touch_skill(rec: dict, name: Any, action: str, now: float) -> None:
    clean = _text(name)
    if not clean:
        return
    _upsert(
        rec["skills"],
        lambda i: i.get("action") == action and i["name"].lower() == clean.lower(),
        {"name": clean, "action": action},
        now,
    )


def _exit_status(result: Any) -> tuple:
    """(exit_code, status, failed) read from a tool result when it carries them."""
    parsed = _parse_result(result)
    if not isinstance(parsed, dict):
        return None, "", False
    code = parsed.get("exit_code", parsed.get("returncode"))
    code = code if isinstance(code, int) and not isinstance(code, bool) else None
    status = parsed.get("status")
    status = status.strip().lower()[:32] if isinstance(status, str) else ""
    failed = bool(code) or status in ("error", "failed", "failure") or bool(parsed.get("error"))
    return code, status, failed


def _touch_shell(rec: dict, args: dict, result: Any, now: float) -> None:
    raw = args.get("command")
    if not isinstance(raw, str) or not raw.strip():
        return
    raw = raw[:SHELL_RAW_MAX]
    code, status, failed = _exit_status(result)
    item = _upsert(
        rec["shell"],
        lambda i: i.get("raw_command") == raw,
        {"command": _collapse(raw, PREVIEW_MAX), "raw_command": raw, "error": False},
        now,
    )
    item["error"] = bool(item.get("error")) or failed
    if code is not None:
        item["exit_code"] = code
    if status:
        item["status"] = status


def _scan_result_media(rec: dict, result: Any, now: float) -> None:
    if result is None:
        return
    parsed = _parse_result(result)
    for text in _strings(parsed):
        for match in _MEDIA_LINE.finditer(text):
            _add_media(rec, "file", match.group(1), now)
        for match in _URL.finditer(text):
            url = match.group(0).rstrip(".,;:!?")
            ext = os.path.splitext(urlsplit(url).path)[1].lower()
            if ext in _OUTPUT_EXT and safe_http_url(url):
                _add_media(rec, "image" if ext in _IMAGE_EXT else "file", url, now)


def _handle(rec: dict, name: str, args: dict, result: Any, now: float) -> None:
    if name in FILE_TOOLS:
        _touch_file(rec, args.get("path"), FILE_TOOLS[name], now)
    elif name == "web_search":
        query = _collapse(_text(args.get("query")), PREVIEW_MAX)
        if query:
            _touch_web(rec, "search", query, query, "", now)
    elif name in ("web_extract", "browser_navigate"):
        urls = list(args.get("urls")) if isinstance(args.get("urls"), list) else []
        for raw in urls + [args.get("url")]:
            url = safe_http_url(raw)
            if url:
                parts = urlsplit(url)
                label = parts.netloc + ("" if parts.path in ("", "/") else parts.path)
                _touch_web(rec, "url", url, label, parts.netloc, now)
    elif name == "skill_view":
        _touch_skill(rec, args.get("name"), "viewed", now)
    elif name == "skill_manage":
        ops = args.get("operations") if isinstance(args.get("operations"), list) else []
        names = [op.get("name") for op in ops if isinstance(op, dict)]
        for skill in names + [args.get("name")]:
            _touch_skill(rec, skill, "managed", now)
    elif name == "terminal":
        _touch_shell(rec, args, result, now)
    elif name == "vision_analyze":
        value = canonical(_text(args.get("image_url")))
        if value:
            _add_media(rec, "image", value, now)


def _count_tool(rec: dict, name: str, failed: bool) -> None:
    rec["total_tool_calls"] += 1
    rec["failed_tool_calls"] += 1 if failed else 0
    stat = rec["tools"].get(name)
    if stat is None:
        if len(rec["tools"]) >= MAX_ITEMS:
            return
        stat = rec["tools"][name] = {"calls": 0, "errors": 0}
    stat["calls"] += 1
    stat["errors"] += 1 if failed else 0


def apply_tool_call(rec: dict, tool_name: Any, args: Any, result: Any = None,
                    now: Optional[float] = None) -> dict:
    """Fold one finished tool call into ``rec`` (mutates and returns it)."""
    now = time.time() if now is None else now
    name = _text(tool_name)
    if not name:
        return rec
    args = _parse_args(args)
    calls = args.get("calls") if name == WRAPPER_TOOL else None
    if isinstance(calls, list) and calls:
        for inner in calls:
            if isinstance(inner, dict) and _text(inner.get("name")):
                apply_tool_call(rec, inner["name"], inner.get("arguments"), None, now)
        _scan_result_media(rec, result, now)
        return _bound(rec, now)
    _, _, failed = _exit_status(result)
    _count_tool(rec, name, failed)
    _handle(rec, name, args, result, now)
    _scan_result_media(rec, result, now)
    return _bound(rec, now)


def extract_materials(tool_name: Any, args: Any, result: Any = None,
                      now: Optional[float] = None) -> dict:
    """Materials produced by a single call, as a fresh record."""
    return apply_tool_call(empty_record(), tool_name, args, result, now)


def _bound(rec: dict, now: float) -> dict:
    for cat in CATEGORIES:
        items = rec[cat]
        if len(items) > MAX_ITEMS:
            items.sort(key=lambda i: i.get("last_seen", 0), reverse=True)
            del items[MAX_ITEMS:]
    rec["updated_at"] = now
    return rec


# ── payload ────────────────────────────────────────────────────────────────


def _recency(items: list) -> list:
    return sorted(items, key=lambda i: (-i.get("last_seen", 0), -i.get("count", 0)))


def to_payload(rec: Optional[dict]) -> dict:
    """The JSON shape served to the dashboard and desktop panel."""
    base = empty_record()
    base.update({k: v for k, v in (rec or {}).items() if k in base})
    out = {k: base[k] for k in ("turns", "total_tool_calls", "failed_tool_calls", "updated_at")}
    for cat in CATEGORIES:
        out[cat] = [{k: v for k, v in i.items() if k != "key"} for i in _recency(base[cat])]
    out["tools"] = sorted(
        ({"name": n, "calls": s.get("calls", 0), "errors": s.get("errors", 0)}
         for n, s in base["tools"].items()),
        key=lambda t: (-t["calls"], t["name"]),
    )
    return out


_MERGE_KEYS = {
    "files": lambda i: i.get("key") or i.get("path"),
    "media": lambda i: (i.get("kind"), i.get("path")),
    "web": lambda i: (i.get("kind"), i.get("value")),
    "skills": lambda i: (i.get("action"), str(i.get("name", "")).lower()),
    "shell": lambda i: i.get("raw_command"),
}


def merge_records(a: dict, b: dict) -> dict:
    """Combine two records of the same logical session (counts add, newest last_seen wins)."""
    out = empty_record()
    for key in ("turns", "total_tool_calls", "failed_tool_calls"):
        out[key] = int(a.get(key, 0)) + int(b.get(key, 0))
    out["updated_at"] = max(a.get("updated_at", 0), b.get("updated_at", 0))
    for rec in (a, b):
        for name, stat in rec.get("tools", {}).items():
            mine = out["tools"].setdefault(name, {"calls": 0, "errors": 0})
            mine["calls"] += stat.get("calls", 0)
            mine["errors"] += stat.get("errors", 0)
    for cat in CATEGORIES:
        index: dict = {}
        for item in list(a.get(cat, [])) + list(b.get(cat, [])):
            key = _MERGE_KEYS[cat](item)
            if key not in index:
                index[key] = dict(item)
                continue
            mine = index[key]
            mine["count"] = mine.get("count", 0) + item.get("count", 0)
            mine["last_seen"] = max(mine.get("last_seen", 0), item.get("last_seen", 0))
            if "actions" in mine:
                merged = set(mine["actions"]) | set(item.get("actions", []))
                mine["actions"] = [x for x in FILE_ACTION_ORDER if x in merged]
            if cat == "shell":
                mine["error"] = bool(mine.get("error")) or bool(item.get("error"))
        out[cat] = list(index.values())[:MAX_ITEMS]
    return out


# ── storage ────────────────────────────────────────────────────────────────


def session_filename(session_id: str) -> str:
    digest = hashlib.sha256(str(session_id).encode("utf-8", "surrogatepass")).hexdigest()
    return digest[:24] + ".json"


def default_data_dir() -> Path:
    """``plugin_data_dir("session-status")``; a home-relative folder when Hermes isn't importable."""
    try:
        from plugins.plugin_storage import plugin_data_dir

        return Path(plugin_data_dir(PLUGIN_NAME))
    except Exception:
        fallback = Path.home() / ".hermes" / "plugin-data" / PLUGIN_NAME
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback


class MaterialStore:
    """Thread-safe, bounded store: one JSON file per session."""

    def __init__(self, root: Optional[Path] = None, max_sessions: int = MAX_SESSIONS) -> None:
        self._root = Path(root) if root is not None else None
        self.max_sessions = max_sessions
        self._lock = threading.RLock()

    @property
    def root(self) -> Path:
        if self._root is not None:
            self._root.mkdir(parents=True, exist_ok=True)
            return self._root
        return default_data_dir()

    def path_for(self, session_id: str) -> Path:
        return self.root / session_filename(session_id)

    def _read(self, session_id: str) -> dict:
        try:
            data = json.loads(self.path_for(session_id).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return empty_record()
        if not isinstance(data, dict):
            return empty_record()
        rec = empty_record()
        rec.update({k: v for k, v in data.items() if k in rec})
        return rec

    def _write(self, session_id: str, rec: dict) -> None:
        root = self.root
        fd, tmp = tempfile.mkstemp(dir=root, prefix=".tmp-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(rec, fh, ensure_ascii=False)
                fh.flush()
                os.fsync(fh.fileno())
            os.chmod(tmp, FILE_MODE)
            os.replace(tmp, root / session_filename(session_id))
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        self._prune(root)

    def _prune(self, root: Path) -> None:
        files = []
        for p in root.glob("*.json"):
            try:
                files.append((p.stat().st_mtime, p.name, p))
            except OSError:
                continue
        files.sort()
        for _, _, p in files[: max(0, len(files) - self.max_sessions)]:
            try:
                p.unlink()
            except OSError:
                pass

    def record_tool_call(self, session_id: str, tool_name: Any, args: Any, result: Any = None) -> None:
        with self._lock:
            rec = apply_tool_call(self._read(session_id), tool_name, args, result)
            self._write(session_id, rec)

    def record_session_start(self, session_id: str) -> None:
        with self._lock:
            rec = self._read(session_id)
            rec["turns"] = int(rec.get("turns", 0)) + 1
            rec["updated_at"] = time.time()
            self._write(session_id, rec)

    def load(self, *session_ids: str) -> dict:
        """Payload for the first id, or the merge of every non-empty id given."""
        with self._lock:
            recs = [self._read(s) for s in dict.fromkeys(s for s in session_ids if s)]
        merged = empty_record()
        for rec in recs:
            merged = merge_records(merged, rec)
        return to_payload(merged)

    def clear(self, session_id: str) -> bool:
        with self._lock:
            try:
                self.path_for(session_id).unlink()
                return True
            except OSError:
                return False


_default_store = MaterialStore()


def get_store() -> MaterialStore:
    return _default_store
