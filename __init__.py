"""session-status plugin: records what each session touched, plus cache, schema and latency diagnostics."""

from __future__ import annotations

import importlib.util
import logging
import sys
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)


def _load_materials():
    try:
        from . import materials  # type: ignore[import-not-found]

        return materials
    except ImportError:
        name = "session_status_materials"
        if name in sys.modules:
            return sys.modules[name]
        spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name("materials.py"))
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)
        return module


materials = _load_materials()


def _session_key(kwargs: dict) -> str:
    return str(kwargs.get("session_id") or kwargs.get("task_id") or "")


def _on_session_start(**kwargs: Any) -> None:
    try:
        key = str(kwargs.get("session_id") or "")
        if key:
            materials.get_store().record_session_start(key, kwargs.get("model"), kwargs.get("platform"))
    except Exception as exc:
        logger.debug("session-status: on_session_start failed: %s", exc)


def _pre_api_request(**kwargs: Any) -> None:
    try:
        key = _session_key(kwargs)
        if key:
            materials.get_store().record_pre_request(
                key, kwargs.get("model"), kwargs.get("tool_count"), kwargs.get("request"))
    except Exception as exc:
        logger.debug("session-status: pre_api_request failed: %s", exc)


def _post_api_request(**kwargs: Any) -> None:
    try:
        key = _session_key(kwargs)
        if not key:
            return
        usage = kwargs.get("usage")
        if not isinstance(usage, dict):
            response = kwargs.get("response")
            usage = response.get("usage") if isinstance(response, dict) else None
        materials.get_store().record_post_request(
            key, kwargs.get("turn_id"), kwargs.get("model"), usage, kwargs.get("api_duration"),
            kwargs.get("started_at"), kwargs.get("first_chunk_at"), kwargs.get("ended_at"))
    except Exception as exc:
        logger.debug("session-status: post_api_request failed: %s", exc)


def _post_tool_call(tool_name: str = "", args: Any = None, result: Any = None, **kwargs: Any) -> None:
    try:
        key = _session_key(kwargs)
        conv = kwargs.get("conversation_id")
        conv = conv if isinstance(conv, str) else ""
        if (key or conv) and tool_name:
            materials.get_store().record_tool_call(
                key, tool_name, args, result, kwargs.get("duration_ms"), conv)
    except Exception as exc:
        logger.debug("session-status: post_tool_call failed: %s", exc)


def _post_compaction(**kwargs: Any) -> None:
    try:
        new = str(kwargs.get("session_id") or "")
        old = str(kwargs.get("old_session_id") or "")
        if new or old:
            materials.get_store().record_compaction(new, old)
    except Exception as exc:
        logger.debug("session-status: post_compaction failed: %s", exc)


def register(ctx) -> None:
    ctx.register_hook("on_session_start", _on_session_start)
    ctx.register_hook("pre_api_request", _pre_api_request)
    ctx.register_hook("post_api_request", _post_api_request)
    ctx.register_hook("post_tool_call", _post_tool_call)
    ctx.register_hook("post_compaction", _post_compaction)
