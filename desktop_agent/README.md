# DEBABRATA Desktop Control Agent

A local Python FastAPI service that gives DEBABRATA **JARVIS-style desktop control** —
open apps, manage files, control volume, take screenshots, OCR the screen, automate a
real Chromium browser, run code, read system stats, and more.

> **This agent does NOT modify DEBABRATA's UI, personality, or chat system.** It is a pure
> backend tool layer that DEBABRATA's existing Node bridge (`server.ts`) calls over HTTP.

---

## Prerequisites

| Dependency | Why | Notes |
|---|---|---|
| **Python 3.11+** | Runtime | Needs to be on PATH (`python --version` should work). If the `python` shim is broken, use your interpreter's full path instead, e.g. `C:\Users\<you>\AppData\Local\Programs\Python\Python311\python.exe` |
| **pip** | Install Python packages | Ships with Python |
| **Chromium** (Playwright) | Browser automation | Installed via `playwright install chromium` |
| **Tesseract OCR** *(optional)* | Screen text reading | Download from [UB-Mannheim/tesseract](https://github.com/UB-Mannheim/tesseract/wiki). Non-OCR tools work without it. |

---

## Setup (one-time)

```bash
# 1. Navigate to the project root
cd path\to\debabrata-ai-assistant

# 2. Install Python dependencies (use your interpreter's full path instead of
#    "python" if the PATH shim is broken — see Prerequisites above)
python -m pip install -r desktop_agent/requirements.txt

# 3. Install the Playwright Chromium browser (one-time, ~130MB download)
python -m playwright install chromium

# 4. (Optional) Install Tesseract OCR for screen-reading capabilities
#    Download installer from: https://github.com/UB-Mannheim/tesseract/wiki
#    Install to default path: C:\Program Files\Tesseract-OCR\
```

---

## Run

```bash
# Start the desktop agent on port 8765
python -m desktop_agent.main

# Or with uvicorn directly:
python -m uvicorn desktop_agent.main:app --host 127.0.0.1 --port 8765
```

The agent binds to `127.0.0.1:8765`. Then start DEBABRATA normally with `npm run dev`.

---

## Building the standalone executable (debabrata-agent.exe)

DEBABRATA's Electron app (`electron/main.cjs`) can launch a frozen, PyInstaller-built
copy of this agent so end users don't need Python installed at all. Building it is a
**separate, manual step** from everything above — it is not required for `npm run dev`.

From the project root, just run:

```bash
build_agent.bat
```

This installs `desktop_agent/requirements.txt` and `pyinstaller` into the same Python
interpreter, then runs PyInstaller with the exact output path (`agent_dist/`) that
`electron/main.cjs` and `electron-builder.yml` both expect. The result lands at
`agent_dist/debabrata-agent/debabrata-agent.exe`.

**Do not run `pyinstaller desktop_agent.spec` by hand unless you know what you're
doing** — the two most common ways that goes wrong:
- Running `pip install -r requirements.txt` with a different Python install than the
  one `pyinstaller` runs under. PyInstaller can only bundle what it finds in its own
  environment, so this "succeeds" but silently produces an exe missing packages —
  surfacing later as `ModuleNotFoundError: No module named 'fastapi'` (or similar) the
  first time the exe actually runs. `desktop_agent.spec` now checks for this itself
  and fails the build immediately with a clear message if it happens, but
  `build_agent.bat` avoids it in the first place by using one interpreter throughout.
- Forgetting `--distpath agent_dist`. Without it, PyInstaller writes to its default
  `dist/` folder instead, which nothing else in the project looks in.

---

## API

### `GET /health`
Returns `{ status: "ok", tools: [...], tool_count: N }`.

### `GET /tools`
Returns the list of registered tool names.

### `POST /execute`
```json
{ "tool": "openApplication", "args": { "name": "notepad" } }
```
Returns:
```json
{ "ok": true, "result": { "result": "Notepad opened." }, "tool": "openApplication" }
```
On error:
```json
{ "ok": false, "error": "File does not exist: ...", "tool": "readFile" }
```

---

## Available Tools

### 🖥️ Applications
| Tool | Description |
|---|---|
| `openApplication` | Open Notepad, Chrome, VS Code, Calculator, Explorer, Task Manager, Settings, etc. |
| `closeApplication` | Close a running application by name |

### 🌐 Websites & Search
| Tool | Description |
|---|---|
| `openWebsite` | Open a named site (YouTube, Gmail, GitHub…) or arbitrary URL in the default browser |
| `searchWeb` | Search any engine (Google, YouTube, GitHub, DuckDuckGo, Bing) |
| `searchYouTube` | Shortcut: search YouTube |
| `searchGoogle` | Shortcut: search Google |
| `searchGitHub` | Shortcut: search GitHub |

### 📁 Files
| Tool | Description |
|---|---|
| `createFile` | Create a text file with content |
| `readFile` | Read a file's contents |
| `renameFile` | Rename a file |
| `deleteFile` | Delete a file (sends to Recycle Bin by default) |
| `moveFile` | Move a file to a new location |
| `openFolder` | Open Desktop, Documents, Downloads, etc. in Explorer |
| `listFiles` | List files in a folder |
| `searchFiles` | Find files by name/extension (e.g. "find my Python files") |

### 🎛️ PC Control
| Tool | Description |
|---|---|
| `volumeUp` | Increase volume |
| `volumeDown` | Decrease volume |
| `setVolume` | Set volume to a specific percentage |
| `muteToggle` | Toggle mute/unmute |
| `requestPowerAction` | **Step 1**: Request confirmation token for shutdown/restart/sleep/lock |
| `executePowerAction` | **Step 2**: Execute the power action with a valid token |

### 🪟 Window Management
| Tool | Description |
|---|---|
| `minimizeWindow` | Minimize active or named window |
| `maximizeWindow` | Maximize active or named window |
| `closeWindow` | Close active or named window |
| `switchApplication` | Switch to a named window, or Alt+Tab cycle |

### 📋 Clipboard
| Tool | Description |
|---|---|
| `copySelected` | Copy selected text (sends Ctrl+C, reads clipboard) |
| `pasteClipboard` | Paste text into the active input |
| `getClipboard` | Read current clipboard contents |
| `clearClipboard` | Empty the clipboard |

### 📸 Screenshot & Screen Reading
| Tool | Description |
|---|---|
| `takeScreenshot` | Capture the full screen |
| `saveScreenshot` | Save screenshot to Pictures/DebabrataScreenshots |
| `analyzeScreenshot` | Screenshot + OCR to extract visible text |
| `readScreen` | Read the active window's title + visible text via OCR |

### 🌐 Browser Automation (Playwright)
| Tool | Description |
|---|---|
| `browserOpen` / `browserNavigate` | Open a URL in the automation browser |
| `browserOpenTab` | Open a new tab |
| `browserCloseTab` | Close a tab |
| `browserSearch` | Search in the automation browser |
| `browserClick` | Click an element by selector or text |
| `browserType` | Type text into the active element |
| `browserFillForm` | Fill multiple form fields and optionally submit |
| `browserGoBack` / `browserGoForward` | Navigate history |
| `browserScroll` | Scroll the page up or down |

### 💻 Coding Assistance
| Tool | Description |
|---|---|
| `createPythonFile` | Write a .py file |
| `writeCodeFile` | Write a code file in any language |
| `createProjectFolder` | Scaffold a project folder with subfolders |
| `runPythonScript` | Execute a Python script (captured output) |

### 📊 System Information
| Tool | Description |
|---|---|
| `systemInfo` | CPU, RAM, disk usage, uptime |
| `gpuInfo` | NVIDIA GPU utilization, VRAM, temperature |
| `temperatureInfo` | All available temperature sensors |

---

## Safety

- **Power actions** (shutdown, restart, sleep, lock) require a **two-step confirmation token**: DEBABRATA must first call `requestPowerAction` (which issues a single-use, 60-second token), ask the user out loud to confirm, then call `executePowerAction` with the token. Without a valid token, the action is refused.
- **File deletions** go to the Recycle Bin by default (`send2trash`).
- **File operations** are scoped to safe folders (Desktop, Documents, Downloads, Pictures, Music, Videos, home, project root). Paths outside these roots are rejected.
- **Python script execution** has a configurable timeout (default 30s).

---

## Architecture

```
DEBABRATA voice chat (existing, untouched)
        ↓
Gemini Live API (existing)
        ↓
server.ts — functionCall routing
        ↓
HTTP POST → localhost:8765/execute
        ↓
Python FastAPI desktop_agent
        ↓
pyautogui / pywin32 / psutil / Playwright / pytesseract / etc.
        ↓
Windows Desktop
```
