# DEBABRATA — Voice AI Companion for Windows

A real-time, voice-to-voice companion powered by the Gemini Live API, with an
animated holographic UI, persistent memory, and a local desktop-control agent.

## Architecture

| Layer | Location | Role |
|---|---|---|
| Frontend (React 19 + Vite + Tailwind 4) | `src/` | Voice session, captions, wake word, screen share, holographic browser panel, memory dashboard, settings |
| Backend (Express + WebSocket, port 3000) | `server.ts`, `server_memory.ts`, `server_paths.ts` | Gemini Live bridge (`/live`), REST API (memories, settings, config, logs, web proxy), background memory extraction |
| Desktop agent (Python FastAPI, port 8765) | `desktop_agent/` | App/file/window/clipboard/volume/brightness/power/browser automation tools. Auto-started by the backend |
| Desktop shell (Electron) | `electron/`, `electron-builder.yml` | Splash, launches the backend, Windows installer / portable build |

Both servers bind to `127.0.0.1` only and reject requests from other websites.
Set `DEBABRATA_HOST=0.0.0.0` only if you deliberately need LAN access.

## Run locally (development)

Prerequisites: Node.js 20+, Python 3.11+.

1. Install Node dependencies: `npm install`
2. Install the desktop agent dependencies (optional, for PC control):
   `python -m pip install -r desktop_agent/requirements.txt` then
   `python -m playwright install chromium`
3. Start: `npm run dev` and open http://localhost:3000
4. Enter your Gemini API key when prompted (it can be changed later in
   **Settings → System**). Alternatively set `GEMINI_API_KEY` in `.env`.

On Windows, `start-debabrata.bat` does all of the above in one step.

## Build the desktop app (Windows)

1. `build_agent.bat` — freezes the Python agent into `agent_dist/`
2. `npm run dist` — builds the UI/backend and packages the NSIS installer and portable exe into `release/`

## Useful scripts

- `npm run lint` — TypeScript type check
- `npm run build` — production build (`dist/`)
- `npm run app` — build and run inside Electron

## Data

In development, runtime data (`memories.json`, `settings.json`, `secrets.json`,
`logs/`) lives in the project folder; the packaged app stores it under
`%APPDATA%\DEBABRATA`. `secrets.json` and `logs/` are git-ignored.
