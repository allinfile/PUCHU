"""
Focus sessions (Pomodoro-style): alternating work and break timers.

    startFocus  — schedule N work blocks with breaks between them, e.g.
                  4 x 25 minutes work with 5 minute breaks.
    stopFocus   — cancel every pending focus reminder.

Built on the reminder system (tools_reminders), so each work or break
boundary pops a reminder. Starting a new session replaces the old one.
"""

from __future__ import annotations

import threading
from typing import Any, Dict, List

from .registry import TOOLS, ToolError, register

_lock = threading.Lock()
_pending_ids: List[int] = []


def _clamp(value: Any, default: int, low: int, high: int, name: str) -> int:
    if value is None:
        return default
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise ToolError(f"'{name}' must be a whole number.")
    return max(low, min(high, number))


def _cancel_all_locked() -> int:
    cancelled = 0
    for rid in _pending_ids:
        try:
            TOOLS["cancelReminder"]({"id": rid})
            cancelled += 1
        except ToolError:
            pass  # already fired or cancelled
    _pending_ids.clear()
    return cancelled


@register("startFocus")
def start_focus(args: Dict[str, Any]) -> Dict[str, Any]:
    work = _clamp(args.get("work_minutes"), 25, 1, 120, "work_minutes")
    rest = _clamp(args.get("break_minutes"), 5, 1, 60, "break_minutes")
    cycles = _clamp(args.get("cycles"), 4, 1, 8, "cycles")

    # Build (minutes-from-now, message) events; cumulative so each fires on time.
    events: List[tuple] = []
    t = 0
    for i in range(1, cycles + 1):
        t += work
        if i < cycles:
            events.append((t, f"Focus block {i} of {cycles} done. Take a {rest} minute break."))
            t += rest
            events.append((t, f"Break over. Starting focus block {i + 1} of {cycles}."))
        else:
            events.append((t, f"All {cycles} focus blocks done. Great work!"))

    with _lock:
        _cancel_all_locked()
        for minutes, message in events:
            out = TOOLS["setReminder"]({"message": message, "minutes": minutes})
            _pending_ids.append(out["id"])

    total = cycles * work + (cycles - 1) * rest
    return {
        "result": (
            f"Focus session started: {cycles} x {work} min work with {rest} min breaks "
            f"({total} min total)."
        )
    }


@register("stopFocus")
def stop_focus(args: Dict[str, Any]) -> Dict[str, Any]:
    with _lock:
        cancelled = _cancel_all_locked()
    if cancelled == 0:
        return {"result": "No focus session is running."}
    return {"result": f"Focus session stopped ({cancelled} pending reminder(s) cancelled)."}
