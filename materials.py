"""Extract and store what a session touched, plus cache / schema / latency diagnostics.

Pure Python, standard library only. The extraction rules follow the desktop app's
``session-materials.ts``. Records live in ``<hermes home>/plugin-data/session-status/``,
one JSON file per session, named by a hash of the session id so an id can never
become a path.
"""

from __future__ import annotations

import hashlib
import json
import math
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
MAX_RECENT_TURNS = 100
MAX_SCHEMA_GROUPS = 100
MAX_LINEAGE = 500
MAX_TURN_IDS = 500
MAX_LATENCY_TOOLS = 100
LINEAGE_FILE = "_lineage.json"
PRUNE_INTERVAL_S = 60.0
HIT_MIN_PREV = 40.0
HIT_DROP_DELTA = 30.0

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
_PREVIEW = re.compile(r"::preview\{[^}\r\n]{0,512}?file=\"([^\"\r\n]{1,1024})\"")
_MD_IMAGE = re.compile(r"!\[[^\]\r\n]{0,240}\]\(<?(https?://[^\s)\"'<>]{1,1024})", re.I)
_IMAGE_ARG_KEYS = ("image_url", "image_path")
# (input, cache_read, cache_write, output) USD per 1M tokens — public list prices, estimate only.
_RATE_DEFAULT = (2.0, 0.50, 2.0, 8.0)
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
        "cache": empty_cache(),
    }


def empty_cache() -> dict:
    return {
        "meta": {},
        "turn_ids": [],
        "api_calls": 0,
        "input_tokens": 0,
        "cached_tokens": 0,
        "cache_write_tokens": 0,
        "output_tokens": 0,
        "est_cost_usd": 0.0,
        "ttfb_sum": 0,
        "ttfb_n": 0,
        "recent_turns": [],
        "prev_hit": None,
        "prev_model": "",
        "schema_groups": [],
        "schema_tokens": 0,
        "schema_tool_count": 0,
        "schema_hash": "",
        "schema_changes": 0,
        "schema_changed_pending": False,
        "compactions": 0,
        "pending_compaction": False,
        "tool_latency": {},
        "total_tool_ms": 0,
        "terminal_ms": 0,
        "updated_at": 0.0,
    }


def _num(value: Any) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if math.isfinite(value) else None


def _first_int(source: dict, *keys: str) -> int:
    for key in keys:
        val = _num(source.get(key))
        if val is not None:
            return max(0, int(val))
    return 0


def _pct(part: float, whole: float) -> float:
    return round(100.0 * part / whole, 1) if whole > 0 else 0.0


# ── schema / cache / latency (core-hook-fed) ───────────────────────────────


def classify_tool(name: str) -> tuple:
    """(group, kind) for a tool name."""
    if name.startswith("mcp_") and "__" in name[4:]:
        server = name[4:].split("__", 1)[0]
        if server:
            return "mcp:" + server, "mcp"
    if name.startswith("connectors__"):
        parts = name.split("__")
        if len(parts) >= 3 and parts[1]:
            return "connectors:" + parts[1], "connector"
    return "built-in", "built-in"


def _tool_name(tool: Any) -> str:
    if not isinstance(tool, dict):
        return ""
    fn = tool.get("function")
    name = fn.get("name") if isinstance(fn, dict) else tool.get("name")
    return name.strip() if isinstance(name, str) else ""


def extract_tools(request: Any) -> Optional[list]:
    """Tool list from a ``pre_api_request`` ``request``, or ``None`` when absent/truncated."""
    if not isinstance(request, dict) or request.get("_truncated"):
        return None
    body = request.get("body")
    if not isinstance(body, dict) or body.get("_truncated"):
        return None
    tools = body.get("tools")
    return tools if isinstance(tools, list) else None


