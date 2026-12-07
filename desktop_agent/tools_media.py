"""
Media playback control via the system media keys (Windows).

Works with whichever app currently owns the media session: Spotify, YouTube
in a browser, VLC, Windows Media Player, etc.

    mediaPlayPause, mediaNext, mediaPrevious, mediaStop
"""

from __future__ import annotations

import platform
from typing import Any, Dict

from .registry import ToolError, register
from .tools_pc import _press_vk

VK_MEDIA_NEXT_TRACK = 0xB0
VK_MEDIA_PREV_TRACK = 0xB1
VK_MEDIA_STOP = 0xB2
VK_MEDIA_PLAY_PAUSE = 0xB3


def _require_windows() -> None:
    if platform.system() != "Windows":
        raise ToolError("Media control is only supported on Windows.")


def _send(vk: int, done_text: str) -> Dict[str, Any]:
    _require_windows()
    _press_vk(vk)
    return {"result": done_text}


@register("mediaPlayPause")
def media_play_pause(args: Dict[str, Any]) -> Dict[str, Any]:
    return _send(VK_MEDIA_PLAY_PAUSE, "Toggled play/pause.")


@register("mediaNext")
def media_next(args: Dict[str, Any]) -> Dict[str, Any]:
    return _send(VK_MEDIA_NEXT_TRACK, "Skipped to the next track.")


@register("mediaPrevious")
def media_previous(args: Dict[str, Any]) -> Dict[str, Any]:
    return _send(VK_MEDIA_PREV_TRACK, "Went to the previous track.")


@register("mediaStop")
def media_stop(args: Dict[str, Any]) -> Dict[str, Any]:
    return _send(VK_MEDIA_STOP, "Stopped playback.")
