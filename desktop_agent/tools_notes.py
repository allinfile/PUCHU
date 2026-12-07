"""
Notes and to-do list, saved to ~/.puchu/notes.json (persistent).

    addNote       — add a note or a to-do item
    listNotes     — list notes (optionally only open to-dos)
    completeNote  — mark a to-do as done
    deleteNote    — delete a note
"""

from __future__ import annotations

import time
from typing import Any, Dict, List

from .registry import ToolError, register
from .storage import load_json, save_json

NOTES_FILE = "notes.json"


def _load() -> List[Dict[str, Any]]:
    data = load_json(NOTES_FILE, [])
    return data if isinstance(data, list) else []


def _next_id(notes: List[Dict[str, Any]]) -> int:
    return max((int(n.get("id", 0)) for n in notes), default=0) + 1


def _find(notes: List[Dict[str, Any]], note_id: Any) -> Dict[str, Any]:
    try:
        wanted = int(note_id)
    except (TypeError, ValueError):
        raise ToolError("Give a numeric note 'id'.")
    for n in notes:
        if int(n.get("id", -1)) == wanted:
            return n
    raise ToolError(f"No note with id {wanted}.")


def _fmt(n: Dict[str, Any]) -> str:
    mark = "[x]" if n.get("done") else "[ ]" if n.get("todo") else "-"
    return f"#{n['id']} {mark} {n['text']}"


@register("addNote")
def add_note(args: Dict[str, Any]) -> Dict[str, Any]:
    text = str(args.get("text") or "").strip()
    if not text:
        raise ToolError("A note needs 'text'.")
    notes = _load()
    note = {
        "id": _next_id(notes),
        "text": text,
        "todo": bool(args.get("todo", False)),
        "done": False,
        "created": time.strftime("%Y-%m-%d %H:%M"),
    }
    notes.append(note)
    save_json(NOTES_FILE, notes)
    kind = "To-do" if note["todo"] else "Note"
    return {"result": f"{kind} #{note['id']} saved: {text}", "id": note["id"]}


@register("listNotes")
def list_notes(args: Dict[str, Any]) -> Dict[str, Any]:
    notes = _load()
    if args.get("open_todos_only"):
        notes = [n for n in notes if n.get("todo") and not n.get("done")]
    if not notes:
        return {"result": "No notes found.", "notes": []}
    return {"result": "; ".join(_fmt(n) for n in notes), "notes": notes}


@register("completeNote")
def complete_note(args: Dict[str, Any]) -> Dict[str, Any]:
    notes = _load()
    note = _find(notes, args.get("id"))
    note["todo"] = True
    note["done"] = True
    save_json(NOTES_FILE, notes)
    return {"result": f"Marked #{note['id']} as done: {note['text']}"}


@register("deleteNote")
def delete_note(args: Dict[str, Any]) -> Dict[str, Any]:
    notes = _load()
    note = _find(notes, args.get("id"))
    notes = [n for n in notes if n is not note]
    save_json(NOTES_FILE, notes)
    return {"result": f"Deleted note #{note['id']}: {note['text']}"}