def analyze_schema(tools: list) -> dict:
    groups: dict = {}
    canonical_entries: list[tuple[str, str]] = []
    for tool in tools:
        name = _tool_name(tool)
        if not name:
            continue
        raw = json.dumps(tool, ensure_ascii=False, sort_keys=True, default=str)
        canonical_entries.append((name, raw))
        group, kind = classify_tool(name)
        g = groups.setdefault(group, {"group": group, "kind": kind, "tool_count": 0, "est_tokens": 0})
        g["tool_count"] += 1
        g["est_tokens"] += max(1, len(raw) // 4)
    canonical_entries.sort()
    digest = hashlib.sha256(
        "\n".join(f"{name}:{raw}" for name, raw in canonical_entries).encode("utf-8", "replace")
    ).hexdigest()
    ordered = sorted(groups.values(), key=lambda g: (-g["est_tokens"], g["group"]))
    return {
        "groups": ordered[:MAX_SCHEMA_GROUPS],
        "tokens": sum(g["est_tokens"] for g in ordered),
        "tool_count": len(canonical_entries),
        "hash": digest,
    }


def _rate_card(model: str) -> tuple:
    """(input, cache_read, cache_write, output) per 1M tokens; MUST match plugin.js estimatePublicCostUsd."""
    m = model.lower()
    if "opus" in m:
        return (15.0, 1.5, 18.75, 75.0)
    if "sonnet" in m:
        return (3.0, 0.30, 3.75, 15.0)
    if "haiku" in m:
        return (0.80, 0.08, 1.0, 4.0)
    if "gemini" in m:
        if any(k in m for k in ("pro", "carbon", "ultra")):
            return (1.25, 0.31, 1.25, 10.0)
        return (0.30, 0.075, 0.30, 2.50)
    if "mini" in m or "nano" in m:
        return (0.15, 0.075, 0.15, 0.60)
    if "deepseek" in m:
        return (0.27, 0.07, 0.27, 1.10)
    if any(k in m for k in ("gpt-5", "gpt-6", "astra", "claude")) or re.search(r"\bo[34]\b", m):
        return (2.50, 0.625, 2.50, 10.0)
    return _RATE_DEFAULT


def _estimate_call_cost_usd(model: Any, uncached_input: Any, cache_read: Any, cache_write: Any,
                            output_tokens: Any) -> float:
    """Public list-price estimate for one call; 0.0 when the model is unknown/empty."""
    name = model.strip() if isinstance(model, str) else ""
    if not name:
        return 0.0
    r_in, r_read, r_write, r_out = _rate_card(name)
    def n(v: Any) -> int:
        v = _num(v)
        return max(0, int(v)) if v is not None else 0
    total = (n(uncached_input) * r_in + n(cache_read) * r_read
             + n(cache_write) * r_write + n(output_tokens) * r_out)
    return total / 1_000_000.0


def apply_pre_request(rec: dict, model: Any, tool_count: Any, request: Any, now: float) -> dict:
    c = rec["cache"]
    tools = extract_tools(request)
    count = int(_num(tool_count) or 0)
    if tools is not None:
        info = analyze_schema(tools)
        if c["schema_hash"] and info["hash"] != c["schema_hash"]:
            c["schema_changes"] += 1
            c["schema_changed_pending"] = True
        c.update(schema_groups=info["groups"], schema_tokens=info["tokens"],
                 schema_tool_count=info["tool_count"], schema_hash=info["hash"])
    elif count and c["schema_tool_count"] and count != c["schema_tool_count"]:
        # truncated payload: keep the old groups/tokens, but a changed tool count is a change
        c["schema_changes"] += 1
        c["schema_changed_pending"] = True
        c["schema_tool_count"] = count
    elif count and not c["schema_tool_count"]:
        c["schema_tool_count"] = count
    c["updated_at"] = rec["updated_at"] = now
    return rec


def apply_post_request(rec: dict, turn_id: Any, model: Any, usage: Any, api_duration: Any,
                       started_at: Any, first_chunk_at: Any, ended_at: Any, now: float) -> dict:
    c = rec["cache"]
    usage = usage if isinstance(usage, dict) else {}
    input_tok = _first_int(usage, "prompt_tokens", "input_tokens")
    cached = _first_int(usage, "cache_read_tokens", "cached_tokens", "cache_read_input_tokens")
    written = _first_int(usage, "cache_write_tokens", "cache_creation_input_tokens")
    out_tok = _first_int(usage, "output_tokens", "completion_tokens")
    # prompt_tokens (ApiRequestHooksMixin) already includes cache read/write; never go negative.
    uncached = max(0, input_tok - cached - written)
    model = model if isinstance(model, str) else ""
    tid = turn_id if isinstance(turn_id, str) else (str(turn_id) if isinstance(turn_id, int) else "")
    tid = tid.strip()
    if not tid:
        rec["turns"] += 1
    elif tid not in c["turn_ids"]:
        rec["turns"] += 1
        c["turn_ids"].append(tid)
        del c["turn_ids"][:-MAX_TURN_IDS]

    hit = min(100.0, _pct(cached, input_tok))
    reason = None
    prev = c["prev_hit"]
    if prev is not None and prev >= HIT_MIN_PREV and hit <= prev - HIT_DROP_DELTA:
        if c["pending_compaction"]:
            reason = "compaction"
        elif c["schema_changed_pending"]:
            reason = "schema_changed"
        elif model and c["prev_model"] and model != c["prev_model"]:
            reason = "model_changed"
        else:
            reason = "ttl_or_prefix_miss"
    if input_tok > 0:
        c["prev_hit"] = hit
    if model:
        c["prev_model"] = model
    c["pending_compaction"] = False
    c["schema_changed_pending"] = False

    dur = _num(api_duration)
    llm_ms = round(dur * 1000) if dur is not None and dur >= 0 else None
    s, f = _num(started_at), _num(first_chunk_at)
    ttfb = round((f - s) * 1000) if s is not None and f is not None and f - s >= 0 else None
    if ttfb is not None:
        c["ttfb_sum"] += ttfb
        c["ttfb_n"] += 1
    e = _num(ended_at)
    if e is None and s is not None and dur is not None and dur >= 0:
        e = s + dur
    gen_s = None
    if e is not None and f is not None and e - f >= 0.05:
        gen_s = e - f
    elif dur is not None and dur >= 0.05:
        gen_s = float(dur)
    tps = round(out_tok / gen_s, 1) if out_tok > 0 and gen_s else None
    gen_s = round(gen_s, 4) if gen_s else None
    cost = _estimate_call_cost_usd(model, uncached, cached, written, out_tok)
    ts = next((v for v in (_num(ended_at), s) if v is not None and v > 1e9), now)

    c["api_calls"] += 1
    c["input_tokens"] += input_tok
    c["cached_tokens"] += cached
    c["cache_write_tokens"] += written
    c["output_tokens"] = int(c.get("output_tokens", 0)) + out_tok
    c["est_cost_usd"] = round(float(c.get("est_cost_usd", 0.0)) + cost, 6)
    c["recent_turns"].append({
        "call": c["api_calls"], "turn_id": tid or None, "ts": int(ts), "model": model,
        "input_tokens": input_tok, "cached_tokens": cached, "hit_pct": hit,
        "drop_reason": reason, "llm_ms": llm_ms, "ttfb_ms": ttfb,
        "output_tokens": out_tok, "tps": tps, "gen_s": gen_s,
    })
    del c["recent_turns"][:-MAX_RECENT_TURNS]
    c["updated_at"] = rec["updated_at"] = now
    return rec


def apply_tool_latency(rec: dict, tool_name: Any, duration_ms: Any) -> dict:
    ms = _num(duration_ms)
    name = _text(tool_name)
    if ms is None or ms < 0 or not name:
        return rec
    c = rec["cache"]
    lat = c["tool_latency"]
    stat = lat.get(name)
    if stat is None:
        if len(lat) >= MAX_LATENCY_TOOLS:
            return rec
        stat = lat[name] = {"calls": 0, "total_ms": 0, "max_ms": 0}
    ms = round(ms)
    stat["calls"] += 1
    stat["total_ms"] += ms
    stat["max_ms"] = max(stat["max_ms"], ms)
    c["total_tool_ms"] += ms
    if name == "terminal":
        c["terminal_ms"] += ms
    return rec


def _weighted_tps(turns: list) -> Optional[float]:
    """sum(output) / sum(generation seconds) over the last API calls (gateway-style weighted avg)."""
    sum_out, sum_gen = 0.0, 0.0
    for t in turns:
        out = t.get("output_tokens")
        gen = t.get("gen_s")
        if not isinstance(gen, (int, float)) or isinstance(gen, bool) or gen <= 0:
            tps = t.get("tps")  # records written before gen_s existed
            if isinstance(out, (int, float)) and isinstance(tps, (int, float)) and tps > 0:
                gen = out / tps
            else:
                continue
        if isinstance(out, (int, float)) and out > 0:
            sum_out += out
            sum_gen += gen
    return round(sum_out / sum_gen, 1) if sum_gen > 0 and sum_out > 0 else None


def cache_profile(rec: Optional[dict]) -> dict:
    c = empty_cache()
    c.update((rec or {}).get("cache") or {})
    turns = c["recent_turns"][-MAX_RECENT_TURNS:]
    groups = c["schema_groups"][:MAX_SCHEMA_GROUPS]
    gtotal = sum(g.get("est_tokens", 0) for g in groups)
    latency = [
        {"tool": n, "calls": s["calls"], "total_ms": s["total_ms"],
         "avg_ms": round(s["total_ms"] / s["calls"]) if s["calls"] else 0, "max_ms": s["max_ms"]}
        for n, s in c["tool_latency"].items()
    ]
    latency.sort(key=lambda t: (-t["total_ms"], t["tool"]))
    tps_vals = [t["tps"] for t in turns if isinstance(t.get("tps"), (int, float))]
    return {
        "summary": {
            "api_calls": c["api_calls"],
            "cache_hit_pct": _pct(c["cached_tokens"], c["input_tokens"]),
            "latest_hit_pct": turns[-1]["hit_pct"] if turns else None,
            "latest_drop_reason": turns[-1]["drop_reason"] if turns else None,
            "total_input_tokens": c["input_tokens"],
            "total_cached_tokens": c["cached_tokens"],
            "total_cache_write_tokens": c["cache_write_tokens"],
            "schema_tokens": c["schema_tokens"],
            "schema_tool_count": c["schema_tool_count"],
            "schema_changes": c["schema_changes"],
            "compactions": c["compactions"],
            "total_tool_ms": c["total_tool_ms"],
            "terminal_ms": c["terminal_ms"],
            "terminal_share_pct": _pct(c["terminal_ms"], c["total_tool_ms"]),
            "avg_ttfb_ms": round(c["ttfb_sum"] / c["ttfb_n"]) if c["ttfb_n"] else None,
            "total_output_tokens": int(c.get("output_tokens", 0)),
            "avg_tps": _weighted_tps(turns[-10:]),
            "latest_tps": tps_vals[-1] if tps_vals else None,
            "est_cost_usd": round(float(c.get("est_cost_usd", 0.0)), 6) if c["api_calls"] else None,
        },
        "schema_groups": [
            {"group": g["group"], "kind": g["kind"], "tool_count": g["tool_count"],
             "est_tokens": g["est_tokens"], "share_pct": _pct(g["est_tokens"], gtotal)}
            for g in groups
        ],
        "recent_turns": [dict(t) for t in turns],
        "tool_latency": latency,
    }


def merge_cache(a: dict, b: dict) -> dict:
    out = empty_cache()
    for key in ("api_calls", "input_tokens", "cached_tokens", "cache_write_tokens", "ttfb_sum",
                "ttfb_n", "schema_changes", "compactions", "total_tool_ms", "terminal_ms",
                "output_tokens"):
        out[key] = int(a.get(key, 0)) + int(b.get(key, 0))
    out["est_cost_usd"] = round(float(a.get("est_cost_usd", 0.0)) + float(b.get("est_cost_usd", 0.0)), 6)
    newer = b if b.get("updated_at", 0) >= a.get("updated_at", 0) else a
    for key in ("meta", "schema_groups", "schema_tokens", "schema_tool_count", "schema_hash",
                "prev_hit", "prev_model", "pending_compaction", "schema_changed_pending",
                "updated_at"):
        out[key] = newer.get(key, out[key])
    out["turn_ids"] = list(dict.fromkeys(list(a.get("turn_ids", [])) + list(b.get("turn_ids", []))))[-MAX_TURN_IDS:]
    out["recent_turns"] = sorted(list(a.get("recent_turns", [])) + list(b.get("recent_turns", [])),
                                 key=lambda t: t.get("ts", 0))[-MAX_RECENT_TURNS:]
    for src in (a, b):
        for name, st in src.get("tool_latency", {}).items():
            mine = out["tool_latency"].setdefault(name, {"calls": 0, "total_ms": 0, "max_ms": 0})
            mine["calls"] += st.get("calls", 0)
            mine["total_ms"] += st.get("total_ms", 0)
            mine["max_ms"] = max(mine["max_ms"], st.get("max_ms", 0))
    return out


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
    raw = raw.strip()[:SHELL_RAW_MAX]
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


def _add_media_auto(rec: dict, raw: str, now: float) -> None:
    value = canonical(raw)
    ext = os.path.splitext(re.split(r"[?#]", value)[0])[1].lower()
    _add_media(rec, "image" if ext in _IMAGE_EXT else "file", value, now)


def _scan_embedded_media(rec: dict, text: str, now: float) -> None:
    for match in _PREVIEW.finditer(text):
        _add_media_auto(rec, match.group(1), now)
    for match in _MD_IMAGE.finditer(text):
        if safe_http_url(match.group(1)):
            _add_media(rec, "image", match.group(1), now)


def _scan_result_media(rec: dict, result: Any, now: float) -> None:
    if result is None:
        return
    parsed = _parse_result(result)
    for text in _strings(parsed):
        for match in _MEDIA_LINE.finditer(text):
            _add_media(rec, "file", match.group(1), now)
        _scan_embedded_media(rec, text, now)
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
    image_path = _text(args.get("image_path"))
    if image_path:
        _touch_file(rec, image_path, "read", now)
    if name == "vision_analyze" or any(args.get(k) for k in _IMAGE_ARG_KEYS):
        for key in _IMAGE_ARG_KEYS:
            value = canonical(_text(args.get(key)))
            if value:
                _add_media(rec, "image", value, now)
    for text in _strings(args):
        _scan_embedded_media(rec, text, now)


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
    out["cache_profile"] = cache_profile(base)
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
    out["cache"] = merge_cache(a.get("cache") or {}, b.get("cache") or {})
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
    """``plugin_data_dir("session-status")``; a ``$HERMES_HOME`` folder only when Hermes isn't importable."""
    try:
        from plugins.plugin_storage import plugin_data_dir
    except ImportError:
        base = Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes")).expanduser()
        fallback = base / "plugin-data" / PLUGIN_NAME
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback
    return Path(plugin_data_dir(PLUGIN_NAME))


class MaterialStore:
    """Thread-safe, bounded store: one JSON file per session."""

    def __init__(self, root: Optional[Path] = None, max_sessions: int = MAX_SESSIONS) -> None:
        self._root = Path(root) if root is not None else None
        self.max_sessions = max_sessions
        self._lock = threading.RLock()
        self._lineage_cache: Optional[tuple] = None  # (path, mtime_ns, size, ino, data)
        self._last_prune_mono: Optional[float] = None

    @property
    def root(self) -> Path:
        if self._root is not None:
            self._root.mkdir(parents=True, exist_ok=True)
            return self._root
        return default_data_dir()

    def path_for(self, session_id: str) -> Path:
        return self.root / session_filename(session_id)

    # lineage ---------------------------------------------------------------

    def _lineage_path(self) -> Path:
        return self.root / LINEAGE_FILE

    def _read_lineage(self) -> dict:
        path = self._lineage_path()
        try:
            st = path.stat()
        except OSError:
            self._lineage_cache = None
            return {}
        sig = (str(path), st.st_mtime_ns, st.st_size, st.st_ino)
        cached = self._lineage_cache
        if cached is not None and cached[:4] == sig:
            return dict(cached[4])
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self._lineage_cache = None
            return {}
        if not isinstance(data, dict):
            self._lineage_cache = None
            return {}
        clean = {k: v for k, v in data.items() if isinstance(k, str) and isinstance(v, str)}
        self._lineage_cache = (*sig, clean)
        return dict(clean)

    def _write_lineage(self, lineage: dict) -> None:
        while len(lineage) > MAX_LINEAGE:
            lineage.pop(next(iter(lineage)))
        self._lineage_cache = None
        self._atomic_write(self._lineage_path(), lineage)

    @staticmethod
    def _resolve(lineage: dict, sid: str) -> str:
        seen = set()
        while sid in lineage and sid not in seen:
            seen.add(sid)
            sid = lineage[sid]
        return sid

    def resolve_root(self, session_id: str) -> str:
        with self._lock:
            return self._resolve(self._read_lineage(), str(session_id)) if session_id else ""

    def _link(self, lineage: dict, alias: str, root: str) -> bool:
        if not alias or alias == root or lineage.get(alias) == root:
            return False
        lineage.pop(alias, None)  # re-insert so recent links survive the cap
        lineage[alias] = root
        return True

    # records ---------------------------------------------------------------

    def _read(self, session_id: str) -> dict:
        try:
            data = json.loads(self.path_for(session_id).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return empty_record()
        if not isinstance(data, dict):
            return empty_record()
        rec = empty_record()
        rec.update({k: v for k, v in data.items() if k in rec})
        cache = empty_cache()
        if isinstance(rec.get("cache"), dict):
            cache.update(rec["cache"])
        rec["cache"] = cache
        return rec

    def _atomic_write(self, target: Path, obj: Any) -> None:
        root = self.root
        fd, tmp = tempfile.mkstemp(dir=root, prefix=".tmp-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(obj, fh, ensure_ascii=False)
                fh.flush()
            os.chmod(tmp, FILE_MODE)
            os.replace(tmp, target)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def _write(self, session_id: str, rec: dict) -> None:
        root = self.root
        target = root / session_filename(session_id)
        is_new = not target.exists()
        self._atomic_write(target, rec)
        now = time.monotonic()
        if is_new or self._last_prune_mono is None or now - self._last_prune_mono >= PRUNE_INTERVAL_S:
            self._last_prune_mono = now
            self._prune(root)

    def _prune(self, root: Path) -> None:
        files = []
        for p in root.glob("*.json"):
            if p.name == LINEAGE_FILE:
                continue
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

    def _update(self, session_id: str, fn: Callable[[dict], Any], conversation_id: str = "") -> None:
        """Read-modify-write the root record for ``session_id`` (aliases resolved)."""
        with self._lock:
            lineage = self._read_lineage()
            sid = str(session_id or "")
            conv = f"conv:{conversation_id}" if conversation_id else ""
            if not sid and conv:
                sid = lineage.get(conv, "")
            if not sid:
                return
            root = self._resolve(lineage, sid)
            if conv and self._link(lineage, conv, root):
                self._write_lineage(lineage)
            rec = self._read(root)
            fn(rec)
            self._write(root, rec)

    def record_tool_call(self, session_id: str, tool_name: Any, args: Any, result: Any = None,
                         duration_ms: Any = None, conversation_id: str = "") -> None:
        def fn(rec: dict) -> None:
            apply_tool_call(rec, tool_name, args, result)
            apply_tool_latency(rec, tool_name, duration_ms)

        self._update(session_id, fn, conversation_id)

    def record_session_start(self, session_id: str, model: Any = "", platform: Any = "") -> None:
        """Initialise session metadata only; never counts a turn."""
        def fn(rec: dict) -> None:
            meta = rec["cache"]["meta"]
            if isinstance(model, str) and model:
                meta["model"] = model[:200]
            if isinstance(platform, str) and platform:
                meta["platform"] = platform[:100]
            rec["updated_at"] = time.time()

        self._update(session_id, fn)

    def record_pre_request(self, session_id: str, model: Any = "", tool_count: Any = 0,
                           request: Any = None) -> None:
        self._update(session_id, lambda r: apply_pre_request(r, model, tool_count, request, time.time()))

    def record_post_request(self, session_id: str, turn_id: Any = "", model: Any = "", usage: Any = None,
                            api_duration: Any = None, started_at: Any = None, first_chunk_at: Any = None,
                            ended_at: Any = None) -> None:
        self._update(session_id, lambda r: apply_post_request(
            r, turn_id, model, usage, api_duration, started_at, first_chunk_at, ended_at, time.time()))

    def record_compaction(self, session_id: str, old_session_id: str = "") -> None:
        with self._lock:
            lineage = self._read_lineage()
            new = str(session_id or "")
            old = str(old_session_id or "")
            if not new and not old:
                return
            root = self._resolve(lineage, old or new)
            if new and new != root:
                orphan = None
                if self._link(lineage, new, root):
                    self._write_lineage(lineage)
                    orphan = self._read(new) if self.path_for(new).exists() else None
            else:
                orphan = None
            rec = self._read(root)
            if orphan is not None:
                rec = merge_records(rec, orphan)
                rec["cache"]["pending_compaction"] = False
                try:
                    self.path_for(new).unlink()
                except OSError:
                    pass
            rec["cache"]["compactions"] += 1
            rec["cache"]["pending_compaction"] = True
            rec["cache"]["updated_at"] = rec["updated_at"] = time.time()
            self._write(root, rec)

    def load(self, *session_ids: str) -> dict:
        """Payload for the first id, or the merge of every non-empty id given."""
        with self._lock:
            lineage = self._read_lineage()
            roots = dict.fromkeys(self._resolve(lineage, s) for s in session_ids if s)
            recs = [self._read(s) for s in roots]
        merged = empty_record()
        for rec in recs:
            merged = merge_records(merged, rec)
        return to_payload(merged)

    def clear(self, session_id: str) -> bool:
        with self._lock:
            lineage = self._read_lineage()
            root = self._resolve(lineage, session_id)
            aliases = [k for k in lineage if k == session_id or self._resolve(lineage, k) == root]
            if aliases:
                for k in aliases:
                    lineage.pop(k, None)
                self._write_lineage(lineage)
            try:
                self.path_for(root).unlink()
                return True
            except OSError:
                return False


_default_store = MaterialStore()


def get_store() -> MaterialStore:
    return _default_store
