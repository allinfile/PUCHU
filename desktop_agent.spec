# -*- mode: python ; coding: utf-8 -*-
"""
PyInstaller spec for the DEBABRATA Desktop Control Agent.

Produces a self-contained onedir bundle (debabrata-agent/debabrata-agent.exe) with an
embedded Python runtime — the target machine needs no Python installed.

Notes:
- registry.load_all() imports the tool modules dynamically (importlib), so each
  must be listed as a hiddenimport or PyInstaller will not bundle it.
- pywin32 / pycaw / comtypes have runtime-only submodules that also need to be
  declared explicitly.
- Playwright is intentionally NOT bundled here: its ~300MB Chromium is only used
  by the optional desktopBrowser* tools, whose imports are lazy and degrade
  gracefully. Every other capability works without it.
- console=False → the agent runs with no console window (silent background).
"""

from PyInstaller.utils.hooks import collect_submodules

# ---------------------------------------------------------------------------
# Pre-flight dependency check.
#
# PyInstaller can only bundle what it can find in the *same* Python
# environment it is itself running under. If "pip install -r
# desktop_agent/requirements.txt" was run with a different Python install
# than the one used to invoke `pyinstaller` here, the build still succeeds —
# there is nothing to bundle for the missing packages, so PyInstaller just
# skips them — and the failure only shows up later as a cryptic
# "ModuleNotFoundError: No module named 'fastapi'" the first time someone
# actually runs the frozen exe. Catch that here instead, immediately, with
# the exact fix.
# ---------------------------------------------------------------------------
import sys
import importlib.util

_REQUIRED_FOR_BUILD = [
    "fastapi", "uvicorn", "pydantic", "starlette", "psutil", "pyautogui", "win32api",
]
_missing = [m for m in _REQUIRED_FOR_BUILD if importlib.util.find_spec(m) is None]
if _missing:
    sys.exit(
        "\n[desktop_agent.spec] Cannot build: this Python environment "
        f"({sys.executable}) is missing: {', '.join(_missing)}.\n\n"
        "This happens when 'pip install -r requirements.txt' and 'pyinstaller' were "
        "run with two different Python installs. Install into THIS SAME interpreter "
        "and rebuild:\n"
        f'    "{sys.executable}" -m pip install -r desktop_agent\\requirements.txt\n'
        f'    "{sys.executable}" -m PyInstaller desktop_agent.spec --noconfirm --distpath agent_dist\n\n'
        "Or simplest: just run build_agent.bat from the project root, which does both "
        "steps with a single consistent interpreter.\n"
    )

hiddenimports = []

# Dynamically-imported agent tool modules (importlib in registry.load_all).
hiddenimports += [
    "desktop_agent",
    "desktop_agent.main",
    "desktop_agent.registry",
    "desktop_agent.tools_confirmation",
    "desktop_agent.tools_applications",
    "desktop_agent.tools_websites",
    "desktop_agent.tools_search",
    "desktop_agent.tools_files",
    "desktop_agent.tools_pc",
    "desktop_agent.tools_windows",
    "desktop_agent.tools_clipboard",
    "desktop_agent.tools_screenshot",
    "desktop_agent.tools_browser",
    "desktop_agent.tools_coding",
    "desktop_agent.tools_system",
    "desktop_agent.tools_startup",
]

# Web stack — uvicorn pulls its loop/protocol/lifespan submodules dynamically.
hiddenimports += collect_submodules("uvicorn")
hiddenimports += ["anyio", "click", "h11", "fastapi", "starlette", "pydantic"]

# Windows automation / audio / screen libraries with dynamic submodules.
hiddenimports += collect_submodules("pycaw")
hiddenimports += [
    "comtypes",
    "comtypes.stream",
    "win32api",
    "win32con",
    "win32gui",
    "win32process",
    "win32timezone",
    "pythoncom",
    "pywintypes",
    "pyautogui",
    "pygetwindow",
    "pyperclip",
    "psutil",
    "PIL",
    "PIL.Image",
]

# Optional (graceful if unavailable at runtime).
for opt in ("pytesseract", "send2trash", "nvidia_ml_py3", "pynvml", "screen_brightness_control"):
    try:
        hiddenimports.append(opt)
    except Exception:
        pass

a = Analysis(
    ["run_agent.py"],
    pathex=[],
    binaries=[],
    datas=[],
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "playwright",
        "tkinter",
        # Headless server — no GUI toolkits. pyautogui's helper libs (mouseinfo,
        # pymsgbox) can pull in Qt bindings, and mixing PyQt5+PyQt6 aborts the
        # build. None are needed at runtime.
        "PyQt5",
        "PyQt6",
        "PySide2",
        "PySide6",
        "matplotlib",
        "IPython",
        "notebook",
        # Heavy scientific / ML stack present in the global env but never used by
        # the agent (confirmed: no desktop_agent module imports these). Excluding
        # them cuts the bundle from ~846MB to well under 100MB. pyscreeze uses
        # cv2/numpy only optionally and falls back cleanly without them.
        "torch",
        "torchvision",
        "torchaudio",
        "cv2",
        "numpy",
        "scipy",
        "pandas",
        "onnxruntime",
        "llvmlite",
        "numba",
        "sympy",
        "sklearn",
        "scikit-learn",
        "tensorflow",
        "transformers",
        "lxml",
    ],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="debabrata-agent",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="debabrata-agent",
)
