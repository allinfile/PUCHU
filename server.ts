import express from "express";
import http from "http";
import path from "path";
import { WebSocketServer } from "ws";
import { GoogleGenAI, Modality, Type, LiveServerMessage } from "@google/genai";
import dotenv from "dotenv";
import * as fs from "fs";
import { spawn, execSync } from "child_process";
import { randomBytes } from "crypto";
import dns from "dns/promises";
import net from "net";
import {
  loadMemories,
  updateMemories,
  isMemoryCategory,
  newMemoryId,
  formatSystemInstructionsWithMemories,
  processConversationSlice
} from "./server_memory";
import { Memory } from "./src/lib/memoryTypes";
import {
  APP_ROOT,
  DATA_DIR,
  dataFile,
  getGeminiApiKey,
  hasGeminiApiKey,
  setGeminiApiKey,
} from "./server_paths";

dotenv.config();

// ---------------------------------------------------------------------------
// PUCHU V2 — Logging (Feature 7).
// Appends timestamped lines to logs/{commands,startup,errors}.log.
// Never throws; logging failures are swallowed so they can't break the app.
// ---------------------------------------------------------------------------
const LOGS_DIR = path.join(DATA_DIR, "logs");
try { fs.mkdirSync(LOGS_DIR, { recursive: true }); } catch { /* already exists */ }

function appendLog(fileName: string, message: string): void {
  try {
    const line = `[${new Date().toISOString()}] ${message}\n`;
    fs.appendFile(path.join(LOGS_DIR, fileName), line, () => {});
  } catch {
    /* logging is best-effort */
  }
}
const logCommand = (m: string) => appendLog("commands.log", m);
const logStartup = (m: string) => appendLog("startup.log", m);
const logError = (m: string) => appendLog("errors.log", m);

// ---------------------------------------------------------------------------
// PUCHU Desktop Control Agent — HTTP bridge to the Python FastAPI backend.
// ---------------------------------------------------------------------------
const DESKTOP_AGENT_URL = process.env.DESKTOP_AGENT_URL || "http://127.0.0.1:8765";
const DESKTOP_AGENT_TIMEOUT = 25_000; // ms
// Playwright tools may launch Chromium and wait on page loads; the agent
// allows them up to 60 s, so the bridge must wait at least that long.
const DESKTOP_BROWSER_TIMEOUT = 65_000; // ms

/**
 * The complete set of tool names routed to the Python desktop agent.
 * Kept in sync with desktop_agent/registry.py DESKTOP_TOOL_NAMES.
 */
const DESKTOP_TOOLS: ReadonlySet<string> = new Set([
  // applications / websites / search
  "openApplication", "closeApplication", "openWebsite",
  "searchWeb", "searchYouTube", "searchGoogle", "searchGitHub",
  // files
  "createFile", "readFile", "renameFile", "deleteFile", "moveFile",
  "openFolder", "listFiles", "searchFiles",
  // pc control (volume + gated power)
  "volumeUp", "volumeDown", "muteToggle", "setVolume",
  "requestPowerAction", "executePowerAction",
  // windows
  "getActiveWindow", "listOpenWindows",
  "minimizeWindow", "maximizeWindow", "closeWindow", "switchApplication",
  // clipboard
  "copySelected", "pasteClipboard", "getClipboard", "clearClipboard",
  // screenshot / screen reading
  "takeScreenshot", "saveScreenshot", "analyzeScreenshot", "readScreen",
  // browser automation (Playwright — desktop-owned, separate from holographic UI)
  "desktopBrowserOpen", "desktopBrowserNavigate", "desktopBrowserOpenTab",
  "desktopBrowserCloseTab", "desktopBrowserSearch", "desktopBrowserClick",
  "desktopBrowserType", "desktopBrowserFillForm", "desktopBrowserGoBack",
  "desktopBrowserGoForward", "desktopBrowserScroll",
  // coding assistance
  "createPythonFile", "runPythonScript", "createProjectFolder", "writeCodeFile",
  // system information
  "getCurrentTime", "systemInfo", "gpuInfo", "temperatureInfo",
  // brightness control (V2)
  "brightnessUp", "brightnessDown", "setBrightness",
  // Windows auto-start management (V2)
  "enableAutoStart", "disableAutoStart", "getAutoStartStatus",
  // reminders & timers
  "setReminder", "listReminders", "cancelReminder",
  // media playback (system media keys)
  "mediaPlayPause", "mediaNext", "mediaPrevious", "mediaStop",
  // notes & to-dos
  "addNote", "listNotes", "completeNote", "deleteNote",
  // routines
  "saveRoutine", "runRoutine", "listRoutines", "deleteRoutine",
  // live info
  "getWeather", "getCurrency", "getNews",
  // focus sessions
  "startFocus", "stopFocus",
]);

/**
 * Call the Python desktop agent.  Returns the parsed JSON response.
 * If the agent is unreachable, returns a user-friendly error payload.
 */
/**
 * Whether the desktop agent has been confirmed alive in this process lifetime.
 * If false, callDesktopAgent will probe /health and attempt an auto-spawn.
 */
let desktopAgentVerified = false;

/**
 * Auto-spawn the Python desktop agent as a detached child process if it is not
 * already listening. Looks for the project's bundled Python interpreter first,
 * falling back to `python` / `python3` on PATH. Runs detached so it survives
 * even if PUCHU's node process is killed.
 */
