/**
 * DEBABRATA — path & secret resolution.
 *
 * Separates read-only *code/asset* locations (shipped with the app) from the
 * writable *data* location (per-user, survives reinstalls). In development both
 * collapse to the project root, so existing behaviour is unchanged. When the
 * packaged Electron app launches the backend it sets DEBABRATA_DATA_DIR to a
 * writable folder under %APPDATA%\DEBABRATA, because the install directory
 * (Program Files) is read-only.
 *
 * The Gemini API key is NOT shipped with the app. Each user supplies their own
 * on first run; it is stored here in the per-user data dir (never returned to
 * the frontend).
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

/**
 * Read-only code/asset root (dist/, assets/) — the directory that *this file*
 * ships in, not process.cwd(). cwd is whatever the process was launched
 * from/inherited from its parent, which is unreliable once Electron spawns
 * the backend as a child process; it happened to match the project root in
 * some dev flows and not others, which is why /assets 404s only showed up
 * in some run configurations.
 *
 * In dev this file runs directly from the project root (tsx, ESM), so its
 * own directory *is* APP_ROOT. Bundled for production, every module is
 * flattened into dist/server.cjs, one level below the project root, so we
 * step up one level (matching electron/main.cjs's own APP_ROOT resolution
 * for resources/app in the packaged build).
 */
/**
 * This module's own directory. In dev, tsx runs this file as real ESM, so
 * import.meta.url is valid and __dirname does not exist at all. In the
 * packaged build, esbuild bundles everything into dist/server.cjs with
 * --format=cjs; "import.meta" is not available in CJS output, so esbuild
 * silently replaces it with an empty object there, making
 * import.meta.url undefined — which is exactly what crashed the packaged
 * app on startup with "TypeError [ERR_INVALID_ARG_TYPE] ... Received
 * undefined" at fileURLToPath. CJS's own __dirname global is correct in
 * that context (Node injects the real one), so prefer it when present;
 * `typeof __dirname` is a safe check even in ESM, where the bare
 * identifier would otherwise throw a ReferenceError.
 */
const moduleDir: string =
  typeof __dirname !== "undefined"
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT: string =
  process.env.NODE_ENV === "production" ? path.join(moduleDir, "..") : moduleDir;

/** Writable per-user data directory. Falls back to cwd in development. */
export const DATA_DIR: string = process.env.DEBABRATA_DATA_DIR || process.cwd();

try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
} catch {
  /* already exists / best-effort */
}

/** Absolute path to a file inside the writable data directory. */
export function dataFile(name: string): string {
  return path.join(DATA_DIR, name);
}

// ---------------------------------------------------------------------------
// Gemini API key store (secrets.json in the data dir).
// ---------------------------------------------------------------------------
const SECRETS_FILE = dataFile("secrets.json");

interface Secrets {
  geminiApiKey?: string;
}

function readSecrets(): Secrets {
  try {
    if (fs.existsSync(SECRETS_FILE)) {
      return JSON.parse(fs.readFileSync(SECRETS_FILE, "utf-8")) as Secrets;
    }
  } catch {
    /* corrupt — treat as empty */
  }
  return {};
}

/**
 * Resolve the active Gemini API key.
 * Priority: user-entered key (secrets.json) → environment (.env, dev only).
 */
export function getGeminiApiKey(): string | undefined {
  const stored = readSecrets().geminiApiKey?.trim();
  if (stored) return stored;
  const env = process.env.GEMINI_API_KEY?.trim();
  return env || undefined;
}

/** Whether any usable key is configured (without revealing it). */
export function hasGeminiApiKey(): boolean {
  return Boolean(getGeminiApiKey());
}

/** Persist a user-supplied key to the per-user secrets file. */
export function setGeminiApiKey(key: string): void {
  const trimmed = (key || "").trim();
  if (!trimmed) throw new Error("API key must not be empty.");
  const current = readSecrets();
  current.geminiApiKey = trimmed;
  fs.writeFileSync(SECRETS_FILE, JSON.stringify(current, null, 2), "utf-8");
  try {
    fs.chmodSync(SECRETS_FILE, 0o600); // owner-only where supported
  } catch {
    /* Windows ACLs differ; best-effort */
  }
}

/** Remove the stored key (used by "reset"/sign-out flows). */
export function clearGeminiApiKey(): void {
  const current = readSecrets();
  delete current.geminiApiKey;
  try {
    fs.writeFileSync(SECRETS_FILE, JSON.stringify(current, null, 2), "utf-8");
  } catch {
    /* best-effort */
  }
}
