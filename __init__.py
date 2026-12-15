"""session-status plugin: records what each session touched, for the status panel."""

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
        key = _session_key(kwargs)
        if key:
            materials.get_store().record_session_start(key)
    except Exception as exc:
        logger.debug("session-status: on_session_start failed: %s", exc)


def _post_tool_call(tool_name: str = "", args: Any = None, result: Any = None, **kwargs: Any) -> None:
    try:
        key = _session_key(kwargs)
        if key and tool_name:
            materials.get_store().record_tool_call(key, tool_name, args, result)
    except Exception as exc:
        logger.debug("session-status: post_tool_call failed: %s", exc)


def register(ctx) -> None:
    ctx.register_hook("on_session_start", _on_session_start)
    ctx.register_hook("post_tool_call", _post_tool_call)
