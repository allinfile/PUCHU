"""
Routines: named sequences of tool calls, e.g. "morning mode".

    saveRoutine   — create/replace a routine: {name, steps: [{tool, args}, ...]}
    runRoutine    — run a routine's steps in order, stopping at the first error
    listRoutines  — list saved routines
    deleteRoutine — delete a routine

Safety rules:
  * Steps cannot use dangerous tools (power actions, permanent delete, running
    Python scripts, or nesting another routine). These always need a live,
    spoken confirmation, which a saved routine cannot give.
  * Each step's tool must exist in the agent registry.
Routines are stored in ~/.puchu/routines.json.
"""

from __future__ import annotations

from typing import Any, Dict, List

from .registry import TOOLS, ToolError, register
from .storage import load_json, save_json

ROUTINES_FILE = "routines.json"

# Tools a routine may never run, even though they exist in the registry.
BLOCKED_IN_ROUTINES = {
    "requestPowerAction",
    "executePowerAction",
    "runPythonScript",
    "deleteFile",  # permanent deletes need confirmation; keep it out of routines
    "saveRoutine",
    "runRoutine",
    "deleteRoutine",
}


def _load() -> Dict[str, List[Dict[str, Any]]]:
    data = load_json(ROUTINES_FILE, {})
    return data if isinstance(data, dict) else {}


def _validate_steps(steps: Any) -> List[Dict[str, Any]]:
    if not isinstance(steps, list) or not steps:
        raise ToolError("A routine needs a non-empty 'steps' list.")
    clean: List[Dict[str, Any]] = []
    for i, step in enumerate(steps, start=1):
        if not isinstance(step, dict) or not isinstance(step.get("tool"), str):
            raise ToolError(f"Step {i} must be an object with a 'tool' name.")
        tool = step["tool"]
        if tool in BLOCKED_IN_ROUTINES:
            raise ToolError(f"Step {i}: '{tool}' cannot be used inside a routine.")
        if tool not in TOOLS:
            raise ToolError(f"Step {i}: unknown tool '{tool}'.")
        args = step.get("args") or {}
        if not isinstance(args, dict):
            raise ToolError(f"Step {i}: 'args' must be an object.")
        clean.append({"tool": tool, "args": args})
    return clean


@register("saveRoutine")
def save_routine(args: Dict[str, Any]) -> Dict[str, Any]:
    name = str(args.get("name") or "").strip().lower()
    if not name:
        raise ToolError("A routine needs a 'name'.")
    steps = _validate_steps(args.get("steps"))
    routines = _load()
    routines[name] = steps
    save_json(ROUTINES_FILE, routines)
    return {"result": f"Saved routine '{name}' with {len(steps)} step(s)."}


@register("runRoutine")
def run_routine(args: Dict[str, Any]) -> Dict[str, Any]:
    name = str(args.get("name") or "").strip().lower()
    routines = _load()
    if name not in routines:
        raise ToolError(f"No routine named '{name}'. Use listRoutines to see saved ones.")

    outputs: List[str] = []
    for i, step in enumerate(routines[name], start=1):
        tool = step["tool"]
        if tool in BLOCKED_IN_ROUTINES or tool not in TOOLS:
            # Re-check at run time in case the registry or file changed.
            raise ToolError(f"Routine '{name}' stopped: step {i} ('{tool}') is not allowed.")
        try:
            out = TOOLS[tool](step["args"])
        except ToolError as e:
            raise ToolError(f"Routine '{name}' stopped at step {i} ({tool}): {e.message}")
        text = out.get("result", "") if isinstance(out, dict) else str(out)
        outputs.append(f"{i}. {tool}: {text}")
    return {"result": f"Routine '{name}' finished.\n" + "\n".join(outputs)}


@register("listRoutines")
def list_routines(args: Dict[str, Any]) -> Dict[str, Any]:
    routines = _load()
    if not routines:
        return {"result": "No routines saved.", "routines": []}
    names = sorted(routines)
    return {
        "result": "; ".join(f"{n} ({len(routines[n])} steps)" for n in names),
        "routines": names,
    }


@register("deleteRoutine")
def delete_routine(args: Dict[str, Any]) -> Dict[str, Any]:
    name = str(args.get("name") or "").strip().lower()
    routines = _load()
    if name not in routines:
        raise ToolError(f"No routine named '{name}'.")
    del routines[name]
    save_json(ROUTINES_FILE, routines)
    return {"result": f"Deleted routine '{name}'."}
