"""
Small JSON-file storage for user data owned by the desktop agent.

Files live in ~/.puchu/ (override with the PUCHU_DATA_DIR environment
variable). Writes go to a temp file and are renamed into place, so a crash
mid-write cannot leave a truncated file behind.
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any

_lock = threading.Lock()


def data_dir() -> Path:
    override = os.environ.get("PUCHU_DATA_DIR")
    base = Path(override) if override else Path.home() / ".puchu"
    base.mkdir(parents=True, exist_ok=True)
    return base


def load_json(name: str, default: Any) -> Any:
    path = data_dir() / name
    if not path.exists():
        return default
    try:
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, json.JSONDecodeError):
        return default


def save_json(name: str, value: Any) -> None:
    path = data_dir() / name
    tmp = path.with_suffix(path.suffix + ".tmp")
    with _lock:
        with tmp.open("w", encoding="utf-8") as fh:
            json.dump(value, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