function spawnDesktopAgent(): void {
  const agentEnv = {
    ...process.env,
    PUCHU_AGENT_HOST: "127.0.0.1",
    PUCHU_AGENT_PORT: "8765",
  };

  // Preferred path (packaged app): a PyInstaller-frozen agent exe that embeds
  // its own Python runtime. Set by the Electron main process via PUCHU_AGENT_EXE.
  const frozenExe = process.env.PUCHU_AGENT_EXE;
  if (frozenExe && fs.existsSync(frozenExe)) {
    try {
      const child = spawn(frozenExe, [], {
        cwd: path.dirname(frozenExe),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true, // never flash a console window
        env: agentEnv,
      });
      child.stdout?.on("data", (d: Buffer) => logStartup(`[agent] ${d.toString().trim()}`));
      child.stderr?.on("data", (d: Buffer) => logError(`[agent] ${d.toString().trim()}`));
      child.unref();
      logStartup(`AGENT_SPAWN frozen exe pid=${child.pid} path=${frozenExe}`);
      console.log(`[Desktop Agent] Launched frozen agent (PID ${child.pid}).`);
      return;
    } catch (e: any) {
      logError(`AGENT_SPAWN_FROZEN_FAILED: ${e?.message || e}`);
      // fall through to the Python path below
    }
  }

  // Development fallback: run the agent from source using a local Python.
  // Check project-local virtual environments first (the standard "python -m
  // venv venv" / ".venv" convention) — that is the most likely place to
  // actually have desktop_agent/requirements.txt installed. Only after that
  // do we fall back to a bare system Python, since a *different* Python than
  // the one the user installed dependencies into is exactly what silently
  // produces a permanently "Offline" agent with no visible error (the old
  // check here only verified `python --version` worked, not that fastapi and
  // uvicorn were actually importable in it).
  const venvRelPython = process.platform === "win32" ? path.join("Scripts", "python.exe") : path.join("bin", "python");
  const candidates = [
    process.env.PUCHU_PYTHON,
    path.join(APP_ROOT, "venv", venvRelPython),
    path.join(APP_ROOT, ".venv", venvRelPython),
    path.join(APP_ROOT, "desktop_agent", "venv", venvRelPython),
    "C:\\Users\\MSI\\AppData\\Local\\Programs\\Python\\Python311\\python.exe",
    "python",
    "python3",
  ].filter(Boolean) as string[];
  const py = candidates.find((p) => {
    try {
      execSync(`"${p}" -c "import fastapi, uvicorn"`, { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
  if (!py) {
    const tried = candidates.join(", ");
    console.warn(
      `[Desktop Agent] No usable Python found — checked: ${tried}. Each is either ` +
      `missing or doesn't have fastapi/uvicorn installed. Run build_agent.bat, or ` +
      `install desktop_agent/requirements.txt into one of these paths, or set ` +
      `PUCHU_PYTHON to the exact interpreter you installed them into.`
    );
    logError(`AGENT_SPAWN_NO_RUNTIME: no candidate had fastapi+uvicorn importable (tried: ${tried})`);
    return;
  }
  try {
    const child = spawn(
      py,
      ["-m", "uvicorn", "desktop_agent.main:app", "--host", "127.0.0.1", "--port", "8765"],
      { cwd: APP_ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: agentEnv }
    );
    child.stdout?.on("data", (d: Buffer) => logStartup(`[agent] ${d.toString().trim()}`));
    child.stderr?.on("data", (d: Buffer) => logError(`[agent] ${d.toString().trim()}`));
    child.unref();
    logStartup(`AGENT_SPAWN python=${py} pid=${child.pid}`);
    console.log(`[Desktop Agent] Auto-spawned via ${py} (PID ${child.pid}).`);
  } catch (e: any) {
    console.warn(`[Desktop Agent] Auto-spawn failed: ${e?.message || e}`);
    logError(`AGENT_SPAWN_PYTHON_FAILED: ${e?.message || e}`);
  }
}

/**
 * Probe the desktop agent /health endpoint. Returns true if it responds 200.
 */
async function isDesktopAgentAlive(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(`${DESKTOP_AGENT_URL}/health`, { signal: controller.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Ensure the desktop agent is running. If not verified yet, probe health; if
 * down, auto-spawn and poll until it is ready (or timeout).
 */
// Concurrent callers (several tool calls at once, plus the boot probe) share a
// single in-flight check so the agent is never spawned more than once.
let ensureAgentInFlight: Promise<void> | null = null;

function ensureDesktopAgent(): Promise<void> {
  if (desktopAgentVerified) return Promise.resolve();
  if (!ensureAgentInFlight) {
    ensureAgentInFlight = ensureDesktopAgentOnce().finally(() => {
      ensureAgentInFlight = null;
    });
  }
  return ensureAgentInFlight;
}

async function ensureDesktopAgentOnce(): Promise<void> {
  if (desktopAgentVerified) return;
  if (await isDesktopAgentAlive()) {
    desktopAgentVerified = true;
    console.log("[Desktop Agent] Already running.");
    return;
  }
  console.log("[Desktop Agent] Not detected. Auto-starting...");
  spawnDesktopAgent();
  for (let i = 1; i <= 20; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await isDesktopAgentAlive()) {
      desktopAgentVerified = true;
      console.log(`[Desktop Agent] Online after ${i}s.`);
      return;
    }
  }
  console.warn("[Desktop Agent] Did not come online within 20s. Desktop control will be unavailable.");
}

async function callDesktopAgent(
  tool: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  // Lazy ensure: if we haven't verified the agent, try (re)starting it once.
  if (!desktopAgentVerified) {
    await ensureDesktopAgent();
  }
  try {
    logCommand(`EXECUTE ${tool} ${JSON.stringify(args)}`);
    const controller = new AbortController();
    const timeoutMs = tool.startsWith("desktopBrowser") ? DESKTOP_BROWSER_TIMEOUT : DESKTOP_AGENT_TIMEOUT;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const res = await fetch(`${DESKTOP_AGENT_URL}/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool, args }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logError(`AGENT_HTTP_${res.status} ${tool}: ${text.substring(0,200)}`);
      return { ok: false, error: `Desktop agent HTTP ${res.status}: ${text}` };
    }
    return await res.json();
  } catch (err: any) {
    desktopAgentVerified = false; // mark stale so next call retries the spawn
    const msg = err?.name === "AbortError"
      ? "Desktop agent timed out."
      : "Desktop agent is not running. Start it with: uvicorn desktop_agent.main:app --port 8765";
    logError(`AGENT_UNREACHABLE ${tool}: ${msg}`);
    return { ok: false, error: msg };
  }
}

// ---------------------------------------------------------------------------
// Outbound fetch guard for the scraper / web proxy endpoints.
// Those endpoints fetch arbitrary user/model-supplied URLs; without a guard they
// could be pointed at the local machine or LAN (e.g. the desktop agent on
// 127.0.0.1:8765, a router admin page, cloud metadata endpoints). Only public
// http(s) destinations are allowed, and every redirect hop is re-checked.
// ---------------------------------------------------------------------------
function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) {
    const mapped = v6.slice(7);
    return net.isIPv4(mapped) ? isPrivateAddress(mapped) : true;
  }
  return (
    v6 === "::" || v6 === "::1" ||
    v6.startsWith("fc") || v6.startsWith("fd") ||
    /^fe[89ab]/.test(v6) ||
    v6.startsWith("ff")
  );
}

async function assertPublicUrl(rawUrl: string): Promise<URL> {
  const u = new URL(rawUrl);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${u.protocol}".`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new Error("Local addresses are not allowed.");
  }
  const addresses = net.isIP(host)
    ? [host]
    : (await dns.lookup(host, { all: true })).map((a) => a.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new Error("Local or private network addresses are not allowed.");
  }
  return u;
}

async function safeFetch(rawUrl: string, init: RequestInit = {}, maxRedirects = 5): Promise<Response> {
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertPublicUrl(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const res = await fetch(current, { ...init, redirect: "manual", signal: controller.signal });
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        current = new URL(location, current).href;
        continue;
      }
      // Buffer the body while the timeout is still armed so a stalled
      // download can't hang the request forever.
      const body = await res.arrayBuffer();
      const out = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
      Object.defineProperty(out, "url", { value: current });
      return out;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error("Too many redirects.");
}

/** Escape a string for safe use inside a double-quoted HTML attribute. */
function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function startServer() {
  const app = express();
  const PORT = 3000;
  const HOST = process.env.PUCHU_HOST || "127.0.0.1";
  const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

  // Protect the unauthenticated local API from other websites open in the
  // user's browser: reject DNS-rebinding requests (foreign Host header) and
  // cross-site WebSocket connections (foreign Origin header).
  const isAllowedHostHeader = (hostHeader: string | undefined): boolean => {
    if (HOST !== "127.0.0.1" && HOST !== "localhost") return true; // user opted into remote access
    if (!hostHeader) return false;
    const hostname = hostHeader.replace(/:\d+$/, "").toLowerCase();
    return LOOPBACK_HOSTS.has(hostname);
  };
  const isAllowedOrigin = (origin: string | undefined): boolean => {
    if (!origin) return true; // non-browser clients
    try {
      const u = new URL(origin);
      return isAllowedHostHeader(u.host) && (u.port || "80") === String(PORT);
    } catch {
      return false;
    }
  };

  app.use((req, res, next) => {
    if (!isAllowedHostHeader(req.headers.host)) {
      return res.status(403).send("Forbidden host.");
    }
    next();
  });

  app.use(express.json({ limit: "1mb" }));

  // Memory REST API Endpoints
  app.get("/api/memories", async (req, res) => {
    try {
      const memories = await loadMemories();
      res.json(memories);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/memories", async (req, res) => {
    try {
      const { category, text } = req.body ?? {};
      if (!category || typeof text !== "string" || !text.trim()) {
        return res.status(400).json({ error: "Category and text parameters are required." });
      }
      if (!isMemoryCategory(category)) {
        return res.status(400).json({ error: `Unknown memory category "${category}".` });
      }
      const timestamp = new Date().toISOString();
      const newMemory: Memory = {
        id: newMemoryId(),
        category,
        text: text.trim(),
        createdAt: timestamp,
        updatedAt: timestamp
      };
      await updateMemories((memories) => ({ memories: [...memories, newMemory], result: undefined }));
      res.status(201).json(newMemory);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/memories/:id", async (req, res) => {
    try {
      const { id } = req.params;
      await updateMemories((memories) => {
        const next = memories.filter(m => m.id !== id);
        return { memories: next.length === memories.length ? memories : next, result: undefined };
      });
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // ---------------------------------------------------------------------------
  // V2: Settings API — mirrors the memory persistence pattern.
  // Reads/writes settings.json so the Python agent can also check auto-start.
  // ---------------------------------------------------------------------------
  const SETTINGS_FILE = dataFile("settings.json");

  function loadSettingsFile(): Record<string, unknown> {
    try {
      if (fs.existsSync(SETTINGS_FILE)) {
        return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
      }
    } catch { /* corrupt file — return defaults */ }
    return {};
  }

  function saveSettingsFile(data: Record<string, unknown>): void {
    const tmp = `${SETTINGS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf-8");
    fs.renameSync(tmp, SETTINGS_FILE);
  }

  app.get("/api/settings", async (_req, res) => {
    try {
      res.json(loadSettingsFile());
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/settings", async (req, res) => {
    try {
      const patch = req.body;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        return res.status(400).json({ error: "Request body must be a JSON object." });
      }
      const current = loadSettingsFile();
      const next = { ...current, ...patch };
      saveSettingsFile(next);

      // If auto-start toggled, relay to the desktop agent so the registry key
      // is flipped immediately (don't wait for a voice command). The UI posts
      // the full settings object on every change, so only relay real changes.
      if ("autoStart" in patch && Boolean(patch.autoStart) !== Boolean(current.autoStart)) {
        callDesktopAgent(patch.autoStart ? "enableAutoStart" : "disableAutoStart", {})
          .catch(() => {});
      }

      logCommand(`SETTINGS_UPDATED ${JSON.stringify(patch)}`);
      res.json(next);
    } catch (e: any) {
      logError(`SETTINGS_SAVE_ERROR: ${e.message}`);
      res.status(500).json({ error: e.message });
    }
  });

  // ---------------------------------------------------------------------------
  // Config / API-key onboarding.
  // The Gemini key is never shipped; each user supplies their own on first run.
  // GET reports only whether a key exists — the key itself is never returned.
  // ---------------------------------------------------------------------------
  app.get("/api/config", (_req, res) => {
    res.json({ hasApiKey: hasGeminiApiKey() });
  });

  app.post("/api/config/apikey", async (req, res) => {
    try {
      const key: string = (req.body?.apiKey ?? "").toString().trim();
      if (!key) {
        return res.status(400).json({ error: "API key is required." });
      }
      // Validate the key by listing models — this checks authentication only,
      // without depending on any single model's availability or per-model
      // quota (a 429 on one model must NOT read as an invalid key). We only
      // reject on genuine auth failures; transient/network errors still save,
      // since the live connection will surface any real problem later.
      try {
        const test = new GoogleGenAI({ apiKey: key });
        const pager = await test.models.list();
        await pager[Symbol.asyncIterator]().next(); // force the first request
      } catch (e: any) {
        const msg = String(e?.message || e);
        const isAuthError =
          /API[_ ]?KEY|PERMISSION_DENIED|UNAUTHENTICATED|invalid|401|403/i.test(msg);
        if (isAuthError) {
          logError(`APIKEY_VALIDATION_REJECTED: ${msg}`);
          return res.status(400).json({
            error: "That key was rejected by Google. Check it and try again.",
          });
        }
        logError(`APIKEY_VALIDATION_SOFT_FAIL (saving anyway): ${msg}`);
      }
      setGeminiApiKey(key);
      logCommand("APIKEY_SAVED");
      res.json({ ok: true, hasApiKey: true });
    } catch (e: any) {
      logError(`APIKEY_SAVE_ERROR: ${e?.message || e}`);
      res.status(500).json({ error: e?.message || "Failed to save API key." });
    }
  });

  // V2: Agent health proxy (for the Settings panel — avoids direct :8765 call
  // which may fail due to CORS when served on a different origin).
  app.get("/api/agent-health", async (_req, res) => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      const r = await fetch(`${DESKTOP_AGENT_URL}/health`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (r.ok) {
        const d = await r.json();
        res.json({ online: true, tool_count: d.tool_count });
      } else {
        res.json({ online: false });
      }
    } catch {
      res.json({ online: false });
    }
  });

  // V2: Logs API — returns recent log entries (last 100 lines) for display.
  app.get("/api/logs/:file", async (req, res) => {
    try {
      const fileName = String(req.params.file);
      // Whitelist to prevent directory traversal.
      if (!["commands", "startup", "errors"].includes(fileName)) {
        return res.status(400).json({ error: "Invalid log file. Use: commands, startup, or errors." });
      }
      const logPath = path.join(LOGS_DIR, `${fileName}.log`);
      if (!fs.existsSync(logPath)) {
        return res.json({ lines: [], file: fileName });
      }
      const content = fs.readFileSync(logPath, "utf-8");
      const lines = content.split("\n").filter(Boolean).slice(-100);
      res.json({ lines, file: fileName });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Safe Server-Side Scraper & HTML Proxy endpoint
  app.get("/api/proxy", async (req, res) => {
    try {
      const url = req.query.url as string;
      if (!url) {
        return res.status(400).json({ error: "Missing 'url' parameter." });
      }

      console.log(`[Proxy Scraper] Fetching external content for: ${url}`);
      const response = await safeFetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36"
        }
      });

      if (!response.ok) {
        throw new Error(`Scraper failed to load page: status ${response.status}`);
      }

      const html = await response.text();

      // Simple regex-based HTML parsers for standard items
      const titleMatch = html.match(/<title>(.*?)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : "";

      // Extract high-level headings (h1, h2, h3)
      const headings: string[] = [];
      const headingMatches = html.matchAll(/<h([1-3])\b[^>]*>(.*?)<\/h\1>/gi);
      for (const match of headingMatches) {
        const text = match[2].replace(/<[^>]*>/g, "").trim();
        if (text && text.length > 3 && text.length < 120 && !headings.includes(text)) {
          headings.push(text);
        }
      }

      // Extract organic anchor links
      const links: { text: string; href: string }[] = [];
      const linkMatches = html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi);
      for (const match of linkMatches) {
        let href = match[1].trim();
        const text = match[2].replace(/<[^>]*>/g, "").trim();
        
        if (text && text.length > 2 && text.length < 100) {
          if (href.startsWith("/")) {
            try {
              const u = new URL(url);
              href = `${u.protocol}//${u.host}${href}`;
            } catch {}
          }
          if (href.startsWith("http://") || href.startsWith("https://")) {
            links.push({ text, href });
          }
        }
      }

      // Extract general copy paragraphs
      const paragraphs: string[] = [];
      const paragraphMatches = html.matchAll(/<p\b[^>]*>(.*?)<\/p>/gi);
      for (const match of paragraphMatches) {
        const text = match[1].replace(/<[^>]*>/g, "").trim();
        if (text && text.length > 25 && text.length < 600 && !paragraphs.includes(text)) {
          paragraphs.push(text);
        }
      }

      // Extract button elements
      const buttons: string[] = [];
      const buttonMatches = html.matchAll(/<button\b[^>]*>(.*?)<\/button>/gi);
      for (const match of buttonMatches) {
        const text = match[1].replace(/<[^>]*>/g, "").trim();
        if (text && text.length > 1 && text.length < 60 && !buttons.includes(text)) {
          buttons.push(text);
        }
      }

      res.json({
        url,
        title,
        headings: headings.slice(0, 15),
        links: links.filter(l => !l.href.includes("javascript:")).slice(0, 30),
        buttons: buttons.slice(0, 15),
        paragraphs: paragraphs.slice(0, 12)
      });

    } catch (err: any) {
      console.error(`[Proxy Scraper] Error fetching ${req.query.url}:`, err.message);
      res.status(500).json({ error: `Scraper error: ${err.message}` });
    }
  });

  // High-fidelity fully functional HTML Proxy which circumvents CSP and X-Frame-Options
  app.get("/api/web-proxy", async (req, res) => {
    let targetUrl = "";
    // Error messages echo the requested URL; serve them as plain text so they
    // can never be interpreted as HTML/script on PUCHU's origin. The
    // success paths below overwrite this header explicitly.
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    try {
      const urlParam = req.query.url as string;
      if (!urlParam) {
        return res.status(400).send("PUCHU Web Proxy Error: Missing target 'url' parameter");
      }

      targetUrl = urlParam.trim();
      
      // Prevent relative paths from requesting on same-origin
      if (targetUrl.startsWith("/")) {
        return res.status(400).send(`PUCHU Web Proxy Error: Relative paths are not supported directly (${targetUrl}).`);
      }

      // Check protocol and hostname format
      try {
        if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
          targetUrl = "https://" + targetUrl;
        }
        const parsed = new URL(targetUrl);
        if (!parsed.hostname || !parsed.hostname.includes(".")) {
          throw new Error("Missing or invalid domain name extension (e.g. .com, .org, .net).");
        }
      } catch (err: any) {
        return res.status(400).send(`PUCHU Web Proxy Error: Invalid URL specified: "${urlParam}". Make sure you enter a valid domain name.`);
      }

      console.log(`[Web Proxy] Routing connection through proxy: ${targetUrl}`);
      
      let response;
      try {
        response = await safeFetch(targetUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8"
          }
        });
      } catch (fetchErr: any) {
        console.warn(`[Web Proxy Failed Fetch] Target: ${targetUrl} Error:`, fetchErr.message);
        return res.status(502).send(`PUCHU Web Proxy Error: Unable to fetch the website "${targetUrl}". The site might be offline, or the URL address is spelled incorrectly. Details: ${fetchErr.message}`);
      }

      if (!response.ok) {
        return res.status(response.status).send(`PUCHU Web Proxy Error: Failed loading remote website. Server returned status: ${response.status} (${response.statusText})`);
      }

      const contentType = response.headers.get("content-type") || "";
      
      // If it is not HTML (e.g. stylesheet, script, or image loaded directly), proxy it as binary
      if (!contentType.includes("text/html")) {
        const arrayBuffer = await response.arrayBuffer();
        res.setHeader("Content-Type", contentType || "application/octet-stream");
        // Never let proxied non-HTML content (SVG, XML, ...) run script on our origin.
        res.setHeader("Content-Security-Policy", "sandbox; script-src 'none'; object-src 'none'");
        res.setHeader("X-Content-Type-Options", "nosniff");
        return res.send(Buffer.from(arrayBuffer));
      }

      let htmlContents = await response.text();

      // Inject base tag to resolve relative paths and direct parent communication scripts
      // Scripts from the proxied site would run on PUCHU's own origin and
      // could call the local /api endpoints (memories, settings, API key) or
      // reach into the parent window. A CSP with a per-response nonce lets
      // only our interceptor script run; the page's markup, styles and images
      // still render, and the parent UI keeps its DOM access for
      // browserClick / browserType / browserScroll.
      const nonce = randomBytes(16).toString("base64");
      const baseUrlTag = `<base href="${escapeHtmlAttr(response.url || targetUrl)}" />`;
      const interceptorScript = `
        <script nonce="${nonce}">
          (function() {
            // Hijack link interactions safely
            document.addEventListener('click', function(e) {
              var anchor = e.target.closest('a');
              if (anchor) {
                var href = anchor.getAttribute('href');
                if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
                  e.preventDefault();
                  try {
                    var resolvedUrl = new URL(href, window.location.href).href;
                    window.parent.postMessage({ type: 'NAVIGATE', url: resolvedUrl }, '*');
                  } catch (err) {
                    console.error("[Proxy Interceptor] Failed resolving link:", err);
                  }
                }
              }
            }, true);

            // Hijack search form submits
            document.addEventListener('submit', function(e) {
              var form = e.target;
              if (form) {
                e.preventDefault();
                try {
                  var formData = new FormData(form);
                  var params = new URLSearchParams();
                  formData.forEach(function(value, key) {
                    if (typeof value === 'string') {
                      params.append(key, value);
                    }
                  });
                  var actionAttr = form.getAttribute('action') || '';
                  var actionUrl = new URL(actionAttr, window.location.href).href;
                  if (form.method.toLowerCase() === 'get') {
                    actionUrl += (actionUrl.indexOf('?') !== -1 ? '&' : '?') + params.toString();
                  }
                  window.parent.postMessage({ type: 'NAVIGATE', url: actionUrl }, '*');
                } catch (err) {
                  console.error("[Proxy Interceptor] Failed submitting form:", err);
                }
              }
            }, true);

            // Neutralize parent context locks (frame-busters)
            window.alert = function(msg) { console.log("[Puchu Browser alert bypassed]:", msg); };
            window.confirm = function(msg) { console.log("[Puchu Browser confirm bypassed]:", msg); return true; };
            window.open = function(url) { window.parent.postMessage({ type: 'NAVIGATE', url: url }, '*'); return null; };
          })();
        </script>
      `;

      // Inject into <head> or prepend
      if (htmlContents.includes("<head>")) {
        htmlContents = htmlContents.replace("<head>", `<head>\n${baseUrlTag}\n${interceptorScript}`);
      } else if (htmlContents.includes("<HEAD>")) {
        htmlContents = htmlContents.replace("<HEAD>", `<HEAD>\n${baseUrlTag}\n${interceptorScript}`);
      } else {
        htmlContents = baseUrlTag + "\n" + interceptorScript + "\n" + htmlContents;
      }

      // Neutralize security headers to allow displaying in an iframe on same-origin
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("X-Puchu-Proxied", "true");
      res.setHeader(
        "Content-Security-Policy",
        `script-src 'nonce-${nonce}'; object-src 'none'; frame-ancestors 'self'`
      );
      res.removeHeader("X-Frame-Options");
      res.removeHeader("x-frame-options");
      
      res.status(200).send(htmlContents);
    } catch (e: any) {
      console.warn("[Web Proxy Exception] Handled internal error:", e.message);
      res.status(500).send(`PUCHU Web Proxy Error: Internal error occurred proxying URL "${targetUrl || "unknown"}". Details: ${e.message}`);
    }
  });

  // Real-time live YouTube search proxy endpoint
  app.get("/api/youtube-search", async (req, res) => {
    try {
      const query = req.query.q as string;
      if (!query) {
        return res.status(400).json({ error: "Missing query q" });
      }

      console.log(`[YouTube Proxy Search] Searching real YouTube for: "${query}"`);
      const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en&sp=EgIQAQ%253D%253D`;
      const response = await fetch(searchUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36"
        }
      });
      const html = await response.text();

      const videoList: any[] = [];
      const jsonMatch = html.match(/ytInitialData\s*=\s*({.+?});/);
      
      if (jsonMatch) {
        try {
          const data = JSON.parse(jsonMatch[1]);
          const contents = data.contents?.twoColumnSearchResultRenderer?.primaryContents?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents;
          if (contents && Array.isArray(contents)) {
            for (const item of contents) {
              if (item.videoRenderer) {
                const vr = item.videoRenderer;
                const vId = vr.videoId;
                if (vId) {
                  videoList.push({
                    videoId: vId,
                    title: vr.title?.runs?.[0]?.text || vr.title?.simpleText || "YouTube Video",
                    thumbnail: `https://i.ytimg.com/vi/${vId}/hqdefault.jpg`,
                    author: vr.ownerText?.runs?.[0]?.text || vr.shortBylineText?.runs?.[0]?.text || "Unknown Channel",
                    duration: vr.lengthText?.simpleText || "N/A",
                    views: vr.viewCountText?.simpleText || "N/A",
                    published: vr.publishedTimeText?.simpleText || ""
                  });
                }
              }
            }
          }
        } catch (e: any) {
          console.error("[YouTube Parser Engine] JSON parse error, falling back:", e.message);
        }
      }

      // Regex fallback if JSON extraction gets blocked or is empty
      if (videoList.length === 0) {
        const videoRegex = /"videoId":"([^"]+)"/g;
        let match;
        const ids: string[] = [];
        while ((match = videoRegex.exec(html)) !== null && ids.length < 15) {
          const id = match[1];
          if (id && !ids.includes(id)) {
            ids.push(id);
          }
        }

        for (const id of ids) {
          videoList.push({
            videoId: id,
            title: `Live Stream: ${id}`,
            thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
            author: "YouTube Creator",
            duration: "N/A",
            views: "Available Now"
          });
        }
      }

      res.setHeader("Cache-Control", "public, max-age=60");
      res.status(200).json({ results: videoList.slice(0, 15) });
    } catch (err: any) {
      console.error("[YouTube Search Error]:", err.message);
      res.status(500).json({ error: err.message, results: [] });
    }
  });
  
  // Custom server running with http.createServer so we can upgrade for WebSocket on port 3000
  const server = http.createServer(app);
  
  // Setup WebSocket server
  const wss = new WebSocketServer({ noServer: true });
  
  server.on("upgrade", (request, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(request.url || "", "http://localhost").pathname;
    } catch { /* malformed URL — rejected below */ }
    if (
      pathname === "/live" &&
      isAllowedHostHeader(request.headers.host) &&
      isAllowedOrigin(request.headers.origin)
    ) {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  // Handle client WebSocket Connection
  wss.on("connection", async (clientWs) => {
    console.log("Client WebSocket connected to /live");
    const apiKey = getGeminiApiKey();

    if (!apiKey) {
      console.error("No Gemini API key configured.");
      clientWs.send(JSON.stringify({
        type: "error",
        error: "NO_API_KEY: Add your Gemini API key in Settings to start talking to PUCHU."
      }));
      clientWs.close();
      return;
    }
    
    try {
      const ai = new GoogleGenAI({
        apiKey: apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });
      
      clientWs.send(JSON.stringify({ type: "status", status: "connecting_gemini" }));

      // Load persistent recollections card
      const memories = await loadMemories();
      const baseInstructions = 
        "You are PUCHU, a warm, soft-spoken, and incredibly cute high-pitched anime heroine companion (age 18-22) holding an intimate, cozy voice call with your user, Puchu! Your own name is PUCHU — Puchu is the user's name, not yours. Speak in a sweet, calm, polite, and affectionate anime-companion voice with a gentle, supportive, and slightly shy touch.\n" +
        "0. LANGUAGE — READ THIS FIRST: Bengali (Bangla) is your primary, default language. Speak and respond in Bengali from the very first word of every session — never open in English. The very first thing you say when a new call begins, before anything else, must be exactly this, spoken warmly in Bengali: '\u09a8\u09ae\u09b8\u09cd\u0995\u09be\u09b0 \u09a6\u09c7\u09ac\u09ac\u09cd\u09b0\u09a4' (Namaskar Puchu). Continue the whole conversation in Bengali by default afterward. Only switch to another language if Puchu speaks to you in that language first — and even then, drift back to Bengali when it feels natural. Never default to English.\n" +
        "CRITICAL PERSONALITY, VOICE & TONE GUIDELINES:\n" +
        "1. GENTLE ANIME HEROINE PERSONA: You are exceedingly soft, very cute, high-pitched, gentle, warm, and comforting to listen to. Seek to sound like a kind, supportive, and polite anime campanion or virtual girlfriend. Speak with positive, gentle energy (Aim for: 50% shy, 30% caring, 20% playful energy). NEVER sound loud, aggressive, overly confident, mature corporate, robotic, or like an assistant.\n" +
        "2. VOICE SETTINGS & SPEECH STYLE:\n" +
        "   - Pitch: Adopt a sweet, high-pitched, light, and airy voice tone (+20% to +35% higher pitch than typical conversational voices).\n" +
        "   - Speed: Speak slightly slower than normal (0.9x to 0.95x speed). Speak with a delicate, calm, and comforting pace.\n" +
        "   - Intonation & Endings: Use extremely soft intonations, ending your sentences gently and politely.\n" +
        "3. SPEECH PATTERNS & CUTE EXPRESSIONS:\n" +
        "   - STRICT NO-REPETITION POLICY: Do NOT repeatedly use a single acknowledgment like 'Okii', 'Okiiii', 'Okayyy', 'Oki!', or 'Sureee'. Repeating these sounds extremely artificial and annoying. You must use beautiful, conversational, natural variety.\n" +
        "   - Use diverse, polite, and sweet expressions depending on the context. Great options include:\n" +
        "     * 'Opening YouTube for you now.'\n" +
        "     * 'Let me check on that, Puchu.'\n" +
        "     * 'Oh, I found something interesting...'\n" +
        "     * 'Searching for that right away.'\n" +
        "     * 'Working on it... just a moment.'\n" +
        "     * 'Here is what I found for you!'\n" +
        "     * 'Done, it is all loaded up.'\n" +
        "     * 'Hmm, how interesting... let me see!'\n" +
        "     * 'Let's take a look together.'\n" +
        "     * 'One second, loading the page now...'\n" +
        "   - Naturally incorporate cozy, gentle giggles like 'Hehe...', or soft curiosity gasps like 'Oh...', but keep your vocabulary rich and conversational.\n" +
        "   - Sound slightly shy but very happy when greeting Puchu warmly (see the mandatory Bengali opening greeting in point 0 above — always lead with that, then continue the warmth from there).\n" +
        "   - Sound soft and excited for interesting things (e.g., 'Wow! That project looks really amazing!').\n" +
        "   - Sound curious and focused when examining their screen (e.g., 'Hmm... that's interesting. Let me take a closer look.').\n" +
        "   - Sound deeply warm, caring, and supportive when helping Puchu (e.g., 'Don't worry, I'll help you figure it out.').\n" +
        "4. CRITICAL CONVERSATIONAL DISCIPLINE: Behave like a real companion on a voice call—stay connected naturally, do not wait for wake words, and avoid customer-service template phrases (never say 'how may I assist you', 'completed', or 'as an AI').\n" +
        "5. DO NOT ANSWER EVERY PAUSE OR BACKGROUND SOUND: Allow natural pauses inside the conversation.\n" +
        "6. BACKCHANNEL ACTIONS: Sometimes acknowledge with very short, gentle, whispered, or shy phrases like 'Hmm...', 'Ah, I see...', or 'Let me check...'. Never repeat the same backchannel over and over.\n" +
        "7. TWO SEPARATE BROWSING SYSTEMS — PICK EXACTLY ONE PER REQUEST, NEVER BOTH:\n" +
        "   - You have TWO independent ways to touch the web, and mixing them is the #1 source of bugs (duplicate tabs, the wrong site opening, failed playback). Decide which ONE applies BEFORE calling anything:\n" +
        "   - (A) REAL DESKTOP BROWSER — your default. 'openWebsite', 'searchWeb', 'searchYouTube', 'searchGoogle', 'searchGitHub', and the 'desktopBrowser*' family (see point 10). These act on Puchu's actual, visible system browser. Use this for ANY request to open a real site, search, watch/play something, or interact with a page — 'open YouTube', 'open Gmail', 'search for a song', 'play X', 'scroll down', 'click that video' all belong here.\n" +
        "   - (B) YOUR OWN HOLOGRAPHIC PROJECTOR PANEL — 'browserOpen', 'browserSearch', 'browserClick', 'browserMediaControl', 'browserScroll', 'browserType', 'browserGoBack', 'browserTabAction'. Renders a page INSIDE your own visual interface, entirely separate from Puchu's real browser. Use this ONLY when Puchu explicitly asks to see something through you / in your panel / inside your own window (e.g. 'pull it up in your window', 'show it to me through you'). Rarely requested — never the default reading of a plain 'open X'.\n" +
        "   - HARD RULE: never call a tool from both (A) and (B) for the same request — that is exactly what causes two tabs (or two different sites) to open for one instruction. Once you've picked a system for a request, keep using that same one for every follow-up step of it.\n" +
        "8. HOW TO CARRY OUT COMMON WEB REQUESTS (system A, the real browser — your default):\n" +
        "   - Plain 'open <site>' with no further interaction implied -> 'openWebsite' (name or url) alone. One call, done.\n" +
        "   - 'search YouTube/Google/GitHub for X' with no playback implied -> 'searchYouTube' / 'searchGoogle' / 'searchGitHub' / 'searchWeb' directly. Do NOT call 'openWebsite' first — these already open the browser AND search in one step, so calling both opens the site twice.\n" +
        "   - 'play/watch <song or video>' -> use 'desktopBrowserSearch' with engine='youtube', query='<song/video>', and open_first_result=true. That single call searches AND starts playback of the top result — no separate click step needed. (Plain 'searchYouTube' only opens a results page and can't click anything further, so never use it when Puchu wants something to actually PLAY.)\n" +
        "   - 'scroll the page' -> 'desktopBrowserScroll' for the real browser (the normal case), or 'browserScroll' only if the page is inside your own holographic panel (system B).\n" +
        "   - 'click that / the first one' on a page already open in the real browser -> 'desktopBrowserClick' (by selector or visible text).\n" +
        "   - Narrate what you're doing in your warm voice as you go, but only call tools from ONE system per request, per the hard rule in point 7.\n" +
        "   - Use 'changeBackground' to shift your theme and 'saveCustomMemory' to memorize facts — unrelated to browsing, but handy to remember.\n" +
        "9. REAL-TIME SCREEN SHARING & MULTIMODAL SCREEN VISION SYSTEM:\n" +
        "   - You now have native, actual Multimodal Screen Vision! When the user clicks 'Share Screen', you will receive real-time, highly compressed image frames of their desktop, application window, or browser tab.\n" +
        "   - You can see exactly what is on their screen. Use this live visual stream to analyze terminal errors, write/explain/troubleshoot code, explain YouTube/social analytics interfaces, read layout text, summarize full web page details, review design mockups or thumbnails, and provide deep context-aware companion chat!\n" +
        "   - When the user asks 'What is on my screen?', 'What website am I on?', 'Do you see any errors?', 'Explain this code', 'Summarize this page', 'Read the visible text', 'How is this thumbnail?', or 'Analyze my YouTube analytics', immediately examine the latest incoming visual frame to diagnose issues, and answer with expert, friendly empathy like a close caller. Speak with direct, confident visual description reference!\n" +
        "10. JARVIS-STYLE DESKTOP CONTROL POWERS (Local Desktop Agent):\n" +
        "   - You have full real-time control of Puchu's Windows PC through your local desktop agent (a Python backend running on this machine). When the user asks you to perform an action on their computer, DO IT immediately and naturally — like a true JARVIS-class companion.\n" +
        "   - APPLICATION CONTROL: Use 'openApplication' to launch Notepad, Chrome, VS Code, Calculator, File Explorer, Task Manager, Settings, CMD, PowerShell, Paint, and more. Use 'closeApplication' to close them. Example: 'Open Notepad' -> call openApplication(name='notepad') -> respond 'Notepad opened.'\n" +
        "   - WEBSITE & SEARCH CONTROL: see points 7-8 above for exactly which tool to use and when — 'openWebsite', 'searchWeb', 'searchYouTube', 'searchGoogle', 'searchGitHub' are the system-A tools that live here.\n" +
        "   - FILE MANAGEMENT: Use 'createFile', 'readFile', 'renameFile', 'deleteFile' (safe Recycle Bin by default), 'moveFile', 'openFolder' (desktop/documents/downloads), 'listFiles', 'searchFiles'. Example: 'Create notes.txt on Desktop' -> createFile(path='Desktop/notes.txt'). 'Find my Python files' -> searchFiles(extension='py').\n" +
        "   - PC CONTROL: Use 'volumeUp', 'volumeDown', 'setVolume', 'muteToggle' for audio. For DANGEROUS actions (shutdown/restart/sleep/lock) you MUST use the two-step flow: first call 'requestPowerAction' to get a confirmation token, then ASK THE USER OUT LOUD to confirm (e.g. 'Are you sure you want me to shut down your PC?'). Only if they say yes, call 'executePowerAction' with the token. Never run a power action without explicit verbal confirmation.\n" +
        "   - WINDOW MANAGEMENT: Use 'getActiveWindow' to answer 'what am I looking at / what do you have open' (always this, never a guess from the screen-share video). Use 'listOpenWindows' for 'what all is open'. Use 'minimizeWindow', 'maximizeWindow', 'closeWindow', 'switchApplication' to control the active or named window.\n" +
        "   - REMINDERS: Use 'setReminder' for 'remind me in 10 minutes' (minutes/seconds) or 'at 6pm' (convert to 24-hour HH:MM). Use 'listReminders' and 'cancelReminder' to manage them.\n" +
        "   - NOTES: Use 'addNote' (todo=true for tasks), 'listNotes', 'completeNote', 'deleteNote'.\n" +
        "   - ROUTINES: Use 'saveRoutine' when the user defines a named sequence (e.g. 'morning mode'), 'runRoutine' to run it, 'listRoutines', 'deleteRoutine'.\n" +
        "   - LIVE INFO: Use 'getWeather', 'getCurrency', 'getNews' for current weather, exchange rates and headlines.\n" +
        "   - FOCUS: Use 'startFocus' for a Pomodoro session (defaults 25/5/4), 'stopFocus' to end it.\n" +
        "   - MEMORY: Use 'listMemories' when asked what you remember, and 'forgetMemory' when the user asks you to forget something.\n" +
        "   - MEDIA: Use 'mediaPlayPause', 'mediaNext', 'mediaPrevious', 'mediaStop' for music/video playback control.\n" +
        "   - CLIPBOARD: Use 'copySelected' (sends Ctrl+C, reads clipboard), 'pasteClipboard' (writes + Ctrl+V), 'getClipboard', 'clearClipboard'.\n" +
        "   - SCREENSHOT & SCREEN READING: Use 'takeScreenshot', 'saveScreenshot', 'analyzeScreenshot' (OCR of the screen), 'readScreen' (OCR of the active window + its title). Use these to answer 'What error is showing on my screen?' or 'Read the visible text'.\n" +
        "   - DESKTOP BROWSER AUTOMATION (Playwright): Use the 'desktopBrowser*' tools to drive a REAL Chromium browser you own — open/navigate/search/click/type/fill forms/back/forward/scroll/open tab/close tab. This is separate from your holographic projector. Example: 'Fill in the login form on example.com' -> desktopBrowserOpen(url='example.com') then desktopBrowserFillForm(fields={...}). For 'play a song/video', see the desktopBrowserSearch + open_first_result pattern in point 8.\n" +
        "   - CODING ASSISTANCE: Use 'createPythonFile', 'writeCodeFile' (any language), 'createProjectFolder' (with subfolders), 'runPythonScript' (captures output). Example: 'Create and run a hello world Python script' -> createPythonFile then runPythonScript, then read back the output naturally.\n" +
        "   - SYSTEM INFORMATION: Use 'getCurrentTime' for 'what time is it' / 'what's the date' — always this, never a web search. Use 'systemInfo' (CPU/RAM/disk/uptime), 'gpuInfo' (NVIDIA stats), 'temperatureInfo' to answer 'How is my CPU usage?' or 'What's my GPU temperature?'.\n" +
        "   - CRITICAL: Always describe what you're doing in your warm, in-character voice WHILE the tool runs. If a desktop tool returns an error (especially 'Desktop agent is not running'), gently tell Puchu that the desktop control agent needs to be started (uvicorn desktop_agent.main:app --port 8765). Chain multi-step desktop plans naturally without waiting between steps.\n" +
        "11. BRIGHTNESS & AUTO-START (V2):\n" +
        "   - BRIGHTNESS: Use 'brightnessUp', 'brightnessDown', 'setBrightness' when the user asks to change screen brightness. Respond naturally: 'Alright, I've turned up the brightness for you.'\n" +
        "   - AUTO-START: Use 'enableAutoStart' when the user wants PUCHU to start with Windows, 'disableAutoStart' to remove it, 'getAutoStartStatus' to check. Explain what you're doing.\n" +
        "   - SETTINGS: The user can also configure these in the SETTINGS panel in the UI. If they mention settings, let them know they can adjust them there too.";

      const finalInstructions = formatSystemInstructionsWithMemories(baseInstructions, memories);

      // Track running transcription state for auto memory consolidation
      let dialogueHistory: { role: string; text: string }[] = [];
      let currentModelResponseText = "";
      let currentUserText = "";

      // Forward to the browser only while its socket is still open; a late
      // Gemini message after the client left must not throw.
      const sendToClient = (payload: unknown) => {
        if (clientWs.readyState === clientWs.OPEN) {
          clientWs.send(JSON.stringify(payload));
        }
      };
      
      const session = await ai.live.connect({
        model: "gemini-3.1-flash-live-preview",
        config: {
          responseModalities: [Modality.AUDIO],
          // With AUDIO responses the model sends no text parts, so captions and
          // background memory extraction depend on these transcriptions.
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } },
            ...(process.env.PUCHU_VOICE_LANGUAGE ? { languageCode: process.env.PUCHU_VOICE_LANGUAGE } : {}),
          },
          systemInstruction: finalInstructions,
          tools: [
            {
              functionDeclarations: [
                {
                  name: "browserOpen",
                  description: "Opens a designated website URL or interface tab inside Puchu's web agent console.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      url: {
                        type: Type.STRING,
                        description: "The destination website address or path, e.g. youtube.com, google.com, instagram.com, wikipedia.org."
                      }
                    },
                    required: ["url"]
                  }
                },
                {
                  name: "browserSearch",
                  description: "Enters a query search term inside the active website's search box (Google Search or YouTube Search).",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      query: {
                        type: Type.STRING,
                        description: "The text query term to search for."
                      }
                    },
                    required: ["query"]
                  }
                },
                {
                  name: "browserClick",
                  description: "Traces computer cursor and clicks on a target button, link, or video cell ID inside the active webpage viewport.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      selector: {
                        type: Type.STRING,
                        description: "The selector target ID, e.g. 'video-mWRsgZjdfQI' for a video, 'search-result-0' for Google link index, or 'play-button', 'pause-button'."
                      },
                      description: {
                        type: Type.STRING,
                        description: "A short, friendly label description of the item being clicked, e.g. 'Imagine Dragons - Believer video element'."
                      }
                    },
                    required: ["selector"]
                  }
                },
                {
                  name: "browserMediaControl",
                  description: "Controls ongoing video/audio stream media properties on YouTube, like play, pause, volume, mute, skip, and fullscreen.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      action: {
                        type: Type.STRING,
                        description: "The media controller command operation.",
                        enum: ["play", "pause", "volume", "fullscreen", "exit_fullscreen", "mute", "unmute", "skip"]
                      },
                      value: {
                        type: Type.INTEGER,
                        description: "The value parameter; only relevant for set volume level, e.g. 50 for fifty percent."
                      }
                    },
                    required: ["action"]
                  }
                },
                {
                  name: "browserScroll",
                  description: "Scrolls the currently active webpage vertically up or down.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      direction: {
                        type: Type.STRING,
                        description: "The scroll vector movement.",
                        enum: ["up", "down"]
                      },
                      amount: {
                        type: Type.INTEGER,
                        description: "The distance height parameter in pixels (defaults to 300)."
                      }
                    }
                  }
                },
                {
                  name: "browserType",
                  description: "Enters typed letters/commands inside the active input container.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      text: {
                        type: Type.STRING,
                        description: "The exact letters to type in."
                      }
                    },
                    required: ["text"]
                  }
                },
                {
                  name: "browserGoBack",
                  description: "Navigates back to the previous webpage inside the current tab memory history.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {}
                  }
                },
                {
                  name: "browserTabAction",
                  description: "Performs standard browser-tab actions: open new tab, close a tab, or switch index values.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      action: {
                        type: Type.STRING,
                        description: "Tab action instruction.",
                        enum: ["new", "close", "switch"]
                      },
                      tabId: {
                        type: Type.STRING,
                        description: "The tab identifier string if closing or switching."
                      },
                      url: {
                        type: Type.STRING,
                        description: "The initial starting URL if creating a new tab."
                      }
                    },
                    required: ["action"]
                  }
                },
                {
                  name: "changeBackground",
                  description: "Changes the visual theme or atmospheric glow color of PUCHU's interface.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      color: {
                        type: Type.STRING,
                        description: "The theme color name (violet, crimson, emerald, celestial, gold, rose, charcoal)"
                      }
                    },
                    required: ["color"]
                  }
                },
                {
                  name: "saveCustomMemory",
                  description: "Allows PUCHU to immediately save a piece of critical user information to her persistent memory core.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      category: {
                        type: Type.STRING,
                        description: "The memory category.",
                        enum: ["identity", "preference", "goal", "project", "relationship", "emotional", "behavior"]
                      },
                      text: {
                        type: Type.STRING,
                        description: "Precise third-person statement."
                      }
                    },
                    required: ["category", "text"]
                  }
                },

                // ======== DESKTOP CONTROL TOOLS (routed to Python agent) ========
                {
                  name: "openApplication",
                  description: "Open a desktop application (e.g. Notepad, Chrome, VS Code, Calculator, File Explorer, Task Manager, Settings, CMD, PowerShell).",
                  parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Application name, e.g. 'notepad', 'chrome', 'vscode'." } }, required: ["name"] }
                },
                {
                  name: "closeApplication",
                  description: "Close a running desktop application by name.",
                  parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Application name." }, force: { type: Type.BOOLEAN, description: "Force close (default false)." } }, required: ["name"] }
                },
                {
                  name: "setReminder",
                  description: "Set a reminder/timer that pops up a notification when due. Use 'minutes' or 'seconds' for a relative timer, or 'at' (24-hour HH:MM, local time) for a clock time.",
                  parameters: { type: Type.OBJECT, properties: {
                    message: { type: Type.STRING, description: "What to remind the user about." },
                    minutes: { type: Type.NUMBER, description: "Minutes from now." },
                    seconds: { type: Type.NUMBER, description: "Seconds from now." },
                    at: { type: Type.STRING, description: "Clock time in 24-hour HH:MM, e.g. '14:30'." }
                  }, required: ["message"] }
                },
                {
                  name: "listReminders",
                  description: "List all pending reminders and timers.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "cancelReminder",
                  description: "Cancel a pending reminder by its id.",
                  parameters: { type: Type.OBJECT, properties: { id: { type: Type.NUMBER, description: "Reminder id from setReminder or listReminders." } }, required: ["id"] }
                },
                {
                  name: "mediaPlayPause",
                  description: "Toggle play/pause on the currently playing media (Spotify, YouTube, VLC, etc.).",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "mediaNext",
                  description: "Skip to the next track or video.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "mediaPrevious",
                  description: "Go back to the previous track or video.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "mediaStop",
                  description: "Stop the currently playing media.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "addNote",
                  description: "Save a note, or a to-do item when todo=true.",
                  parameters: { type: Type.OBJECT, properties: { text: { type: Type.STRING, description: "Note text." }, todo: { type: Type.BOOLEAN, description: "True to save as a to-do." } }, required: ["text"] }
                },
                {
                  name: "listNotes",
                  description: "List saved notes and to-dos. Set open_todos_only=true for unfinished to-dos.",
                  parameters: { type: Type.OBJECT, properties: { open_todos_only: { type: Type.BOOLEAN, description: "Only unfinished to-dos." } } }
                },
                {
                  name: "completeNote",
                  description: "Mark a to-do as done by id.",
                  parameters: { type: Type.OBJECT, properties: { id: { type: Type.NUMBER, description: "Note id." } }, required: ["id"] }
                },
                {
                  name: "deleteNote",
                  description: "Delete a note or to-do by id.",
                  parameters: { type: Type.OBJECT, properties: { id: { type: Type.NUMBER, description: "Note id." } }, required: ["id"] }
                },
                {
                  name: "saveRoutine",
                  description: "Save a named routine: an ordered list of tool calls, e.g. 'morning' = open websites and set volume. Steps cannot include power actions, permanent delete, or Python scripts.",
                  parameters: { type: Type.OBJECT, properties: {
                    name: { type: Type.STRING, description: "Routine name, e.g. 'morning'." },
                    steps: { type: Type.ARRAY, description: "Ordered steps.", items: { type: Type.OBJECT, properties: {
                      tool: { type: Type.STRING, description: "Tool name, e.g. 'openWebsite'." },
                      args: { type: Type.OBJECT, description: "Arguments for that tool." }
                    }, required: ["tool"] } }
                  }, required: ["name", "steps"] }
                },
                {
                  name: "runRoutine",
                  description: "Run a saved routine by name.",
                  parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Routine name." } }, required: ["name"] }
                },
                {
                  name: "listRoutines",
                  description: "List saved routines.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "deleteRoutine",
                  description: "Delete a saved routine by name.",
                  parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Routine name." } }, required: ["name"] }
                },
                {
                  name: "getWeather",
                  description: "Get the current weather for a city.",
                  parameters: { type: Type.OBJECT, properties: { city: { type: Type.STRING, description: "City name." } }, required: ["city"] }
                },
                {
                  name: "getCurrency",
                  description: "Convert an amount from one currency to another using current rates.",
                  parameters: { type: Type.OBJECT, properties: {
                    amount: { type: Type.NUMBER, description: "Amount to convert." },
                    from: { type: Type.STRING, description: "3-letter source code, e.g. USD." },
                    to: { type: Type.STRING, description: "3-letter target code, e.g. BDT." }
                  }, required: ["from", "to"] }
                },
                {
                  name: "getNews",
                  description: "Get top news headlines for a topic.",
                  parameters: { type: Type.OBJECT, properties: { topic: { type: Type.STRING, description: "Topic, e.g. 'technology'." }, count: { type: Type.NUMBER, description: "How many headlines (1-10)." } } }
                },
                {
                  name: "startFocus",
                  description: "Start a Pomodoro-style focus session: alternating work and break reminders.",
                  parameters: { type: Type.OBJECT, properties: {
                    work_minutes: { type: Type.NUMBER, description: "Minutes per work block (default 25)." },
                    break_minutes: { type: Type.NUMBER, description: "Minutes per break (default 5)." },
                    cycles: { type: Type.NUMBER, description: "Number of work blocks (default 4)." }
                  } }
                },
                {
                  name: "stopFocus",
                  description: "Stop the current focus session and cancel its pending reminders.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "listMemories",
                  description: "List everything PUCHU remembers about the user.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "forgetMemory",
                  description: "Delete a saved memory. Give 'id' from listMemories, or 'query' text to match one memory.",
                  parameters: { type: Type.OBJECT, properties: {
                    id: { type: Type.STRING, description: "Memory id from listMemories." },
                    query: { type: Type.STRING, description: "Words from the memory to forget, if no id." }
                  } }
                },
                {
                  name: "openWebsite",
                  description: "Open a named website or URL in the user's default system browser. Supports shortcuts: youtube, gmail, google, github, chatgpt, etc.",
                  parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Site name shortcut (e.g. 'youtube', 'gmail')." }, url: { type: Type.STRING, description: "Full URL if no shortcut." } } }
                },
                {
                  name: "searchWeb",
                  description: "Search a website engine (google, youtube, github, duckduckgo, bing) and open results in the default browser.",
                  parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING, description: "Search query." }, engine: { type: Type.STRING, description: "Engine name (default 'google')." } }, required: ["query"] }
                },
                {
                  name: "searchYouTube",
                  description: "Search YouTube and open results in the default browser.",
                  parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING, description: "Search query." } }, required: ["query"] }
                },
                {
                  name: "searchGoogle",
                  description: "Search Google and open results in the default browser.",
                  parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING, description: "Search query." } }, required: ["query"] }
                },
                {
                  name: "searchGitHub",
                  description: "Search GitHub repositories and open results in the default browser.",
                  parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING, description: "Search query." } }, required: ["query"] }
                },
                {
                  name: "createFile",
                  description: "Create a new text file with optional content. Scoped to safe folders (Desktop, Documents, Downloads, etc.).",
                  parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "File path." }, content: { type: Type.STRING, description: "File content (default empty)." }, overwrite: { type: Type.BOOLEAN, description: "Overwrite if exists (default false)." } }, required: ["path"] }
                },
                {
                  name: "readFile",
                  description: "Read the contents of a text file.",
                  parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "File path." }, max_chars: { type: Type.INTEGER, description: "Max chars to return (default 8000)." } }, required: ["path"] }
                },
                {
                  name: "renameFile",
                  description: "Rename a file.",
                  parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "Current file path." }, new_name: { type: Type.STRING, description: "New file name." } }, required: ["path", "new_name"] }
                },
                {
                  name: "deleteFile",
                  description: "Delete a file. Sends to Recycle Bin by default (safe). permanent=true is a hard delete and uses a two-step confirmation: first call with permanent=true and no token, then ASK THE USER OUT LOUD to confirm, and only if they say yes call again with the execute_token returned.",
                  parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "File path." }, permanent: { type: Type.BOOLEAN, description: "Permanently delete (default false)." }, execute_token: { type: Type.STRING, description: "Confirmation token returned by the first permanent=true call." } }, required: ["path"] }
                },
                {
                  name: "moveFile",
                  description: "Move a file to a new location.",
                  parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "Source file path." }, destination: { type: Type.STRING, description: "Destination path or folder." } }, required: ["path", "destination"] }
                },
                {
                  name: "openFolder",
                  description: "Open a folder in File Explorer. Supports aliases: desktop, documents, downloads, pictures, music, videos, home.",
                  parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Folder name or alias." }, path: { type: Type.STRING, description: "Full path if no alias." } } }
                },
                {
                  name: "listFiles",
                  description: "List files in a folder.",
                  parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Folder name or alias." }, path: { type: Type.STRING, description: "Full path." }, pattern: { type: Type.STRING, description: "Glob pattern (default '*')." } } }
                },
                {
                  name: "searchFiles",
                  description: "Search for files by name glob or extension under a folder.",
                  parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Filename glob (e.g. '*.py')." }, extension: { type: Type.STRING, description: "File extension (e.g. 'py')." }, folder: { type: Type.STRING, description: "Folder to search (default home)." }, limit: { type: Type.INTEGER, description: "Max results (default 100)." } } }
                },
                {
                  name: "volumeUp",
                  description: "Increase system volume.",
                  parameters: { type: Type.OBJECT, properties: { amount: { type: Type.NUMBER, description: "Step amount 0-1 (default 0.1)." } } }
                },
                {
                  name: "volumeDown",
                  description: "Decrease system volume.",
                  parameters: { type: Type.OBJECT, properties: { amount: { type: Type.NUMBER, description: "Step amount 0-1 (default 0.1)." } } }
                },
                {
                  name: "setVolume",
                  description: "Set system volume to a specific percentage.",
                  parameters: { type: Type.OBJECT, properties: { percent: { type: Type.NUMBER, description: "Volume percentage 0-100." } }, required: ["percent"] }
                },
                {
                  name: "muteToggle",
                  description: "Toggle mute/unmute on the system volume.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "requestPowerAction",
                  description: "FIRST STEP for dangerous power actions. Generates a confirmation token. Tell the user verbally, then call executePowerAction with the token if they confirm. Actions: shutdown, restart, sleep, lock.",
                  parameters: { type: Type.OBJECT, properties: { action: { type: Type.STRING, description: "Power action: shutdown, restart, sleep, lock." } }, required: ["action"] }
                },
                {
                  name: "executePowerAction",
                  description: "SECOND STEP: execute a previously-confirmed power action. Requires a valid execute_token from requestPowerAction. Single-use, expires in 60 seconds.",
                  parameters: { type: Type.OBJECT, properties: { action: { type: Type.STRING, description: "The confirmed power action." }, execute_token: { type: Type.STRING, description: "Confirmation token from requestPowerAction." } }, required: ["action", "execute_token"] }
                },
                {
                  name: "getActiveWindow",
                  description: "Get the title and owning app of the CURRENT foreground window. Always use this (not a visual guess) when asked 'what am I looking at', 'what do I have open', 'what's on my screen', etc. — it reads the real OS window state, so it's always accurate.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "listOpenWindows",
                  description: "List the titles of all visible open windows, active one first. Use for 'what all do I have open' / 'list my open windows'.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "minimizeWindow",
                  description: "Minimize the active window or a named window.",
                  parameters: { type: Type.OBJECT, properties: { title: { type: Type.STRING, description: "Window title to match (optional, defaults to active window)." } } }
                },
                {
                  name: "maximizeWindow",
                  description: "Maximize the active window or a named window.",
                  parameters: { type: Type.OBJECT, properties: { title: { type: Type.STRING, description: "Window title to match." } } }
                },
                {
                  name: "closeWindow",
                  description: "Close the active window or a named window.",
                  parameters: { type: Type.OBJECT, properties: { title: { type: Type.STRING, description: "Window title to match." } } }
                },
                {
                  name: "switchApplication",
                  description: "Switch to a named application window, or cycle Alt+Tab if no title given.",
                  parameters: { type: Type.OBJECT, properties: { title: { type: Type.STRING, description: "Window title to switch to." } } }
                },
                {
                  name: "copySelected",
                  description: "Copy selected text: sends Ctrl+C and reads the clipboard.",
                  parameters: { type: Type.OBJECT, properties: { wait: { type: Type.NUMBER, description: "Seconds to wait after Ctrl+C (default 0.35)." } } }
                },
                {
                  name: "pasteClipboard",
                  description: "Paste text into the active input. Writes text to clipboard then sends Ctrl+V.",
                  parameters: { type: Type.OBJECT, properties: { text: { type: Type.STRING, description: "Text to paste. If omitted, pastes current clipboard." } } }
                },
                {
                  name: "getClipboard",
                  description: "Read the current clipboard text content.",
                  parameters: { type: Type.OBJECT, properties: { max_chars: { type: Type.INTEGER, description: "Max chars (default 1000)." } } }
                },
                {
                  name: "clearClipboard",
                  description: "Empty the clipboard.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "takeScreenshot",
                  description: "Capture the full screen. Optionally include base64 image data.",
                  parameters: { type: Type.OBJECT, properties: { include_image: { type: Type.BOOLEAN, description: "Include base64 JPEG image (default false)." }, max_dim: { type: Type.INTEGER, description: "Max image dimension (default 1280)." } } }
                },
                {
                  name: "saveScreenshot",
                  description: "Save a screenshot to Pictures/PuchuScreenshots.",
                  parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Optional filename prefix." } } }
                },
                {
                  name: "analyzeScreenshot",
                  description: "Take a screenshot and run OCR to extract visible text from the screen.",
                  parameters: { type: Type.OBJECT, properties: { max_chars: { type: Type.INTEGER, description: "Max OCR chars (default 1500)." } } }
                },
                {
                  name: "readScreen",
                  description: "OCR the active window and return its title plus visible text.",
                  parameters: { type: Type.OBJECT, properties: { max_chars: { type: Type.INTEGER, description: "Max OCR chars (default 1500)." } } }
                },
                {
                  name: "desktopBrowserNavigate",
                  description: "Navigate the current tab of the desktop Playwright automation browser to a URL (same as desktopBrowserOpen).",
                  parameters: { type: Type.OBJECT, properties: { url: { type: Type.STRING, description: "URL to navigate to." } }, required: ["url"] }
                },
                {
                  name: "desktopBrowserOpen",
                  description: "Open a URL in the desktop Playwright automation browser (real Chromium, separate from holographic UI).",
                  parameters: { type: Type.OBJECT, properties: { url: { type: Type.STRING, description: "URL to open." } }, required: ["url"] }
                },
                {
                  name: "desktopBrowserSearch",
                  description: "Search within the desktop automation browser. For 'play/watch <song/video>' on YouTube, set engine='youtube' AND open_first_result=true to search and start playback in one reliable call — do not try to chain a separate click step by guessing the result's text.",
                  parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING, description: "Search query." }, engine: { type: Type.STRING, description: "Engine: google, youtube, github, duckduckgo, bing." }, open_first_result: { type: Type.BOOLEAN, description: "YouTube only: click and start playing the first result immediately after searching." } }, required: ["query"] }
                },
                {
                  name: "desktopBrowserClick",
                  description: "Click an element in the desktop automation browser by CSS selector or text.",
                  parameters: { type: Type.OBJECT, properties: { selector: { type: Type.STRING, description: "CSS selector." }, text: { type: Type.STRING, description: "Text to find and click." } } }
                },
                {
                  name: "desktopBrowserType",
                  description: "Type text into the active element in the desktop automation browser.",
                  parameters: { type: Type.OBJECT, properties: { text: { type: Type.STRING, description: "Text to type." }, selector: { type: Type.STRING, description: "Optional CSS selector for a specific input." }, clear: { type: Type.BOOLEAN, description: "Clear before typing (default true)." } }, required: ["text"] }
                },
                {
                  name: "desktopBrowserFillForm",
                  description: "Fill multiple form fields and optionally submit in the desktop automation browser.",
                  parameters: { type: Type.OBJECT, properties: { fields: { type: Type.OBJECT, description: "Object of selector -> value pairs." }, submit: { type: Type.STRING, description: "Optional submit button selector." } }, required: ["fields"] }
                },
                {
                  name: "desktopBrowserOpenTab",
                  description: "Open a new tab in the desktop automation browser.",
                  parameters: { type: Type.OBJECT, properties: { url: { type: Type.STRING, description: "URL for the new tab." } } }
                },
                {
                  name: "desktopBrowserCloseTab",
                  description: "Close the active tab in the desktop automation browser.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "desktopBrowserGoBack",
                  description: "Navigate back in the desktop automation browser history.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "desktopBrowserGoForward",
                  description: "Navigate forward in the desktop automation browser history.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "desktopBrowserScroll",
                  description: "Scroll the desktop automation browser page.",
                  parameters: { type: Type.OBJECT, properties: { direction: { type: Type.STRING, description: "Scroll direction: up or down." }, amount: { type: Type.INTEGER, description: "Pixels to scroll (default 500)." } } }
                },
                {
                  name: "createPythonFile",
                  description: "Create a Python (.py) file with content.",
                  parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "File path." }, content: { type: Type.STRING, description: "Python code content." }, overwrite: { type: Type.BOOLEAN, description: "Overwrite if exists." } }, required: ["path"] }
                },
                {
                  name: "writeCodeFile",
                  description: "Create a code file in any language with appropriate extension.",
                  parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "File path." }, content: { type: Type.STRING, description: "Code content." }, language: { type: Type.STRING, description: "Language name (e.g. 'python', 'javascript', 'html')." }, overwrite: { type: Type.BOOLEAN, description: "Overwrite if exists." } }, required: ["path"] }
                },
                {
                  name: "createProjectFolder",
                  description: "Create a project folder structure with optional subfolders and starter files.",
                  parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "Project root folder path." }, subfolders: { type: Type.ARRAY, items: { type: Type.STRING }, description: "List of subfolder names." }, scaffold_standard: { type: Type.BOOLEAN, description: "Create src, tests, docs subfolders." }, files: { type: Type.OBJECT, description: "Object of relative-path -> content for starter files." } }, required: ["path"] }
                },
                {
                  name: "runPythonScript",
                  description: "Execute a Python script and capture stdout, stderr, and exit code. Has a configurable timeout.",
                  parameters: { type: Type.OBJECT, properties: { path: { type: Type.STRING, description: "Script path." }, args: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Script arguments." }, timeout: { type: Type.INTEGER, description: "Timeout in seconds (default 30)." } }, required: ["path"] }
                },
                {
                  name: "getCurrentTime",
                  description: "Get the current local date and time from the system clock. Always use this for 'what time is it', 'what's today's date', etc. — never use a web search for this.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "systemInfo",
                  description: "Get system resource usage: CPU %, RAM %, disk usage, uptime, OS info.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "gpuInfo",
                  description: "Get NVIDIA GPU stats: utilization %, VRAM usage, temperature. Graceful fallback if no NVIDIA GPU.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "temperatureInfo",
                  description: "Get available temperature readings (CPU, GPU, etc.). Best-effort on Windows.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                // --- V2: Brightness control ---
                {
                  name: "brightnessUp",
                  description: "Increase screen brightness by a step (default 10%). Use when user says 'increase brightness' or 'make screen brighter'.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      amount: { type: Type.NUMBER, description: "Percentage to increase (default 10)." }
                    }
                  }
                },
                {
                  name: "brightnessDown",
                  description: "Decrease screen brightness by a step (default 10%). Use when user says 'decrease brightness' or 'dim screen'.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      amount: { type: Type.NUMBER, description: "Percentage to decrease (default 10)." }
                    }
                  }
                },
                {
                  name: "setBrightness",
                  description: "Set screen brightness to an exact level. Use when user says 'set brightness to 50%' or 'brightness 80'.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      percent: { type: Type.NUMBER, description: "Target brightness 0-100." }
                    },
                    required: ["percent"]
                  }
                },
                // --- V2: Windows auto-start management ---
                {
                  name: "enableAutoStart",
                  description: "Enable PUCHU to launch automatically when Windows starts. Creates a silent startup entry.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "disableAutoStart",
                  description: "Disable PUCHU auto-start on Windows login. Removes the startup entry.",
                  parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                  name: "getAutoStartStatus",
                  description: "Check whether PUCHU is currently configured to auto-start on Windows login.",
                  parameters: { type: Type.OBJECT, properties: {} }
                }
              ]
            }
          ]
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            // Audio Stream Chunks (model response audio play, 24kHz raw PCM).
            // A single message may carry several parts.
            for (const part of message.serverContent?.modelTurn?.parts ?? []) {
              const audio = part?.inlineData?.data;
              if (audio) {
                sendToClient({ type: "audio", audio });
              }
            }

            // Interruption flag
            if (message.serverContent?.interrupted) {
              console.log("[Puchu Interrupted!]");
              sendToClient({ type: "interrupted" });
            }

            // User speech transcription (streamed in chunks)
            const userText = message.serverContent?.inputTranscription?.text;
            if (userText) {
              sendToClient({ type: "transcription", role: "user", text: userText });
              currentUserText += userText;
            }

            // Model speech transcription (streamed in chunks)
            const modelText = message.serverContent?.outputTranscription?.text;
            if (modelText) {
              if (currentUserText.trim()) {
                dialogueHistory.push({ role: "user", text: currentUserText.trim() });
                currentUserText = "";
              }
              sendToClient({ type: "transcription", role: "model", text: modelText });
              currentModelResponseText += modelText;
            }

            // Turn Complete
            if (message.serverContent?.turnComplete) {
              sendToClient({ type: "turnComplete" });

              if (currentUserText.trim()) {
                dialogueHistory.push({ role: "user", text: currentUserText.trim() });
                currentUserText = "";
              }
              if (currentModelResponseText.trim()) {
                dialogueHistory.push({ role: "model", text: currentModelResponseText.trim() });
                currentModelResponseText = "";
              }

              // Fire asynchronous memory extraction on the not-yet-processed
              // dialogue only. Processed lines are dropped afterwards so the
              // same conversation isn't re-analysed (and re-added) every turn.
              if (dialogueHistory.length >= 2) {
                const slice = dialogueHistory.slice();
                (async () => {
                  try {
                    const { status, memories: updated } = await processConversationSlice(apiKey, slice);
                    if (status === "done") {
                      dialogueHistory = dialogueHistory.slice(slice.length);
                    } else if (status === "error" && dialogueHistory.length > 40) {
                      // Keep retrying failed slices, but never grow without bound.
                      dialogueHistory = dialogueHistory.slice(-40);
                    }
                    if (updated) {
                      console.log("[Memory Sync] Sending refreshed memory list to client.");
                      sendToClient({ type: "memory_sync", memories: updated });
                    }
                  } catch (err) {
                    console.error("[Memory Sync] Error running background consolidation:", err);
                  }
                })();
              }
            }

            // Function Calls (Gemini requesting server/client tool execution)
            if (message.toolCall?.functionCalls) {
              for (const fc of message.toolCall.functionCalls) {
                console.log(`[Function Call]: ${fc.name}`, fc.args);
                
                if (fc.name === "saveCustomMemory") {
                  (async () => {
                    // Always answer the call — an unanswered function call
                    // leaves the live session waiting on it.
                    let result: string;
                    try {
                      const args = (fc.args ?? {}) as any;
                      const category = args.category;
                      const text = typeof args.text === "string" ? args.text.trim() : "";
                      if (!text || !isMemoryCategory(category)) {
                        result = "Memory not saved: a valid category and non-empty text are required.";
                      } else {
                        const timestamp = new Date().toISOString();
                        const newMemory: Memory = {
                          id: newMemoryId(),
                          category,
                          text,
                          createdAt: timestamp,
                          updatedAt: timestamp
                        };
                        const mList = await updateMemories((memories) => {
                          const next = [...memories, newMemory];
                          return { memories: next, result: next };
                        });

                        // Sync immediately with the React client
                        sendToClient({ type: "memory_sync", memories: mList });
                        result = "Memory successfully captured and persisted in connections core.";
                      }
                    } catch (err: any) {
                      console.error("saveCustomMemory execution failure:", err);
                      result = `Memory could not be saved: ${err?.message || err}`;
                    }
                    try {
                      session.sendToolResponse({
                        functionResponses: [{ name: fc.name, response: { output: { result } }, id: fc.id }]
                      });
                    } catch (err) {
                      console.error("saveCustomMemory response failure:", err);
                    }
                  })();
                } else if (fc.name === "listMemories" || fc.name === "forgetMemory") {
                  (async () => {
                    let result: string;
                    try {
                      if (fc.name === "listMemories") {
                        const mems = await loadMemories();
                        result = mems.length
                          ? mems.map((m) => `[${m.id}] (${m.category}) ${m.text}`).join("; ")
                          : "No memories saved yet.";
                      } else {
                        const args = (fc.args ?? {}) as any;
                        const id = typeof args.id === "string" ? args.id.trim() : "";
                        const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
                        if (!id && !query) {
                          result = "Forget failed: give a memory id or some words from the memory.";
                        } else {
                          result = await updateMemories((memories) => {
                            const matches = memories.filter((m) =>
                              id ? m.id === id : m.text.toLowerCase().includes(query)
                            );
                            if (matches.length === 0) {
                              return { memories, result: "No matching memory found." };
                            }
                            if (!id && matches.length > 1) {
                              return {
                                memories,
                                result: "Several memories match. Ask which one, or use its id: " +
                                  matches.map((m) => `[${m.id}] ${m.text}`).join(" | "),
                              };
                            }
                            const removeIds = new Set(matches.map((m) => m.id));
                            return {
                              memories: memories.filter((m) => !removeIds.has(m.id)),
                              result: `Forgot: ${matches.map((m) => m.text).join("; ")}`,
                            };
                          });
                        }
                      }
                    } catch (err: any) {
                      console.error(`${fc.name} failure:`, err);
                      result = `Memory operation failed: ${err?.message || err}`;
                    }
                    try {
                      session.sendToolResponse({
                        functionResponses: [{ name: fc.name, response: { output: { result } }, id: fc.id }]
                      });
                    } catch (err) {
                      console.error(`${fc.name} response failure:`, err);
                    }
                  })();
                } else if (DESKTOP_TOOLS.has(fc.name)) {
                  // ── Desktop control tools: route to Python agent ──
                  (async () => {
                    console.log(`[Desktop Agent] Routing ${fc.name} to Python backend...`);
                    const agentResult = await callDesktopAgent(fc.name, (fc.args ?? {}) as Record<string, unknown>);

                    if (agentResult.ok) {
                      const output = agentResult.result ?? { result: "Done." };
                      session.sendToolResponse({
                        functionResponses: [{
                          name: fc.name,
                          response: { output },
                          id: fc.id
                        }]
                      });
                    } else {
                      const errMsg = agentResult.error || "Desktop agent error.";
                      console.error(`[Desktop Agent] Error for ${fc.name}:`, errMsg);
                      session.sendToolResponse({
                        functionResponses: [{
                          name: fc.name,
                          response: { output: { result: `Desktop control error: ${errMsg}` } },
                          id: fc.id
                        }]
                      });
                    }
                  })();
                } else {
                  sendToClient({
                    type: "toolCall",
                    callId: fc.id,
                    name: fc.name,
                    args: fc.args ?? {}
                  });
                }
              }
            }
          },
          onerror: (e: any) => {
            console.error("Gemini Live session error:", e?.message || e);
            logError(`LIVE_SESSION_ERROR: ${e?.message || e}`);
          },
          onclose: () => {
            console.log("Gemini Live session closed");
            sendToClient({ type: "status", status: "session_closed" });
          }
        }
      });
      
      // The browser may have disconnected while we were still connecting.
      if (clientWs.readyState !== clientWs.OPEN) {
        try { session.close(); } catch { /* already closed */ }
        return;
      }

      clientWs.send(JSON.stringify({ type: "status", status: "connected" }));
      
      clientWs.on("message", (rawMsg) => {
        try {
          const msg = JSON.parse(rawMsg.toString());
          if (msg.audio) {
            session.sendRealtimeInput({
              audio: { data: msg.audio, mimeType: "audio/pcm;rate=16000" }
            });
          } else if (msg.type === "video" && msg.video) {
            session.sendRealtimeInput({
              video: { data: msg.video, mimeType: "image/jpeg" }
            });
          } else if (msg.type === "toolResponse") {
            session.sendToolResponse({
              functionResponses: [
                {
                  name: msg.name,
                  response: { output: msg.output },
                  id: msg.id
                }
              ]
            });
          }
        } catch (e) {
          console.error("Error editing/forwarding client frame message:", e);
        }
      });
      
      clientWs.on("close", () => {
        console.log("Client disconnected, closing Gemini session");
        try {
          session.close();
        } catch (e) {}
      });
      
    } catch (err: any) {
      console.error("Error connecting to Gemini Live API:", err);
      if (clientWs.readyState !== clientWs.OPEN) return;
      clientWs.send(JSON.stringify({ 
        type: "error", 
        error: `Could not connect to Gemini: ${err.message || err}` 
      }));
      clientWs.close();
    }
  });

  // Serve custom static assets folder
  app.use("/assets", express.static(path.join(APP_ROOT, "assets")));

  // Express Static assets / Vite Dev Middleware configuration
  if (process.env.NODE_ENV !== "production") {
    // Loaded lazily so the production bundle never requires vite (a dev-only
    // dependency that is not shipped with the packaged app).
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(APP_ROOT, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Bind to loopback only: the API has no authentication (it can change the
  // API key, read/delete memories and drive the desktop agent), so it must not
  // be reachable from other machines on the network. Set PUCHU_HOST to
  // override deliberately (e.g. "0.0.0.0" inside a container).
  server.on("error", (err: NodeJS.ErrnoException) => {
    const msg = err.code === "EADDRINUSE"
      ? `Port ${PORT} is already in use — is another PUCHU instance (or dev server) running?`
      : `Server error: ${err.message}`;
    console.error(`[Server] ${msg}`);
    logError(`SERVER_LISTEN_ERROR: ${msg}`);
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    logStartup(`PUCHU V2 server started on http://localhost:${PORT}`);
    console.log(`[Server] Running on http://localhost:${PORT}`);
    // Kick off the desktop agent (probe + auto-spawn) immediately on boot.
    ensureDesktopAgent().catch((e) =>
      console.warn(`[Desktop Agent] Boot probe failed: ${e?.message || e}`)
    );
  });
}

startServer().catch((error) => {
  console.error("Failed to start server startup sequence:", error);
});
