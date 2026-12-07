"""
Reminders and timers.

    setReminder     — schedule a reminder after N minutes/seconds, or at a clock time (HH:MM).
    listReminders   — show pending reminders.
    cancelReminder  — cancel a pending reminder by id.

When a reminder fires, a background thread shows a native message box on
Windows (non-blocking, so several reminders can pop up independently) and
logs it. Reminders live in memory: they are lost if the agent restarts.
"""

from __future__ import annotations

import itertools
import logging
import platform
import threading
import time
from datetime import datetime, timedelta
from typing import Any, Dict, Optional

from .registry import ToolError, register

log = logging.getLogger("puchu.desktop.reminders")

_lock = threading.Lock()
_ids = itertools.count(1)
# id -> {"id", "message", "due": epoch, "timer": threading.Timer}
_reminders: Dict[int, Dict[str, Any]] = {}


def _notify(message: str) -> None:
    """Show the reminder to the user. Never raises."""
    log.info("REMINDER fired: %s", message)
    if platform.system() != "Windows":
        return
    try:
        import ctypes

        # MB_OK | MB_ICONINFORMATION | MB_SETFOREGROUND | MB_TOPMOST
        flags = 0x00000000 | 0x00000040 | 0x00010000 | 0x00040000
        ctypes.windll.user32.MessageBoxW(None, message, "PUCHU Reminder", flags)
    except Exception as e:  # noqa: BLE001
        log.warning("Could not show reminder popup: %s", e)


def _fire(reminder_id: int) -> None:
    with _lock:
        item = _reminders.pop(reminder_id, None)
    if item is None:  # cancelled in the meantime
        return
    # Show on its own thread so MessageBox blocking does not hold the timer thread.
    threading.Thread(target=_notify, args=(item["message"],), daemon=True).start()


def _seconds_until_clock(hhmm: str) -> float:
    try:
        hour, minute = (int(p) for p in hhmm.strip().split(":"))
        if not (0 <= hour <= 23 and 0 <= minute <= 59):
            raise ValueError
    except ValueError:
        raise ToolError("'at' must be a 24-hour time like '14:30'.")
    now = datetime.now()
    target = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if target <= now:
        target += timedelta(days=1)  # time already passed today -> tomorrow
    return (target - now).total_seconds()


def _fmt_due(due: float) -> str:
    return datetime.fromtimestamp(due).strftime("%H:%M")


@register("setReminder")
def set_reminder(args: Dict[str, Any]) -> Dict[str, Any]:
    message = str(args.get("message") or "").strip()
    if not message:
        raise ToolError("A reminder needs a 'message'.")

    at = args.get("at")
    minutes = args.get("minutes")
    seconds = args.get("seconds")

    if at:
        delay = _seconds_until_clock(str(at))
    elif minutes is not None:
        try:
            delay = float(minutes) * 60
        except (TypeError, ValueError):
            raise ToolError("'minutes' must be a number.")
    elif seconds is not None:
        try:
            delay = float(seconds)
        except (TypeError, ValueError):
            raise ToolError("'seconds' must be a number.")
    else:
        raise ToolError("Give 'minutes', 'seconds' or 'at' (HH:MM) for the reminder.")

    if delay <= 0:
        raise ToolError("The reminder time must be in the future.")
    if delay > 7 * 24 * 3600:
        raise ToolError("Reminders can be at most 7 days away.")

    with _lock:
        reminder_id = next(_ids)
        due = time.time() + delay
        timer = threading.Timer(delay, _fire, args=(reminder_id,))
        timer.daemon = True
        _reminders[reminder_id] = {"id": reminder_id, "message": message, "due": due, "timer": timer}
        timer.start()

    return {
        "result": f"Reminder #{reminder_id} set for {_fmt_due(due)}: {message}",
        "id": reminder_id,
        "due_time": _fmt_due(due),
    }


@register("listReminders")
def list_reminders(args: Dict[str, Any]) -> Dict[str, Any]:
    with _lock:
        items = sorted(_reminders.values(), key=lambda r: r["due"])
    if not items:
        return {"result": "No pending reminders.", "reminders": []}
    rows = [{"id": r["id"], "due_time": _fmt_due(r["due"]), "message": r["message"]} for r in items]
    text = "; ".join(f"#{r['id']} at {r['due_time']}: {r['message']}" for r in rows)
    return {"result": text, "reminders": rows}


@register("cancelReminder")
def cancel_reminder(args: Dict[str, Any]) -> Dict[str, Any]:
    raw: Optional[Any] = args.get("id")
    try:
        reminder_id = int(raw)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        raise ToolError("Give the reminder 'id' to cancel.")
    with _lock:
        item = _reminders.pop(reminder_id, None)
    if item is None:
        raise ToolError(f"No pending reminder with id {reminder_id}.")
    item["timer"].cancel()
    return {"result": f"Cancelled reminder #{reminder_id}: {item['message']}"}
