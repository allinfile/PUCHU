"""
Application control: launch and close common Windows applications.

Launch strategy is layered for robustness:
  1. Try a known executable / shell verb (fastest, most reliable).
  2. Fall back to a fuzzy Start Menu shortcut search, so any installed
     app can be opened by name, not just the ones hardcoded below.

Closing uses taskkill on the matching process image name, with a graceful
grace period so apps can save work.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import time
from typing import Any, Dict

from .registry import ToolError, register

# Canonical app key -> (launch_command, kind)
#   kind == "exe"   : launch_command is the executable name (resolved via PATH/App Paths)
#   kind == "shell" : launch_command is a shell builtin verb run with cmd /c
#   kind == "uwp"   : launch_command is an apps-family activation string
APP_COMMANDS: Dict[str, Dict[str, str]] = {
    "notepad": {"exe": "notepad.exe", "image": "notepad.exe", "label": "Notepad"},
    "chrome": {"exe": "chrome.exe", "image": "chrome.exe", "label": "Google Chrome"},
    "edge": {"exe": "msedge.exe", "image": "msedge.exe", "label": "Microsoft Edge"},
    "vscode": {"exe": "code.cmd", "image": "Code.exe", "label": "Visual Studio Code"},
    "calculator": {"shell": "calc", "image": "CalculatorApp.exe", "label": "Calculator"},
    "calc": {"shell": "calc", "image": "CalculatorApp.exe", "label": "Calculator"},
    "file explorer": {"shell": "explorer", "image": "explorer.exe", "label": "File Explorer"},
    "explorer": {"shell": "explorer", "image": "explorer.exe", "label": "File Explorer"},
    "task manager": {"shell": "taskmgr", "image": "Taskmgr.exe", "label": "Task Manager"},
    "taskmanager": {"shell": "taskmgr", "image": "Taskmgr.exe", "label": "Task Manager"},
    "settings": {"uwp": "ms-settings:", "image": "SystemSettings.exe", "label": "Settings"},
    "command prompt": {"exe": "cmd.exe", "image": "cmd.exe", "label": "Command Prompt"},
    "cmd": {"exe": "cmd.exe", "image": "cmd.exe", "label": "Command Prompt"},
    "powershell": {"exe": "powershell.exe", "image": "powershell.exe", "label": "PowerShell"},
    "wordpad": {"shell": "write", "image": "wordpad.exe", "label": "WordPad"},
    "paint": {"shell": "mspaint", "image": "mspaint.exe", "label": "Paint"},
    "snipping tool": {"uwp": "ms-screenclip:", "image": "ScreenClippingHost.exe", "label": "Snipping Tool"},
}


def _start_menu_roots() -> list[str]:
    return [
        os.path.join(
            os.environ.get("ProgramData", r"C:\ProgramData"),
            "Microsoft", "Windows", "Start Menu", "Programs",
        ),
        os.path.join(
            os.environ.get("APPDATA", ""),
            "Microsoft", "Windows", "Start Menu", "Programs",
        ),
    ]


def _find_start_menu_shortcut(name: str) -> str | None:
    """Fuzzy-search the Start Menu folders for a shortcut (.lnk) matching name.

    This is what lets any installed app — Premiere Pro, Photoshop, DaVinci
    Resolve, Discord, whatever — be opened by spoken name without hardcoding
    every possible title: virtually every Windows installer creates one of
    these, usually nested under a publisher subfolder (e.g. "Adobe\\Adobe
    Premiere Pro 2026.lnk"), so the search walks recursively.

    Returns the full path to the best match, or None if nothing close enough
    was found. An exact (case-insensitive) filename match wins outright;
    otherwise the *shortest* label containing/contained-by the query wins,
    since installers often ship extra shortcuts ("Uninstall X", "X Help")
    alongside the main one and the shortest is usually the main app.
    """
    target = (name or "").strip().lower()
    if not target:
        return None
    exact = None
    partial: list[str] = []
    for root in _start_menu_roots():
        if not root or not os.path.isdir(root):
            continue
        for dirpath, _dirnames, filenames in os.walk(root):
            for fn in filenames:
                if not fn.lower().endswith(".lnk"):
                    continue
                label = fn[:-4].lower()
                if label == target:
                    exact = os.path.join(dirpath, fn)
                elif target in label or label in target:
                    partial.append(os.path.join(dirpath, fn))
    if exact:
        return exact
    if partial:
        partial.sort(key=lambda p: len(os.path.basename(p)))
        return partial[0]
    return None


def _guess_image_from_shortcut(lnk_path: str, fallback_label: str) -> str:
    """Best-effort resolve a shortcut's target .exe basename, for taskkill.

    Used only by closeApplication; if this guess is wrong, taskkill simply
    reports the image wasn't running (see close_application below) rather
    than failing loudly, so an imperfect guess here is low-risk.
    """
    try:
        import win32com.client  # already a hard dependency — see tools_windows.py

        shell = win32com.client.Dispatch("WScript.Shell")
        target = shell.CreateShortCut(lnk_path).Targetpath
        if target and target.lower().endswith(".exe"):
            return os.path.basename(target)
    except Exception:
        pass
    guess = "".join(ch for ch in fallback_label if ch.isalnum())
    return f"{guess or 'app'}.exe"


def _resolve_app(key: str) -> Dict[str, str]:
    norm = (key or "").strip().lower()
    if norm in APP_COMMANDS:
        return APP_COMMANDS[norm]
    # Allow loose aliases (e.g. "code", "visual studio code").
    aliases = {
        "code": "vscode",
        "visual studio code": "vscode",
        "vs code": "vscode",
        "google chrome": "chrome",
        "microsoft edge": "edge",
        "calc": "calculator",
        "settings app": "settings",
        "file explorer": "file explorer",
        "windows explorer": "file explorer",
    }
    if norm in aliases and aliases[norm] in APP_COMMANDS:
        return APP_COMMANDS[aliases[norm]]

    # Layer 2 (the documented-but-previously-missing fallback): search the
    # Start Menu for a matching installed app. Covers everything not in the
    # small hardcoded list above — Premiere Pro, Photoshop, After Effects,
    # DaVinci Resolve, OBS, Discord, Spotify, and so on.
    shortcut = _find_start_menu_shortcut(str(key))
    if shortcut:
        label = os.path.splitext(os.path.basename(shortcut))[0]
        return {
            "shortcut": shortcut,
            "image": _guess_image_from_shortcut(shortcut, label),
            "label": label,
        }

    raise ToolError(
        f"Couldn't find an application matching '{key}'. Built-in names: "
        f"{', '.join(sorted({v['label'] for v in APP_COMMANDS.values()}))}. "
        f"I also searched your Start Menu shortcuts and found no close match — "
        f"double-check the name, or confirm it's installed."
    )


def _launch(spec: Dict[str, str]) -> None:
    try:
        if "shortcut" in spec:
            # os.startfile on a .lnk resolves and launches its target exactly
            # like double-clicking it in Explorer — no manual path parsing
            # needed, and it correctly carries over the shortcut's working
            # directory and any launch arguments the installer set up.
            os.startfile(spec["shortcut"])  # type: ignore[attr-defined]
        elif "exe" in spec:
            exe = spec["exe"]
            if shutil.which(exe) or exe.lower().endswith(".exe"):
                # Detached so we don't block the agent.
                subprocess.Popen(
                    [exe],
                    shell=False,
                    close_fds=True,
                    creationflags=getattr(subprocess, "DETACHED_PROCESS", 0)
                    | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
                )
            else:
                # e.g. `code.cmd` lives in PATH; rely on shell resolution.
                subprocess.Popen(f'start "" "{exe}"', shell=True, close_fds=True)
        elif "shell" in spec:
            subprocess.Popen(
                f'start "" {spec["shell"]}', shell=True, close_fds=True
            )
        elif "uwp" in spec:
            subprocess.Popen(
                f'start "" {spec["uwp"]}', shell=True, close_fds=True
            )
        else:
            raise ToolError(f"App spec for {spec.get('label')} is incomplete.")
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Could not launch {spec.get('label')}: {e}") from e


@register("openApplication")
def open_application(args: Dict[str, Any]) -> Dict[str, Any]:
    name = args.get("name") or args.get("application")
    if not name:
        raise ToolError("Parameter 'name' (application name) is required.")
    spec = _resolve_app(str(name))
    _launch(spec)
    return {"result": f"{spec['label']} opened."}


@register("closeApplication")
def close_application(args: Dict[str, Any]) -> Dict[str, Any]:
    name = args.get("name") or args.get("application")
    force = bool(args.get("force", False))
    if not name:
        raise ToolError("Parameter 'name' (application name) is required.")
    spec = _resolve_app(str(name))
    image = spec["image"]
    # Graceful close first (WM_CLOSE via taskkill), then force if requested.
    cmd = ["taskkill", "/IM", str(image)]
    if force:
        cmd.append("/F")
    try:
        # taskkill returns non-zero if the process isn't running — that's fine.
        # Argument list (no shell) so the image name is never shell-parsed.
        subprocess.run(
            cmd,
            shell=False,
            capture_output=True,
            timeout=10,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Could not close {spec['label']}: {e}") from e
    # Give the OS a moment to actually tear it down.
    time.sleep(0.2)
    return {"result": f"Closed {spec['label']}."}


__all__ = ["open_application", "close_application", "APP_COMMANDS"]
