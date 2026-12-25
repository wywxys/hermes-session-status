"""Dashboard API for session-status, mounted at /api/plugins/session-status/."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

from fastapi import APIRouter, Query


def _load_materials():
    name = "session_status_materials"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(
        name, Path(__file__).resolve().parent.parent / "materials.py"
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


materials = _load_materials()
router = APIRouter()

VERSION = "1.1.1"


@router.get("/health")
def health() -> dict:
    return {"ok": True, "plugin": "session-status", "version": VERSION}


@router.get("/materials")
def get_materials(
    session_id: str = Query("", max_length=512),
    stored_session_id: str = Query("", max_length=512),
) -> dict:
    return materials.get_store().load(session_id, stored_session_id)


@router.delete("/materials")
def delete_materials(session_id: str = Query(..., max_length=512)) -> dict:
    return {"ok": True, "cleared": materials.get_store().clear(session_id)}
